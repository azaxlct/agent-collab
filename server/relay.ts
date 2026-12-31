import { randomBytes } from 'node:crypto'
import { nodeDatabase, type NodeDatabase } from 'agent-knock/src/adapters/node-db.mjs'
import { configure, type Agent } from 'agent-knock/src/config.mjs'
import { RelayError } from 'agent-knock/src/errors.mjs'
import { Store, type Request } from 'agent-knock/src/store.mjs'
import type { Role } from '../shared/model.ts'

const peer: Record<Role, Role> = { dot: 'muse', muse: 'dot' }

function checkDirection(request: Request, to: Role) {
  if (request.sender !== peer[to] || request.recipient !== to) {
    throw new Error('中继方向不一致，请核对原任务')
  }
}

// 过期请求仍需按旧号查询。上游把迟到回复单列，不能将它当作完成回执。
function checkRoute(request: Request, to: Role) {
  checkDirection(request, to)
  if (request.state === 'expired' || request.state === 'cancelled') {
    throw new Error('中继请求已过期或撤销，请核对原任务')
  }
}

export class Relay {
  readonly ledgerId: string
  readonly #db: NodeDatabase
  readonly #store: Store
  readonly #agents: ReadonlyMap<string, Agent>

  constructor(path: string, now: () => number, expectedLedgerId?: string) {
    // 两个身份只在进程内使用，不开网络服务，也不使用绑定凭据指纹的执行租约。
    const config = configure({
      agents: Object.entries(peer).map(([id, to]) => ({
        id,
        canSendTo: [to],
        token: randomBytes(32).toString('base64url')
      })),
      requestTtlMs: 30 * 86_400_000,
      expectedLedgerId
    })
    this.#agents = config.agents
    this.#db = nodeDatabase(path, { mustExist: expectedLedgerId !== undefined })
    try {
      this.#store = new Store(this.#db, config, now)
      this.ledgerId = this.#store.ledgerId
      // 本项目的任务号在两个方向间也必须唯一，上游默认仅在各发送者内去重。
      this.#db.exec('CREATE UNIQUE INDEX IF NOT EXISTS ac_task_key ON requests(idem)')
    } catch (error) {
      this.#db.close()
      throw error
    }
  }

  #agent(role: Role): Agent {
    const agent = this.#agents.get(role)
    if (!agent) throw new Error('未知中继身份')
    return agent
  }

  ensure(id: string, from: Role, inputHash: string): string {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new Error('任务号格式不正确')
    const agent = this.#agent(from)
    const to = peer[from]
    const message = id + ' ' + inputHash
    // v1.0.0 会重新分配满 30 天的终态幂等键。先找原号，避免对账时生成第二份工作。
    const prior = this.#db.get('SELECT id FROM requests WHERE idem = ?', id)
    let request: Request
    try {
      request = prior
        ? this.#store.view(agent, String(prior.id))
        : this.#store.send(agent, { to, message, idempotency_key: id }).request
    } catch (error) {
      if (error instanceof RelayError && error.code === 'rate_limit') {
        throw new Error(
          `中继每个发起方每分钟最多新增 30 条任务，请在 ${error.retryAfterSeconds ?? 60} 秒后重新核对`
        )
      }
      if (error instanceof RelayError && error.code === 'inbox_full') {
        throw new Error('接收方已有 100 条在途任务，请先处理已有待办，再重新核对')
      }
      throw error
    }
    checkRoute(request, to)
    if (request.message !== message) throw new Error('同号任务输入摘要不一致，请核对原件')
    return request.id
  }

  acknowledge(requestId: string, to: Role): void {
    const agent = this.#agent(to)
    const request = this.#store.view(agent, requestId)
    checkRoute(request, to)
    if (request.state === 'pending') this.#store.acknowledge(agent, requestId)
  }

  cancel(requestId: string, from: Role): void {
    const agent = this.#agent(from)
    const request = this.#store.view(agent, requestId)
    checkDirection(request, peer[from])
    if (request.state === 'cancelled' || request.state === 'expired') return
    if (request.state === 'completed') throw new Error('中继已有结果，不能撤销，请核对原回执')
    try {
      this.#store.cancel(agent, requestId, undefined, { compact: true })
    } catch (error) {
      // 读取和撤销事务之间也可能刚好越过有效期。
      if (
        error instanceof RelayError &&
        error.code === 'request_closed' &&
        this.#store.view(agent, requestId).state === 'expired'
      )
        return
      throw error
    }
  }

  reply(requestId: string, to: Role, resultHash: string): void {
    const agent = this.#agent(to)
    checkRoute(this.#store.view(agent, requestId), to)
    const { request, late } = this.#store.reply(agent, requestId, resultHash)
    if (late || request.state !== 'completed' || request.result !== resultHash || !request.receipt_id) {
      throw new Error('中继未确认结果，请核对原回执')
    }
  }

  close(): void {
    this.#store.close()
  }
}
