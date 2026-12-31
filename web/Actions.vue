<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { X, AlertCircle, ArrowRight } from '@lucide/vue'
import type { Action, Board, Command, Role, Task } from '../shared/model.ts'
import { role } from './board'

const props = defineProps<{
  board: Board
  locked: boolean
  saving: boolean
  submit: (cmd: Command) => Promise<void>
  stopInstance: string
  stopService: (target: string) => Promise<void>
}>()
const emit = defineEmits<{ changed: [id: string]; reconnect: [] }>()
export type Modal = Action | 'create' | 'pause' | 'folder' | 'problems' | 'stop'

const dialog = ref<HTMLDialogElement>()
const mode = ref<Modal>('create')
const target = ref<Task>()
const atRevision = ref(0)
const pauseTarget = ref(false)
const stopTarget = ref('')
const taskId = ref('')
const from = ref<Role>('dot')
const title = ref('')
const body = ref('')
const error = ref('')
const text = ref('')

const labels: Record<Modal, [string, string, string?]> = {
  create: ['新建任务', '创建任务'],
  prepare: [
    '登记投递',
    '确认登记',
    '登记后可查看取件指令。由你或已授权的协作者另行交给接收方，工作台不会发送消息。'
  ],
  cancel: ['撤回任务', '确认撤回', '任务将结束，原件和操作记录会保留。此操作无法撤销。'],
  resume: ['继续处理', '确认继续', '请先确认会话空闲且资料无误。继续只解除本条暂停，不会自动发送。'],
  hold: ['暂停任务', '确认暂停', '写下回来后要检查的事项。已经发出的消息无法撤回。'],
  sent: ['确认已发送', '确认已发送', '请核实接收方会话里确实出现了本条取件指令。此操作只记录发送状态。'],
  reset: [
    '核实未发',
    '确认未发，退回待处理',
    '先检查原对话和结果文件。只有确定消息从未发出，才可以重新排队。仍不确定时请取消。'
  ],
  complete: ['回填结果', '提交结果', '仅用于人工记录接收方已交付的结果。提交后仍需单独签收。'],
  accept: ['签收结果', '确认签收', '请比对结果与任务要求。确认后任务结束，签收记录将保留。'],
  reject: ['拒收结果', '确认拒收', '此任务将结束，不会自动重新派发。请记录缺失或不符合要求的内容。'],
  pause: ['暂停全部投递', '确认暂停', '新任务仍会保存，在途结果仍可接收与签收。单条暂停不会改变。'],
  stop: ['停止本机服务？', '确认停止', '当前工作区将停止收件和提醒，所有管理页都会断开。已保存的任务和暂停记录会保留，重启后会补收文件。'],
  folder: ['共享文件夹', '关闭'],
  problems: ['文件异常', '关闭']
}
const detail = computed(() =>
  mode.value === 'pause' && !pauseTarget.value
    ? ['恢复投递', '确认恢复', '解除全局暂停后仍需逐条确认。单独暂停的任务会继续保留。']
    : labels[mode.value]
)
const stale = computed(() => {
  if (mode.value === 'stop') return !!props.stopInstance && props.stopInstance !== stopTarget.value
  if (mode.value === 'pause') return props.board.revision !== atRevision.value
  const original = target.value
  if (!original) return false
  if (
    (props.board.paused || !props.board.listening) &&
    ['prepare', 'sent', 'resume'].includes(mode.value)
  )
    return true
  return props.board.tasks.find((t) => t.id === original.id)?.version !== original.version
})
const needsText = computed(() => ['hold', 'accept', 'reject', 'complete', 'reset'].includes(mode.value))
const unavailable = computed(() => mode.value === 'stop' ? !props.stopInstance : props.locked)
const ready = computed(
  () =>
    !unavailable.value &&
    !stale.value &&
    (!needsText.value || !!text.value.trim()) &&
    (mode.value !== 'create' || (!!title.value.trim() && !!body.value.trim()))
)
const info = computed(() => ['folder', 'problems'].includes(mode.value))

async function show(which: Modal, task?: Task) {
  if (dialog.value?.open || props.saving) return
  mode.value = which
  target.value = task
  atRevision.value = props.board.revision
  pauseTarget.value = !props.board.paused
  stopTarget.value = props.stopInstance
  text.value = error.value = ''
  if (which === 'create') {
    taskId.value = 'T-' + crypto.randomUUID()
    title.value = body.value = ''
    from.value = 'dot'
  }
  await nextTick()
  dialog.value?.showModal()
}
defineExpose({ show })

