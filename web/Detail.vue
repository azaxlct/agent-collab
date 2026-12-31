<script setup lang="ts">
import { ArrowLeft, ChevronDown, FileText, History, CirclePause } from '@lucide/vue'
import { role, status, when } from './board'
import type { Task, Action, Status } from '../shared/model.ts'

defineProps<{ task: Task; paused: boolean; locked: boolean; blocked: boolean }>()
defineEmits<{ act: [action: Action]; back: [] }>()

const help: Record<Status, string> = {
  pending: '先确认专用会话空闲、没有草稿。遇到占用请暂停并留下原因。',
  held: '确认阻塞已解除后继续。原任务号和进度会保留。',
  review: '先核对原会话。确认尚未发送时，才可将下方指令另行交给接收方。发送情况不明时请勿重发。',
  sent: '已记录发送。收到有效结果文件后会进入待签收，也可以手动回填结果。',
  receipt: '核对下方结果和原始要求，再决定签收或拒收。',
  accepted: '结果已签收，交接结束。',
  rejected: '结果已拒收，不会自动重派。',
  cancelled: '任务已撤回，原记录已保留。',
  expired: '已超过处理期限，保留记录供核对。'
}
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
    <section class="next" :class="task.status">
      <p v-if="task.reason" class="reason">{{ task.reason }}</p>
      <p v-if="task.previous && task.status === 'held'" class="note">
        当前进度为「{{ status[task.previous] }}」
      </p>
      <p v-if="task.heldDecision">
        已暂存{{
          task.heldDecision.decision === 'accept' ? '签收' : '拒收'
        }}决定，继续时核对原件后生效。理由为「{{ task.heldDecision.reason }}」。
      </p>
      <p v-if="blocked">相关文件存在异常，请核对原件并重新扫描。请勿继续投递。</p>
      <p v-else-if="task.status === 'review' && (paused || locked || !task.prompt)">
        投递暂不可用。若已发送，请保留记录，避免重复发送。
      </p>
      <p v-else-if="!task.heldDecision">{{ help[task.status] }}</p>
      <label v-if="!paused && !locked && !blocked && task.prompt && task.status === 'review'"
        >取件指令
        <textarea readonly rows="5" :value="task.prompt" spellcheck="false"></textarea>
      </label>
      <div class="buttons" v-if="['pending', 'held', 'review', 'sent', 'receipt'].includes(task.status)">
        <button
          v-if="task.status === 'pending'"
          class="primary"
          :disabled="locked || paused || blocked"
          @click="$emit('act', 'prepare')"
        >
          登记投递
        </button>
        <button
          v-if="task.status === 'held'"
          class="primary"
          :disabled="locked || paused || blocked"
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
          v-if="task.status === 'review' || task.status === 'sent'"
          :class="{ primary: task.status === 'sent' }"
          :disabled="locked || blocked"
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
          v-if="task.status === 'review' || task.status === 'sent'"
          class="flat"
          :disabled="locked || blocked"
          @click="$emit('act', 'reset')"
        >
          核实未发
        </button>
        <template v-if="task.status === 'receipt'">
          <p v-if="task.receiptDelivery">
            已登记请发起方复核。先查原会话与同号签收文件，避免重复发送或重复签收。
          </p>
          <button class="primary" :disabled="locked || blocked" @click="$emit('act', 'accept')">
            签收结果
          </button>
          <button :disabled="locked || blocked" @click="$emit('act', 'reject')">拒收结果</button>
        </template>
      </div>
    </section>
    <section v-if="task.result !== null">
      <h3>交付结果</h3>
      <pre>{{ task.result }}</pre>
    </section>
    <section>
      <h3>任务内容</h3>
      <pre>{{ task.body }}</pre>
    </section>
    <details>
      <summary><FileText />编号与文件 <ChevronDown /></summary>
      <dl>
        <dt>任务编号</dt>
        <dd>{{ task.id }}</dd>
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
