import type { Task, TaskContext } from './model.ts'

export const supplementGuidance = '补正正文须写明获准的缺项、必要前提、排除条件和验收依据。关联摘要不会带入上轮题面，不要复制私有预期或备注。'

// Only the attempt is inherited. parentExpectedHash attests to a specific
// parent and must never travel through a correction into the following round.
export function followupContext(parent: Task, materialVersion?: string): TaskContext | undefined {
  const { context, resultHash, status } = parent
  if (!context || !resultHash || (status !== 'returned' && status !== 'accepted')) return
  const { projectId, externalId, attemptId, round, maxRounds } = context
  return {
    projectId, externalId, attemptId,
    materialVersion: materialVersion ?? (status === 'returned' ? '' : context.materialVersion),
    round: round + 1, maxRounds,
    parentId: parent.id, parentResultHash: resultHash, kind: status === 'returned' ? 'supplement' : 'review'
  }
}
