<script setup lang="ts">
import { computed } from 'vue'
import { ArrowLeft, ChevronDown, FileText, History, CirclePause, ListChecks } from '@lucide/vue'
import { elapsed, role, status, when } from './board'
import { canComplete, canPrepare, hasReadActivity, type Attention } from '../shared/attention.ts'
import type { Task, Action, MaterialCommand } from '../shared/model.ts'
import Materials from './Materials.vue'

const props = defineProps<{
  task: Task
  followup: Attention
  now: number
  nextId?: string
  paused: boolean
  locked: boolean
  blocked: boolean
}>()
defineEmits<{
  act: [action: Action | MaterialCommand['action'] | 'create', key?: string]
  back: []
  jump: [id: string]
}>()

const context = computed(() => props.task.context)
const hasRound = computed(() => context.value && context.value.round < context.value.maxRounds && !props.nextId)
const canExtend = computed(() => hasRound.value && props.task.resultHash && ['accepted', 'returned'].includes(props.task.status))
const roundName = computed(() => {
  if (context.value?.kind === 'supplement') return '补件'
  if (context.value?.kind === 'review') return '复核'
  return ''
})
const progress = [
  { key: 'receive', title: '收件' },
  { key: 'claim', title: '认领' },
  { key: 'begin', title: '开始处理' }
] as const
const steps = computed(() => progress.map(step => ({ ...step, record: props.task.activity?.[step.key] })))
const nextStep = computed(() => steps.value.find(step => !step.record))

const waiting = computed(() => props.followup.needed || ['sent', 'receipt'].includes(props.task.status))
const ineligible = computed(() => props.locked || props.blocked || props.task.pendingWrite)
</script>

