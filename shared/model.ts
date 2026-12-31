export type Role = 'dot' | 'muse'
export type ApprovalSource = 'codex' | Role
export type Status =
  'pending' | 'held' | 'review' | 'sent' | 'receipt' | 'accepted' | 'rejected' | 'returned' | 'cancelled' | 'expired'
export interface TaskContext {
  projectId: string
  externalId: string
  attemptId: string
  materialVersion: string
  round: number
  maxRounds: number
  parentId?: string
  parentResultHash?: string
  kind?: 'review' | 'supplement'
}
export type Progress = 'receive' | 'claim' | 'begin'
export interface Task {
  id: string
  from: Role
  to: Role
  title: string
  body: string
  context?: TaskContext
  activity?: Partial<Record<Progress, { actor: Role; at: number; evidence: string }>>
  status: Status
  previous: Status | null
  holdInfo?: { version: number; since: number; approval?: ApprovalSource }
  heldDecision?: { decision: 'accept' | 'reject'; reason: string }
  resumedUnstarted?: boolean
  receiptDelivery?: 'review' | 'verified' | 'sent'
  reason: string
  createdAt: number
  updatedAt: number
  expiresAt: number
  version: number
  inputHash: string
  inputFile: string
  result: string | null
  resultHash: string | null
  resultFile: string
  prompt: string
  history: { at: number; message: string; action?: Progress | 'request-supplement'; source?: ApprovalSource }[]
}
export interface Board {
  tasks: Task[]
  paused: boolean
  revision: number
  folder: string
  problems: { file: string; reason: string }[]
  listening: boolean
}
export type Action =
  'hold' | 'resume' | 'prepare' | 'sent' | 'reset' | 'complete' | 'accept' | 'reject' | 'cancel'
  | Progress | 'request-supplement'
export type Command =
  | { op: 'create'; id: string; from: Role; title: string; body: string; context?: TaskContext }
  | { op: 'create-linked'; id: string; from: Role; title: string; body: string; context: TaskContext }
  | { op: 'action'; id: string; version: number; action: Action; text?: string; actor?: Role }
  | { op: 'pause'; paused: boolean; revision: number }
  | { op: 'scan' }
