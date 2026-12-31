<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { X, AlertCircle, ArrowRight } from '@lucide/vue'
import type { Action, Board, Command, MaterialCommand, Role, Task, TaskContext } from '../shared/model.ts'
import { hasFileProblem, role } from './board'

const props = defineProps<{
  board: Board
  locked: boolean
  saving: boolean
  submit: (cmd: Command) => Promise<void>
  stopInstance: string
  stopService: (target: string) => Promise<void>
}>()
const emit = defineEmits<{ changed: [id: string]; reconnect: [] }>()
export type Modal = Action | MaterialCommand['action'] | 'create' | 'pause' | 'folder' | 'problems' | 'stop'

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
const basis = ref('')
const key = ref('')
const material = computed(() => target.value?.materials?.files.find(f => f.key === key.value))
const materialAction = computed(() => ['read', 'unreadable', 'expect', 'release'].includes(mode.value))
const linked = ref(false)
const context = ref<TaskContext>()
const references = {
  projectId: '项目编号',
  externalId: '外部编号',
  attemptId: '尝试号',
  materialVersion: '材料版本'
}
const recording = computed(() => ['receive', 'claim', 'begin'].includes(mode.value))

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
  receive: ['登记收件', '确认收件', '请先核实接收方已读到本单内容。确认后不能再按未发送退回。'],
  claim: ['登记认领', '确认认领', '请先核实接收方已明确认领本单。'],
  begin: ['登记开始处理', '确认开始处理', '请先核实接收方已开始处理本单。'],
  read: ['登记验读', '核对摘要', '请填写接收方实际读取文件后计算的 SHA-256，使用 64 位小写十六进制。'],
  unreadable: ['登记无法读取', '确认登记', '说明接收方遇到的问题。修复后仍可按原编号核对实读摘要。'],
  expect: ['锁定独立预期', '确认锁定', '请核对接收方独立提交的预期和推导依据。锁定后不可改写，仍须另行批准开放实际材料。'],
  release: ['批准开放实际材料', '确认开放', '请先核对独立预期和授权范围。确认后实际材料将进入共享目录，已公开的内容无法收回。'],
  'request-supplement': ['退补结果', '确认退补', '本轮将保留原结果和退补原因。下一轮补件须另行创建，不会自动投递。'],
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
const detail = computed(() => {
  if (mode.value === 'pause' && !pauseTarget.value)
    return ['恢复投递', '确认恢复', '解除全局暂停后仍需逐条确认。单独暂停的任务会继续保留。']
  if (mode.value === 'create' && target.value)
    return target.value.status === 'returned' ? ['新建补件单', '创建补件单'] : ['新建复核单', '创建复核单']
  if (mode.value === 'complete' && target.value?.materials?.independent)
    return ['回填复核报告', '提交报告', '记录接收方对照已锁定预期与实际材料的报告，保留差异、缺件和未验项。']
  return labels[mode.value]
})
const stale = computed(() => {
  if (mode.value === 'stop') return !!props.stopInstance && props.stopInstance !== stopTarget.value
  if (mode.value === 'pause') return props.board.revision !== atRevision.value
  const original = target.value
  if (!original) return false
  const current = props.board.tasks.find((t) => t.id === original.id)
  if (current?.version !== original.version || current.inputHash !== original.inputHash ||
      current.resultHash !== original.resultHash) return true
  if (current.pendingWrite && !['hold', 'cancel', 'sent'].includes(mode.value)) return true
  if (mode.value === 'create' && props.board.tasks.some((t) => t.context?.parentId === original.id)) return true
  return (props.board.paused || !props.board.listening || hasFileProblem(props.board, original.id)) &&
    (materialAction.value || recording.value || ['prepare', 'sent', 'resume', 'create', 'request-supplement'].includes(mode.value))
})
const textLabel = computed(() => {
  if (recording.value) return '登记依据'
  if (mode.value === 'unreadable') return '无法读取的原因'
  if (mode.value === 'release') return '授权依据'
  if (mode.value === 'request-supplement') return '缺少的内容和补件要求'
  if (mode.value === 'complete') return '结果正文'
  if (['hold', 'accept', 'reject', 'reset'].includes(mode.value)) return '原因'
  return ''
})
const unavailable = computed(() => mode.value === 'stop' ? !props.stopInstance : props.locked)
const ready = computed(
  () =>
    !unavailable.value &&
    !stale.value &&
    (!textLabel.value || !!text.value.trim()) &&
    (mode.value !== 'read' || !!text.value.trim()) &&
    (mode.value !== 'expect' || (!!text.value.trim() && !!basis.value.trim())) &&
    (mode.value !== 'create' || (!!title.value.trim() && !!body.value.trim()))
)
const info = computed(() => ['folder', 'problems'].includes(mode.value))

