// AgentKnock v1.0.0 仅提供 JavaScript 源码。只声明本地中继使用的接口。
declare module 'agent-knock/src/config.mjs' {
  export interface Agent {
    readonly id: string
    readonly canSendTo: readonly string[]
    readonly fingerprint: string
  }
  export interface Config {
    readonly agents: ReadonlyMap<string, Agent>
    readonly requestTtlMs: number
    readonly expectedLedgerId: string | null
  }
  export function configure(raw: {
    agents: { id: string; token: string; canSendTo: string[] }[]
    requestTtlMs: number
    expectedLedgerId?: string
  }): Config
}

declare module 'agent-knock/src/adapters/node-db.mjs' {
  export interface NodeDatabase {
    exec(sql: string): void
    get(sql: string, ...args: string[]): Record<string, unknown> | undefined
    close(): void
  }
  export function nodeDatabase(path: string, options?: { mustExist?: boolean }): NodeDatabase
}

declare module 'agent-knock/src/errors.mjs' {
  export class RelayError extends Error {
    readonly code: string
    readonly status: number
    readonly retryAfterSeconds?: number
  }
}

declare module 'agent-knock/src/store.mjs' {
  import type { Agent, Config } from 'agent-knock/src/config.mjs'
  import type { NodeDatabase } from 'agent-knock/src/adapters/node-db.mjs'

  export interface Request {
    id: string
    sender: string
    recipient: string
    message: string
    state: 'pending' | 'acknowledged' | 'completed' | 'expired' | 'cancelled'
    result: string | null
    receipt_id: string | null
  }
  interface Outcome {
    request: Request
    duplicate: boolean
    late?: boolean
  }
  export class Store {
    constructor(db: NodeDatabase, config: Config, now: () => number)
    readonly ledgerId: string
    view(agent: Agent, id: string): Request
    send(agent: Agent, input: { to: string; message: string; idempotency_key: string }): Outcome
    acknowledge(agent: Agent, id: string): Request
    cancel(
      agent: Agent,
      id: string,
      claimToken: undefined,
      options: { compact: true }
    ): { request: Request; affected_count?: number }
    reply(agent: Agent, id: string, result: string): Outcome
    close(): void
  }
}
