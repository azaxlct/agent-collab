export type Role = 'dot' | 'muse'
export type ApprovalSource = 'codex' | Role
export type Status =
  'pending' | 'held' | 'review' | 'sent' | 'receipt' | 'accepted' | 'rejected' | 'cancelled' | 'expired'
export interface Task {
  id: string
  from: Role
  to: Role
  title: string
  body: string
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
  history: { at: number; message: string }[]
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
export type Command =
  | { op: 'create'; id: string; from: Role; title: string; body: string }
  | { op: 'action'; id: string; version: number; action: Action; text?: string }
  | { op: 'pause'; paused: boolean; revision: number }
  | { op: 'scan' }
