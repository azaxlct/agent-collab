import { z } from 'zod'
import type { Role, Task, TaskContext } from '../shared/model.ts'
import { Invalid, parseUniqueJson, requireState } from './protocol.ts'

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
  kind: z.enum(['review', 'supplement']).optional()
}).refine(c => c.round <= c.maxRounds && (c.round === 1
  ? !c.kind && !c.parentId && !c.parentResultHash
  : !!c.kind && !!c.parentId && !!c.parentResultHash))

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

export function sameAttempt(a: TaskContext, b: TaskContext) {
  return a.projectId === b.projectId && a.externalId === b.externalId && a.attemptId === b.attemptId
}

export function checkParent(c: TaskContext, from: Role, parent: Task | undefined) {
  requireState(parent?.context && parent.id === c.parentId && sameAttempt(c, parent.context),
    '上轮编号或外部任务与本次尝试不符')
  requireState(c.round === parent.context.round + 1 && c.maxRounds === parent.context.maxRounds,
    '轮次必须连续且沿用首轮上限')
  requireState(parent.resultHash && c.parentResultHash === parent.resultHash, '上轮结果摘要不符')
  if (c.kind === 'supplement') {
    requireState(parent.status === 'returned' && from === parent.from, '补件须沿用已退补原单的方向')
    requireState(c.materialVersion !== parent.context.materialVersion, '补件须提供新的材料版本')
  } else {
    requireState(parent.status === 'accepted', '请先核实上轮签收决定')
  }
}