async function show(which: Modal, task?: Task, fileKey?: string) {
  if (dialog.value?.open || props.saving) return
  if (which === 'create' && task && (!task.context || !task.resultHash)) return
  mode.value = which
  target.value = task
  atRevision.value = props.board.revision
  pauseTarget.value = !props.board.paused
  stopTarget.value = props.stopInstance
  text.value = basis.value = error.value = ''
  key.value = fileKey ?? ''
  if (which === 'create') {
    taskId.value = 'T-' + crypto.randomUUID()
    title.value = body.value = ''
    from.value = task?.from ?? 'dot'
    linked.value = !!task
    context.value = task?.context ? {
      ...task.context,
      round: task.context.round + 1,
      parentId: task.id,
      parentResultHash: task.resultHash ?? undefined,
      kind: task.status === 'returned' ? 'supplement' : 'review',
      materialVersion: task.status === 'returned' ? '' : task.context.materialVersion
    } : { projectId: '', externalId: '', attemptId: '', materialVersion: '', round: 1, maxRounds: 3 }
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
    if (!context.value) return
    const draft = {
      id: taskId.value,
      from: from.value,
      title: title.value.trim(),
      body: body.value
    }
    cmd = linked.value
      ? { op: 'create-linked', ...draft, context: context.value }
      : { op: 'create', ...draft }
  } else if (mode.value === 'pause') {
    cmd = { op: 'pause', revision: atRevision.value, paused: pauseTarget.value }
  } else if (target.value && mode.value !== 'folder' && mode.value !== 'problems') {
    const { id, version, to: actor } = target.value
    const action = mode.value
    if (action === 'read' || action === 'unreadable') {
      cmd = { op: 'material', id, version, action, actor, key: key.value, text: text.value }
    } else if (action === 'expect') {
      cmd = { op: 'material', id, version, action, actor, expectation: text.value, basis: basis.value }
    } else if (action === 'release') {
      cmd = { op: 'material', id, version, action, text: text.value }
    } else {
      cmd = {
        op: 'action', id, version, action,
        ...(recording.value && { actor }),
        ...(textLabel.value && { text: text.value })
      }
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
          <template v-if="target && context">
            <p>外部编号 {{ context.externalId }} · 第 {{ context.round }} / {{ context.maxRounds }} 轮<br />
              上一轮「{{ target.title }}」 · {{ target.id }}</p>
            <p v-if="target.status === 'returned'" class="reason">退补要求 · {{ target.reason }}</p>
          </template>
          <p v-if="target?.status === 'returned'">沿用原方向 · {{ role[target.from] }} → {{ role[target.to] }}</p>
          <fieldset v-else>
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
          <div v-if="!target" class="link-option">
            <input v-model="linked" id="link-task" name="linked" type="checkbox" />
            <label for="link-task">关联外部原单，设置复核与补件轮数</label>
          </div>
          <fieldset v-if="linked && context">
            <legend>关联信息（必填）</legend>
            <p id="context-format" class="note">
              这些编号和版本会写入共享输入文件。限 1–64 位，以英文字母或数字开头，可用点、短横线和下划线。
              <template v-if="target?.status === 'returned'">请使用新版本，上一轮为 {{ target.context?.materialVersion }}。</template>
            </p>
            <div class="context-fields">
              <template v-for="(label, key) in references" :key="key">
                <label v-if="!target || key === 'materialVersion'" :for="key">{{ label }}
                  <input
                    :id="key" :name="key" v-model="context[key]" required maxlength="64"
                    pattern="[A-Za-z0-9][A-Za-z0-9_.\-]*" aria-describedby="context-format"
                    autocapitalize="none" autocorrect="off" spellcheck="false"
                  />
                </label>
              </template>
              <label v-if="!target" for="maxRounds">轮数上限（1–20，含首轮）
                <input id="maxRounds" name="maxRounds" v-model="context.maxRounds" type="number"
                  min="1" max="20" inputmode="numeric" required />
              </label>
            </div>
          </fieldset>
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
          <p v-else id="action-guide">{{ detail[2] }}</p>
          <p v-if="target && (recording || materialAction)">接收方 · {{ role[target.to] }} · {{ target.id }}</p>
          <p v-if="material">材料 {{ material.key }} · {{ material.version }}<br />{{ material.file }}</p>
          <label v-if="mode === 'read'" for="read-hash">
            实读 SHA-256
            <input id="read-hash" v-model="text" name="sha256" required autofocus
              pattern="[a-f0-9]{64}" aria-describedby="action-guide" autocomplete="off"
              autocapitalize="none" autocorrect="off" spellcheck="false" />
          </label>
          <template v-if="mode === 'expect'">
            <label for="expectation">独立预期
              <textarea id="expectation" v-model="text" name="expectation" required autofocus
                aria-describedby="action-guide" rows="3" maxlength="4000"></textarea>
            </label>
            <label for="basis">推导依据
              <textarea id="basis" v-model="basis" name="basis" required rows="4" maxlength="4000"></textarea>
            </label>
          </template>
          <details v-if="mode === 'release' && target?.materials?.expected" open>
            <summary>已锁定的独立预期</summary>
            <p class="reason">{{ target.materials.expected.expectation }}</p>
            <p class="reason note">{{ target.materials.expected.basis }}</p>
          </details>
          <label v-if="textLabel" for="action-text"
            >{{ textLabel }}
            <textarea
              id="action-text"
              name="text"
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
          :class="{ danger: ['cancel', 'reject', 'reset', 'stop', 'request-supplement', 'release'].includes(mode) }"
          :disabled="!ready"
        >
          {{ saving ? (mode === 'stop' ? '停止中…' : '保存中…') : detail[1] }}
        </button>
      </footer>
    </form>
  </dialog>
</template>
