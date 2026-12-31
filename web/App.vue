<script setup lang="ts">
import { computed, ref, useTemplateRef, watchEffect } from 'vue'
import {
  Inbox,
  ListTodo,
  CircleDashed,
  CirclePause,
  CircleHelp,
  Hourglass,
  FileCheck2,
  FileOutput,
  Archive,
  CalendarClock,
  FolderOpen,
  Plus,
  Search,
  ChevronDown,
  ArrowRight,
  Pause,
  Play,
  RefreshCw,
  CircleAlert,
  X,
  Cable,
  Power
} from '@lucide/vue'
import type { Role, Status } from '../shared/model.ts'
import { attention } from '../shared/attention.ts'
import { elapsed, hasFileProblem, useBoard, useDisplayClock, role, status, when } from './board'
import Actions from './Actions.vue'
import Detail from './Detail.vue'
import Tray from './Tray.vue'
import logo from './mark.svg?no-inline'

const {
  board, online, loaded, locked, saving, networkError, connect, issue, stopped, stopInstance, stopService
} = useBoard()
const modal = useTemplateRef<InstanceType<typeof Actions>>('modal')
const now = useDisplayClock()
const bins = [
  { id: 'all', name: '全部任务', icon: Inbox },
  { id: 'attention', name: '需要我处理', icon: ListTodo },
  { id: 'pending', name: status.pending, icon: CircleDashed },
  { id: 'held', name: status.held, icon: CirclePause },
  { id: 'review', name: status.review, icon: CircleHelp },
  { id: 'sent', name: status.sent, icon: Hourglass },
  { id: 'receipt', name: status.receipt, icon: FileCheck2 },
  { id: 'returned', name: status.returned, icon: FileOutput },
  { id: 'archive', name: '已归档', icon: Archive },
  { id: 'expired', name: status.expired, icon: CalendarClock }
] as const
type Filter = (typeof bins)[number]['id']
function bucket(key: Status) {
  return ['accepted', 'cancelled', 'rejected'].includes(key) ? 'archive' : key
}
const active = ref<Filter>('all')
const heading = computed(() => bins.find((b) => b.id === active.value)!.name)
const followups = computed(() => Object.fromEntries(
  board.value.tasks.map(t => [t.id, attention(board.value, t, now.value)])
))
const counts = computed(() => {
  const summary = new Map<string, number>()
  for (const t of board.value.tasks) {
    const bin = bucket(t.status)
    summary.set(bin, (summary.get(bin) || 0) + 1)
    if (followups.value[t.id].needed) summary.set('attention', (summary.get('attention') || 0) + 1)
  }
  summary.set('all', board.value.tasks.length)
  return summary
})
const query = ref('')
const from = ref<Role | ''>('')
const picked = ref('')
const detailOpen = ref(false)
const notice = ref('')
const hasFilter = computed(() => !!query.value.trim() || !!from.value)
const filtered = computed(() => {
  const term = query.value.trim().toLowerCase()
  return board.value.tasks
    .filter(
      (t) =>
        (active.value === 'all' || bucket(t.status) === active.value ||
          (active.value === 'attention' && followups.value[t.id].needed)) &&
        (!from.value || t.from === from.value) &&
        (!term ||
          [
            t.id, t.title, t.body, t.reason, t.result, t.context?.externalId,
            t.context?.projectId, t.context?.attemptId, t.context?.materialVersion
          ].some((v) => v?.toLowerCase().includes(term)))
    )
    .sort((a, b) => (active.value === 'attention'
      ? followups.value[a.id].since - followups.value[b.id].since
      : b.updatedAt - a.updatedAt) || a.id.localeCompare(b.id))
})
// Keep even the initially selected task stable when a file event changes list order.
watchEffect(() => {
  if (!filtered.value.some((t) => t.id === picked.value)) {
    picked.value = filtered.value[0]?.id || ''
    detailOpen.value = false
  }
})
const selected = computed(() => filtered.value.find((t) => t.id === picked.value))
// A filter may hide the next round. Always check the full workspace before offering to create one.
const nextId = computed(() => {
  const id = selected.value?.id
  return id && board.value.tasks.find((t) => t.context?.parentId === id)?.id
})

function category(key: Filter) {
  active.value = key
  picked.value = ''
  detailOpen.value = false
  query.value = from.value = ''
}
function changed(id: string) {
  if (!filtered.value.some((t) => t.id === id)) category('all')
  picked.value = id
  detailOpen.value = true
}
async function scan() {
  notice.value = ''
  try {
    await issue({ op: 'scan' })
    notice.value = board.value.problems.length ? '核对完成，请检查文件异常。' : '已重新核对共享文件夹。'
  } catch (e) {
    notice.value = (e as Error).message
  }
}
</script>