<template>
  <article class="detail" aria-label="任务详情">
    <button class="back" @click="$emit('back')"><ArrowLeft />任务列表</button>
    <header>
      <div class="route">
        <i :class="task.from"></i>{{ role[task.from] }}<span aria-label="交给">→</span
        ><i :class="task.to"></i>{{ role[task.to] }}
      </div>
      <span class="badge" :class="task.status">{{ status[task.status] }}</span>
    </header>
    <h2>{{ task.title }}</h2>
    <p class="note dates">
      创建于 {{ when(task.createdAt) }}
      <span v-if="!task.result && ['pending', 'held', 'review', 'sent'].includes(task.status)">
        到期 {{ when(task.expiresAt) }}
      </span>
    </p>
    <p v-if="context" class="note dates">
      <span>第 {{ context.round }} / {{ context.maxRounds }} 轮{{ roundName }}</span>
      <span>外部编号 {{ context.externalId }}</span>
      <span>材料 {{ context.materialVersion }}</span>
    </p>
    <section class="next" :class="task.status">
      <template v-if="waiting">
        <p class="wait">
          <strong>{{ followup.owner === 'operator' ? '本人处理' : '等待 ' + role[followup.owner] }}</strong>
          <span>已等待 {{ elapsed(followup.since, now) }}</span>
        </p>
        <p class="note">最近确认 · {{ followup.last }}</p>
      </template>
      <p v-if="task.reason" class="reason">{{ task.reason }}</p>
      <p v-if="task.previous && task.status === 'held'" class="note">
        当前进度为「{{ status[task.previous] }}」
      </p>
      <p v-if="task.heldDecision">
        已暂存{{
          task.heldDecision.decision === 'accept' ? '签收' : '拒收'
        }}决定，继续时核对原件后生效。理由为「{{ task.heldDecision.reason }}」。
      </p>
      <p v-if="followup.missing.length">待补齐或核对 · {{ followup.missing.join('、') }}</p>
      <p v-if="task.status === 'review' && !task.pendingWrite && !blocked && (locked || !task.prompt)">
        投递暂不可用。若已发送，请保留记录，避免重复发送。
      </p>
      <p v-else-if="nextId && !blocked && !task.pendingWrite">下一轮已创建，可直接查看进度。</p>
      <p v-else>{{ followup.next }}</p>
      <p v-if="waiting" class="note">{{ followup.avoid }}</p>
      <label v-if="!paused && !ineligible && task.prompt && task.status === 'review'"
        >取件指令
        <textarea readonly rows="5" :value="task.prompt" spellcheck="false"></textarea>
      </label>
      <div class="buttons" v-if="['pending', 'held', 'review', 'sent', 'receipt'].includes(task.status)">
        <button
          v-if="task.status === 'pending'"
          class="primary"
          :disabled="ineligible || paused || !canPrepare(task)"
          @click="$emit('act', 'prepare')"
        >
          登记投递
        </button>
        <button
          v-if="task.status === 'held'"
          class="primary"
          :disabled="ineligible || paused"
          @click="$emit('act', 'resume')"
        >
          继续处理
        </button>
        <button
          v-if="task.status === 'review'"
          class="primary"
          :disabled="locked || paused || blocked"
          @click="$emit('act', 'sent')"
        >
          确认已发送
        </button>
        <button
          v-if="task.status === 'sent' && nextStep"
          :disabled="ineligible || paused"
          @click="$emit('act', nextStep.key)"
        >
          登记{{ nextStep.title }}
        </button>
        <button
          v-if="task.status === 'review' || task.status === 'sent'"
          :class="{ primary: task.status === 'sent' && canComplete(task) }"
          :disabled="ineligible || !canComplete(task)"
          @click="$emit('act', 'complete')"
        >
          回填结果
        </button>
        <button
          v-if="['pending', 'review', 'sent', 'receipt'].includes(task.status)"
          :disabled="locked"
          @click="$emit('act', 'hold')"
        >
          <CirclePause />暂停任务
        </button>
        <button
          v-if="task.status === 'pending' || (task.status === 'held' && task.previous === 'pending')"
          class="flat"
          :disabled="locked"
          @click="$emit('act', 'cancel')"
        >
          撤回任务
        </button>
        <button
          v-if="(task.status === 'review' || task.status === 'sent') && !task.activity?.receive && !hasReadActivity(task)"
          class="flat"
          :disabled="ineligible"
          @click="$emit('act', 'reset')"
        >
          核实未发
        </button>
        <template v-if="task.status === 'receipt'">
          <button class="primary" :disabled="ineligible" @click="$emit('act', 'accept')">
            签收结果
          </button>
          <button
            v-if="hasRound && !task.receiptDelivery"
            :disabled="ineligible || paused"
            @click="$emit('act', 'request-supplement')"
          >退补</button>
          <button :disabled="ineligible" @click="$emit('act', 'reject')">拒收结果</button>
        </template>
      </div>
      <div v-if="context && (context.parentId || nextId || canExtend)" class="buttons">
        <button v-if="context.parentId" @click="$emit('jump', context.parentId)">查看上一轮</button>
        <button v-if="nextId" @click="$emit('jump', nextId)">查看下一轮</button>
        <button
          v-else-if="canExtend"
          class="primary"
          :disabled="ineligible || paused"
          @click="$emit('act', 'create')"
        >{{ task.status === 'returned' ? '新建补件单' : '新建复核单' }}</button>
      </div>
    </section>
    <Materials
      v-if="task.materials"
      :task="task"
      :materials="task.materials"
      :locked="ineligible || paused"
      @act="(action, key) => $emit('act', action, key)"
    />
    <section v-if="task.result !== null">
      <h3>{{ task.materials?.independent ? '复核报告' : '交付结果' }}</h3>
      <pre>{{ task.result }}</pre>
    </section>
    <section>
      <h3>任务内容</h3>
      <pre>{{ task.body }}</pre>
    </section>
    <details v-if="task.activity || task.status === 'sent' || task.result" :open="task.status === 'sent'">
      <summary><ListChecks />接收方处理进度 <ChevronDown /></summary>
      <ol>
        <li v-for="{ key, title, record } in steps" :key="key">
          <time v-if="record">{{ when(record.at) }}</time>
          <span v-if="record">{{ role[record.actor] }} {{ title }} · {{ record.evidence }}</span>
          <span v-else class="note">{{ title }} · 未登记</span>
        </li>
      </ol>
    </details>
    <details>
      <summary><FileText />编号与文件 <ChevronDown /></summary>
      <dl>
        <dt>任务编号</dt>
        <dd>{{ task.id }}</dd>
        <template v-if="context">
          <dt>项目编号</dt><dd>{{ context.projectId }}</dd>
          <dt>尝试号</dt><dd>{{ context.attemptId }}</dd>
          <template v-if="context.parentId">
            <dt>上一轮编号</dt><dd>{{ context.parentId }}</dd>
            <dt>上一轮结果 SHA-256</dt><dd>{{ context.parentResultHash }}</dd>
          </template>
        </template>
        <dt>输入文件</dt>
        <dd>{{ task.inputFile }}</dd>
        <dt>输入 SHA-256</dt>
        <dd>{{ task.inputHash }}</dd>
        <dt>结果文件</dt>
        <dd>{{ task.resultFile }}</dd>
        <template v-if="task.resultHash"
          ><dt>结果 SHA-256</dt>
          <dd>{{ task.resultHash }}</dd></template
        >
      </dl>
    </details>
    <details open>
      <summary><History />操作记录 <ChevronDown /></summary>
      <ol>
        <li v-for="(event, idx) in [...task.history].reverse()" :key="idx">
          <time>{{ when(event.at) }}</time><span>{{ event.message }}</span>
        </li>
      </ol>
    </details>
  </article>
</template>
