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
  parentExpectedHash?: string
}
export type Progress = 'receive' | 'claim' | 'begin'
export interface Material {
  key: string
  phase: 'input' | 'actual'
  version: string
  source: Role
  state: 'missing' | 'collected' | 'delivered' | 'unreadable' | 'read'
  file?: string
  size?: number
  sha256?: string
  at: number
  read?: { at: number; actor: Role }
  reason?: string
}
export interface Materials {
  independent: boolean
  files: Material[]
  inputManifestHash?: string
  actualManifestHash?: string
  materialHash?: string
  expected?: { actor: Role; at: number; expectation: string; basis: string; hash: string }
  released?: { at: number; reason: string }
}
export type MaterialCommand = { op: 'material'; id: string; version: number } & (
  | { action: 'read' | 'unreadable'; key: string; actor: Role; text: string }
  | { action: 'expect'; actor: Role; expectation: string; basis: string }
  | { action: 'release'; text: string }
)
export interface Task {
  id: string
  from: Role
  to: Role
  title: string
  body: string
  context?: TaskContext
  materials?: Materials
  pendingWrite?: boolean
  packageId?: string
  activity?: Partial<Record<Progress, { actor: Role; at: number; evidence: string }>>
  status: Status
  previous: Status | null
  holdInfo?: { version: number; since: number; approval?: ApprovalSource }
  heldDecision?: { decision: 'accept' | 'reject'; reason: string }
  resumedUnstarted?: boolean
  receiptDelivery?: 'review' | 'verified' | 'sent'
  receiptDraftBlocked?: 'already-rechecked' | 'folder-unverified'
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
  history: {
    at: number
    message: string
    action?: Progress | 'request-supplement' | MaterialCommand['action'] | 'supply' | 'restore-file'
    source?: ApprovalSource
    key?: string
    actor?: Role
    phase?: Status
    keys?: string[]
  }[]
}
export interface Observation {
  at: number
  version: number
  phase: Status
  operation: string
  code: string
  key?: string
  repeats?: number
  lastAt?: number
  recoveredAt?: number
  supersededAt?: number
}
export interface Diagnostics {
  events: Observation[]
  truncated?: boolean
}
export interface Board {
  diagnostics?: { id: string; log: Diagnostics }[]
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
  | MaterialCommand
  | { op: 'create'; id: string; from: Role; title: string; body: string; context?: TaskContext }
  | { op: 'create-linked'; id: string; from: Role; title: string; body: string; context: TaskContext }
  | { op: 'action'; id: string; version: number; action: Action; text?: string; actor?: Role }
  | { op: 'pause'; paused: boolean; revision: number }
  | { op: 'scan' }