<template>
  <aside>
    <header class="brand">
      <img :src="logo" alt="" width="34" height="34" />
      Agent Collab
    </header>
    <nav aria-label="任务分类">
      <button
        v-for="bin in bins"
        :key="bin.id"
        :aria-current="active === bin.id ? 'page' : undefined"
        :class="{ separate: bin.id === 'archive' }"
        @click="category(bin.id)"
      >
        <component :is="bin.icon" />{{ bin.name }}
        <span>{{ counts.get(bin.id) || 0 }}</span>
      </button>
    </nav>
    <div class="side-bottom">
      <button class="flat folder" aria-label="共享文件夹" :disabled="!loaded" @click="modal?.show('folder')">
        <FolderOpen /><span>共享文件夹</span>
      </button>
      <button class="flat stop" :disabled="!stopInstance" @click="modal?.show('stop')">
        <Power />停止服务
      </button>
      <div class="local" :class="{ offline: !online || networkError || !board.listening }">
        <i></i
        >{{
          stopped ? '本机服务已停止' :
            !online || networkError ? '等待本机连接' : board.listening ? '本机服务在线' : '文件监听异常'
        }}
      </div>
    </div>
  </aside>
  <main :class="{ 'detail-open': detailOpen && selected }">
    <header class="topbar">
      <h1>{{ heading }}</h1>
      <div class="tools">
        <button :disabled="locked" @click="modal?.show('pause')">
          <Play v-if="board.paused" /><Pause v-else />{{ board.paused ? '恢复投递' : '暂停投递' }}
        </button>
        <button class="primary" :disabled="locked" @click="modal?.show('create')">
          <Plus />新建任务
        </button>
      </div>
    </header>

    <div v-if="stopped" class="banner" role="status">
      <Power /><span>服务已停止，已保存的任务仍在本机。重新启动后可连接工作台。</span>
      <button class="flat" :disabled="saving" @click="connect">重新连接</button>
    </div>
    <div v-else-if="networkError" class="banner warn" role="alert">
      <Cable /><span>{{ networkError }}</span
      ><button class="flat" @click="connect">重新连接</button>
    </div>
    <div v-else-if="loaded && !board.listening" class="banner warn" role="alert">
      <CircleAlert />已停止操作。请核对异常详情，修复后重启本机服务。
    </div>
    <div v-if="board.paused && !stopped" class="banner" role="status">
      <CirclePause /><span>已暂停全部投递，仍可记录任务和接收结果。</span>
    </div>
    <div v-if="board.problems.length" class="banner warn">
      <CircleAlert /><span>{{ board.problems.length }} 项文件异常</span>
      <button class="flat" @click="modal?.show('problems')">查看详情</button>
    </div>
    <div v-if="notice && !stopped" class="banner" role="status">
      <span>{{ notice }}</span>
      <button class="icon" aria-label="关闭提示" @click="notice = ''"><X /></button>
    </div>

    <div class="filters">
      <label class="search">
        <Search />
        <input
          v-model="query"
          type="search"
          aria-label="搜索任务或外部编号"
          placeholder="搜索任务或编号"
          @input="detailOpen = false"
        />
      </label>
      <label class="direction">
        <select v-model="from" aria-label="交接方向" @change="detailOpen = false">
          <option value="">全部方向</option>
          <option value="dot">Dot → Muse</option>
          <option value="muse">Muse → Dot</option>
        </select>
        <ChevronDown />
      </label>
      <button
        class="scan"
        :disabled="locked"
        aria-label="重新核对"
        title="重新核对共享文件夹"
        @click="scan"
      >
        <RefreshCw /><span>重新核对</span>
      </button>
    </div>

    <div v-if="!loaded" class="empty" role="status">
      <p>{{ networkError ? '本机服务暂不可用' : '正在读取本机任务…' }}</p>
    </div>
    <section v-else-if="!selected" class="empty">
      <Tray />
      <template v-if="hasFilter">
        <h2>没有匹配的任务</h2>
        <button @click="category(active)">清除筛选</button>
      </template>
      <template v-else-if="active !== 'all'">
        <h2>{{ active === 'attention' ? '暂无需要我处理的任务' : '暂无' + heading + '任务' }}</h2>
        <button @click="category('all')">查看全部任务</button>
      </template>
      <template v-else>
        <h2>还没有协作任务</h2>
        <p>新建一条任务，或等待 Dot 和 Muse<br />通过共享文件夹交接。</p>
        <button class="primary" :disabled="locked" @click="modal?.show('create')">
          <Plus />创建首个任务
        </button>
      </template>
    </section>
    <div v-else class="workspace">
      <div class="list" role="group" aria-label="任务列表">
        <button
          v-for="task in filtered"
          :key="task.id"
          :aria-pressed="selected.id === task.id"
          @click="changed(task.id)"
        >
          <span class="row-head">
            <span class="route"
              ><i :class="task.from"></i>{{ role[task.from] }} <ArrowRight /> {{ role[task.to] }}</span
            >
            <time v-if="active === 'attention'">{{ elapsed(followups[task.id].since, now) }}</time>
            <time v-else>{{ when(task.updatedAt, true) }}</time>
          </span>
          <strong>{{ task.title }}</strong>
          <span class="excerpt">{{ active === 'attention' ? followups[task.id].next : task.reason || task.result || task.body }}</span>
          <span class="badge" :class="task.status">{{ status[task.status] }}</span>
          <span v-if="task.context" class="note round">第 {{ task.context.round }} 轮</span>
        </button>
      </div>
      <Detail
        :key="selected.id"
        :task="selected"
        :followup="followups[selected.id]"
        :now="now"
        :next-id="nextId"
        :paused="board.paused || !board.listening"
        :locked="locked"
        :blocked="hasFileProblem(board, selected.id)"
        @back="detailOpen = false"
        @act="(action, key) => modal?.show(action, selected, key)"
        @jump="changed"
      />
    </div>
  </main>
  <Actions
    ref="modal"
    :board="board"
    :locked="locked"
    :saving="saving"
    :stop-instance="stopInstance"
    :stop-service="stopService"
    :submit="issue"
    @changed="changed"
    @reconnect="connect"
  />
</template>
