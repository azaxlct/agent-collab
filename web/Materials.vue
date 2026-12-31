<script setup lang="ts">
import { computed } from 'vue'
import { ChevronDown, Files, LockKeyhole } from '@lucide/vue'
import { canComplete, canExpect } from '../shared/attention.ts'
import type { Task, Material, Materials, MaterialCommand } from '../shared/model.ts'
import { role, when } from './board'

const props = defineProps<{ task: Task; materials: Materials; locked: boolean }>()
defineEmits<{ act: [action: MaterialCommand['action'], key?: string] }>()

const labels: Record<Material['state'], string> = {
  missing: '尚未采集',
  collected: '已采集，尚未交付',
  delivered: '已交付，尚未读取',
  unreadable: '无法读取',
  read: '已读取，校验相符'
}
const received = computed(() => props.materials.files.filter(f => f.state === 'read').length)
const ready = computed(() => canComplete(props.task))
const sent = computed(() => props.task.status === 'sent')
function readyForRead(f: Material) {
  const manifest = f.phase === 'input' ? props.materials.inputManifestHash : props.materials.actualManifestHash
  return !!manifest && (f.state === 'delivered' || f.state === 'unreadable')
}
const stage = computed(() => {
  if (props.task.result) return '已收取复核报告'
  if (props.materials.released) return ready.value ? '等待比对报告' : '核对实际材料'
  if (props.materials.expected) return '预期已锁定，等待授权'
  return canExpect(props.task) ? '等待独立预期' : '核对输入材料'
})
</script>

<template>
  <section class="materials" aria-label="附件与复核">
    <h3>{{ materials.independent ? '独立复核' : '交接附件' }}</h3>
    <p v-if="materials.independent">{{ stage }}</p>
    <p class="note">已验读 {{ received }} / {{ materials.files.length }} 份公开材料</p>

    <div v-for="f in materials.files" :key="f.key" class="material">
      <div class="material-head">
        <strong>{{ f.key }}</strong>
        <span>{{ labels[f.state] }}</span>
      </div>
      <p class="note">
        {{ f.phase === 'input' ? '输入' : '实际' }} · {{ f.version }} · {{ role[f.source] }}
        <template v-if="f.size !== undefined"> · {{ f.size.toLocaleString('zh-CN') }} 字节</template>
      </p>
      <p v-if="f.file">{{ f.file }}</p>
      <p v-if="f.reason" class="reason">{{ f.reason }}</p>
      <p v-if="f.read" class="note">{{ role[f.read.actor] }} · {{ when(f.read.at) }}</p>
      <div v-if="sent && readyForRead(f)" class="buttons">
        <button :aria-label="'登记验读 ' + f.key" :disabled="locked" @click="$emit('act', 'read', f.key)">
          登记验读
        </button>
        <button
          v-if="f.state === 'delivered'"
          :aria-label="'无法读取 ' + f.key"
          :disabled="locked"
          @click="$emit('act', 'unreadable', f.key)"
        >无法读取</button>
      </div>
    </div>
    <template v-if="materials.independent">
      <details v-if="materials.expected">
        <summary><LockKeyhole />独立预期与依据<ChevronDown /></summary>
        <dl>
          <dt>提交方与锁定时间</dt>
          <dd>{{ role[materials.expected.actor] }} · {{ when(materials.expected.at) }}</dd>
          <dt>预期</dt><dd class="reason">{{ materials.expected.expectation }}</dd>
          <dt>依据</dt><dd class="reason">{{ materials.expected.basis }}</dd>
          <dt>预期 SHA-256</dt><dd>{{ materials.expected.hash }}</dd>
          <template v-if="materials.released">
            <dt>开放时间与授权依据</dt>
            <dd class="reason">{{ when(materials.released.at) }} · {{ materials.released.reason }}</dd>
          </template>
        </dl>
      </details>
      <p v-if="!materials.released" class="note">
        实际材料尚未开放。锁定独立预期后，仍须本人另行批准开放。
      </p>
      <div v-if="sent && !materials.released && (canExpect(task) || materials.expected)" class="buttons">
        <button v-if="!materials.expected" class="primary" :disabled="locked" @click="$emit('act', 'expect')">
          锁定独立预期
        </button>
        <button v-else class="primary" :disabled="locked" @click="$emit('act', 'release')">
          批准开放实际材料
        </button>
      </div>
    </template>
    <p v-if="sent && !locked" class="note">
      用 <code>assist instructions {{ task.id }}</code> 查看本阶段取件说明。<template v-if="!ready">材料全部验读后才可回填结果。</template>
    </p>
    <details v-if="materials.inputManifestHash">
      <summary><Files />清单与摘要<ChevronDown /></summary>
      <dl>
        <dt>{{ task.id }}.inputs.json</dt><dd>{{ materials.inputManifestHash }}</dd>
        <template v-if="materials.actualManifestHash">
          <dt>{{ task.id }}.actual.json</dt><dd>{{ materials.actualManifestHash }}</dd>
        </template>
        <template v-for="f in materials.files" :key="f.key">
          <template v-if="f.state === 'read' && f.sha256">
            <dt>{{ f.key }} SHA-256</dt><dd>{{ f.sha256 }}</dd>
          </template>
        </template>
        <template v-if="materials.materialHash">
          <dt>材料摘要</dt><dd>{{ materials.materialHash }}</dd>
        </template>
      </dl>
    </details>
  </section>
</template>
