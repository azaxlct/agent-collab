import { z } from 'zod'
import type { Role, Task, TaskContext } from '../shared/model.ts'
import { canComplete } from '../shared/attention.ts'
import { expectationDigest, Invalid, materialDigest, parseUniqueJson, requireState, resultDigest } from './protocol.ts'

export const reference = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/)
const step = z.int().min(1).max(20)
// Zod emits fields in declaration order, so the same draft has a stable digest
// regardless of the order of keys in an external JSON document.
const context = z.strictObject({
  projectId: reference,
  externalId: reference,
  attemptId: reference,
  materialVersion: reference,
  round: step,
  maxRounds: step,
  parentId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/).optional(),
  parentResultHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  kind: z.enum(['review', 'supplement']).optional(),
  parentExpectedHash: z.string().regex(/^[a-f0-9]{64}$/).optional()
}).refine(c => c.round <= c.maxRounds && (c.round === 1
  ? !c.kind && !c.parentId && !c.parentResultHash && !c.parentExpectedHash
  : !!c.kind && !!c.parentId && !!c.parentResultHash && (!c.parentExpectedHash || c.kind === 'supplement')))

export const draft = z.strictObject({
  from: z.enum(['dot', 'muse']),
  title: z.string().min(1).max(100).regex(/^[^\r\n]+$/),
  body: z.string().min(1).max(16000),
  context: context.optional()
})

export function referenceId(value: unknown) {
  const result = reference.safeParse(value)
  if (!result.success) throw new Invalid('关联编号限 1 至 64 位，字母或数字开头，可含点、短横线和下划线')
  return result.data
}

export function validateDraft(value: unknown) {
  const result = draft.safeParse(value)
  if (!result.success) throw new Invalid('请核对建单字段、关联编号、轮次上限及上轮引用')
  return result.data
}

export function parseDraft(raw: string) {
  return validateDraft(parseUniqueJson(raw))
}

export type Attempt = Pick<TaskContext, 'projectId' | 'externalId' | 'attemptId'>

export function sameAttempt(a: TaskContext, b: Attempt) {
  return a.projectId === b.projectId && a.externalId === b.externalId && a.attemptId === b.attemptId
}

// Verify only the recorded lock and its link to the immediate result. A
// role, scope or hash cannot establish identity, coverage or authorization.
export function lockedExpectation(parent: Task) {
  const m = parent.materials, e = m?.expected
  if (!m?.independent || !e || !m.released || !canComplete(parent) || !parent.result ||
    !m.files.some(f => f.phase === 'input') || !m.files.some(f => f.phase === 'actual') ||
    e.actor !== parent.to || !m.files.every(f => f.read?.actor === parent.to && f.sha256)) return
  const lock = parent.history.findIndex(h => h.action === 'expect' && h.actor === e.actor && h.at === e.at)
  const release = parent.history.findIndex(h => h.action === 'release' && h.at === m.released!.at)
  if (lock < 0 || release <= lock || e.hash !== expectationDigest(parent, e.actor, e.expectation, e.basis) ||
    m.materialHash !== materialDigest(parent) || parent.resultHash !== resultDigest(parent, parent.result)) return
  return { hash: e.hash, actor: e.actor, at: e.at }
}

export function checkParent(c: TaskContext, from: Role, parent: Task | undefined) {
  requireState(parent?.context && parent.id === c.parentId && sameAttempt(c, parent.context),
    '上轮编号或外部任务与本次尝试不符')
  requireState(c.round === parent.context.round + 1 && c.maxRounds === parent.context.maxRounds,
    '轮次必须连续且沿用首轮上限')
  requireState(parent.resultHash && c.parentResultHash === parent.resultHash, '上轮结果摘要不符')
  if (c.parentExpectedHash) requireState(c.kind === 'supplement' &&
    c.parentExpectedHash === lockedExpectation(parent)?.hash, '无法核实紧邻退补单锁定的原预期及结果，请回原单核对')
  if (c.kind === 'supplement') {
    requireState(parent.status === 'returned' && from === parent.from, '补件须沿用已退补原单的方向')
    requireState(c.materialVersion !== parent.context.materialVersion, '补件须提供新的材料版本')
  } else {
    requireState(parent.status === 'accepted', '请先核实上轮签收决定')
  }
}
