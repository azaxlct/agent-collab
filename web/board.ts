import { computed, onMounted, onUnmounted, ref, shallowRef } from 'vue'
import type { Board, Command, Role, Status } from '../shared/model.ts'
export { hasFileProblem } from '../shared/attention.ts'

export const role: Record<Role, string> = { dot: 'Dot', muse: 'Muse' }
export const status: Record<Status, string> = {
  pending: '待处理',
  held: '已暂停',
  review: '待核对',
  sent: '等待结果',
  receipt: '待签收',
  returned: '已退补',
  accepted: '已签收',
  rejected: '已拒收',
  cancelled: '已撤回',
  expired: '已过期'
}

export function when(ms: number, short = false) {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  const day = d.toDateString() === new Date().toDateString()
  const date =
    short && day
      ? ''
      : (short ? '' : d.getFullYear() + '/') + pad(d.getMonth() + 1) + '/' + pad(d.getDate()) + ' '
  return date + pad(d.getHours()) + ':' + pad(d.getMinutes())
}

export function elapsed(since: number, now: number) {
  const minutes = Math.floor((now - since) / 60000)
  if (minutes < 1) return '不足 1 分钟'
  if (minutes < 60) return minutes + ' 分钟'
  return Math.floor(minutes / 60) + ' 小时' + (minutes % 60 ? ' ' + minutes % 60 + ' 分钟' : '')
}

// Update only the local display clock. Inbox refreshes still come exclusively
// from the existing event stream or an explicit operator action.
export function useDisplayClock() {
  const now = ref(Date.now())
  let timer: ReturnType<typeof setTimeout> | undefined
  function update() {
    clearTimeout(timer)
    if (document.hidden) return
    now.value = Date.now()
    timer = setTimeout(update, 60_000)
  }
  onMounted(() => {
    document.addEventListener('visibilitychange', update)
    update()
  })
  onUnmounted(() => {
    document.removeEventListener('visibilitychange', update)
    clearTimeout(timer)
  })
  return now
}

export function useBoard() {
  const board = shallowRef<Board>({
    tasks: [],
    paused: false,
    revision: 0,
    folder: '',
    problems: [],
    listening: false
  })
  const online = ref(false)
  const loaded = ref(false)
  const saving = ref(false)
  const stopped = ref(false)
  const instance = ref('')
  const networkError = ref('')
  const busy = computed(() => !online.value || !loaded.value || saving.value || !!networkError.value)
  const locked = computed(() => busy.value || !board.value.listening)
  // A broken file watcher blocks task writes but must not prevent shutdown.
  const stopInstance = computed(() => busy.value ? '' : instance.value)
  let stream: EventSource | null = null
  let seq = 0

  async function refresh() {
    if (stopped.value) return
    const ticket = ++seq
    try {
      const response = await fetch('/api/state', { cache: 'no-store' })
      if (!response.ok) throw new Error()
      const state = (await response.json()) as Board
      if (ticket !== seq) return
      instance.value = response.headers.get('X-Collab-Instance') ?? ''
      board.value = state
      loaded.value = true
      online.value = stream?.readyState === EventSource.OPEN
      networkError.value = ''
    } catch {
      if (ticket === seq) networkError.value = '无法读取本机任务，已停用操作。'
    }
  }
  function markStopped() {
    seq++
    stream?.close()
    stream = null
    online.value = false
    stopped.value = true
    networkError.value = ''
  }
  function connect() {
    stream?.close()
    stopped.value = false
    online.value = false
    networkError.value = ''
    stream = new EventSource('/api/events')
    stream.onmessage = refresh
    stream.addEventListener('stopped', markStopped)
    stream.onerror = () => {
      online.value = false
      networkError.value = '本机服务连接中断。重连后将刷新任务，当前输入会保留。'
    }
    void refresh()
  }

  async function stopService(target: string) {
    if (!target || target !== stopInstance.value) throw new Error('服务状态已变化，请重新核对。')
    saving.value = true
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 10000)
    try {
      const response = await fetch('/api/stop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Collab': 'local' },
        body: JSON.stringify({ instance: target }),
        signal: controller.signal
      })
      if (!response.ok || (await response.json()).stopped !== true) throw new Error()
      markStopped()
    } catch {
      // Another tab can complete the shutdown before this POST returns.
      if (!stopped.value) {
        networkError.value = '停止未确认，请用 status 核对原工作区。'
        throw new Error(networkError.value)
      }
    } finally {
      clearTimeout(timer)
      saving.value = false
    }
  }

  async function issue(command: Command) {
    if (locked.value) throw new Error('请等待连接恢复或上一次操作完成。')
    saving.value = true
    try {
      const response = await fetch('/api/command', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Collab': 'local' },
        body: JSON.stringify(command)
      })
      const data = await response.json()
      if (!response.ok) {
        await refresh()
        throw new Error(data.error || '未完成操作，请核对任务状态。')
      }
      // Ignore GETs started before this response, then reconcile any racing events.
      seq++
      board.value = data as Board
      void refresh()
    } catch (err) {
      if (err instanceof TypeError || err instanceof SyntaxError) {
        networkError.value = '无法确认本次操作是否完成。请重新连接并核对原任务。'
        throw new Error(networkError.value)
      }
      throw err
    } finally {
      saving.value = false
    }
  }

  onMounted(connect)
  onUnmounted(() => stream?.close())
  return { board, online, loaded, locked, saving, networkError, connect, issue, stopped, stopInstance, stopService }
}