async function submit() {
  if (!ready.value) return
  if (mode.value === 'stop') {
    error.value = ''
    try {
      await props.stopService(stopTarget.value)
      dialog.value?.close()
    } catch (e) {
      error.value = (e as Error).message
    }
    return
  }
  let cmd: Command
  if (mode.value === 'create') {
    cmd = {
      op: 'create',
      id: taskId.value,
      from: from.value,
      title: title.value.trim(),
      body: body.value
    }
  } else if (mode.value === 'pause') {
    cmd = { op: 'pause', revision: atRevision.value, paused: pauseTarget.value }
  } else if (target.value && mode.value !== 'folder' && mode.value !== 'problems') {
    cmd = {
      op: 'action',
      id: target.value.id,
      version: target.value.version,
      action: mode.value,
      ...(needsText.value ? { text: text.value } : {})
    }
  } else return
  error.value = ''
  try {
    await props.submit(cmd)
    dialog.value?.close()
    if ('id' in cmd) emit('changed', cmd.id)
  } catch (e) {
    error.value = (e as Error).message
  }
}
</script>

<template>
  <dialog ref="dialog" aria-labelledby="dialog-title" @cancel="saving && $event.preventDefault()">
    <form @submit.prevent="submit">
      <header>
        <h2 id="dialog-title">{{ detail[0] }}</h2>
        <button
          type="button"
          class="icon"
          aria-label="关闭对话框"
          :disabled="saving"
          @click="dialog?.close()"
        >
          <X />
        </button>
      </header>
      <div class="fields">
        <template v-if="mode === 'create'">
          <fieldset>
            <legend>交接方向</legend>
            <div class="routes">
              <label v-for="r in ['dot', 'muse'] as const" :key="r" :class="{ chosen: from === r }">
                <input v-model="from" type="radio" name="from" :value="r" />
                {{ role[r] }} <ArrowRight /> {{ r === 'dot' ? 'Muse' : 'Dot' }}
              </label>
            </div>
          </fieldset>
          <label
            >任务标题<input
              v-model="title"
              autofocus
              required
              maxlength="100"
              placeholder="用一句话概括要做的事"
          /></label>
          <label
            >任务内容<textarea
              v-model="body"
              required
              maxlength="16000"
              rows="6"
              placeholder="写明范围、交付要求和停止条件"
            ></textarea>
          </label>
          <p class="note">任务将保存到本机共享文件夹，等待你确认投递。请勿填写密钥或私人账号信息。</p>
        </template>
        <template v-else-if="mode === 'folder'">
          <p>共享目录</p>
          <pre>{{ board.folder }}</pre>
          <p class="note">
            仅向 Dot 和 Muse 授权这个目录。工作台会核对收到的文件，不会接管对话或更改剪贴板。
          </p>
          <p class="note">如果对方已经交付，但任务还没有更新，请关闭此窗口后点「重新核对」。</p>
        </template>
        <template v-else-if="mode === 'problems'">
          <p v-if="!board.problems.length">所有文件已核对。</p>
          <div class="problem" v-for="item in board.problems" :key="item.file">
            <strong>{{ item.file }}</strong>
            <p>{{ item.reason }}</p>
          </div>
          <p class="note">请核对共享目录中的原件，修正后再点「重新核对」。</p>
        </template>
        <template v-else>
          <strong v-if="target">{{ target.title }}</strong>
          <p v-if="mode === 'resume' && target?.heldDecision">
            继续后将按已收到的原件{{
              target.heldDecision.decision === 'accept' ? '签收' : '拒收'
            }}，任务随即结束。理由为「{{ target.heldDecision.reason }}」。
          </p>
          <p v-else>{{ detail[2] }}</p>
          <label v-if="needsText"
            >{{ mode === 'complete' ? '结果正文' : '原因' }}
            <textarea
              v-model="text"
              required
              autofocus
              :rows="mode === 'complete' ? 6 : 3"
              :maxlength="mode === 'complete' ? 16000 : 500"
              :placeholder="mode === 'hold' ? '例如，目标会话已有草稿' : ''"
            ></textarea>
          </label>
        </template>
        <p v-if="!info && (stale || error || (unavailable && !saving))" class="error" role="alert">
          <AlertCircle />{{
            stale ? '工作区状态已更新，请关闭后重新核对。' : error || '连接中断，恢复后再操作。'
          }}
        </p>
        <button type="button" v-if="!info && unavailable && !saving" @click="emit('reconnect')">
          重新连接
        </button>
      </div>
      <footer>
        <button type="button" :autofocus="mode === 'stop'" :disabled="saving" @click="dialog?.close()">
          {{ info ? '关闭' : '取消' }}
        </button>
        <button
          v-if="!info"
          type="submit"
          class="primary"
          :class="{ danger: ['cancel', 'reject', 'reset', 'stop'].includes(mode) }"
          :disabled="!ready"
        >
          {{ saving ? (mode === 'stop' ? '停止中…' : '保存中…') : detail[1] }}
        </button>
      </footer>
    </form>
  </dialog>
</template>
