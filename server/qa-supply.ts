import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { Material } from '../shared/model.ts'
import { canComplete } from '../shared/attention.ts'
import { lockedExpectation } from './context.ts'
import { compareQaAgreement } from './qa-evidence.ts'
import { maxPackageBytes, type Exchange } from './files.ts'
import type { Entry, Journal } from './journal.ts'
import { fileKey, sha256 } from './pack.ts'
import { Conflict, hash, Invalid, requireState } from './protocol.ts'

const proof = z.strictObject({
  report: sha256, projection: sha256, reportKey: fileKey.optional(), projectionKey: fileKey.optional(),
  pairBytes: z.int().positive().max(maxPackageBytes).optional()
})
const roles = z.strictObject({ reportKey: fileKey, projectionKey: fileKey })
const proposal = z.object({
  scope: z.string().max(256).regex(/^(business|observe):[a-z]+(,[a-z]+)*$/), planSha: sha256.optional()
})

// Record the explicit role declaration from the QA pack, never a convention
// about filenames or array order. The same private binding survives release.
export function bindQaPack(actual: Material[], raw: unknown) {
  const parsed = roles.safeParse(raw)
  requireState(parsed.success, 'QA 建单须声明两件实际材料的角色')
  const { reportKey, projectionKey } = parsed.data
  const report = actual.find(f => f.key === reportKey)?.sha256
  const projection = actual.find(f => f.key === projectionKey)?.sha256
  requireState(report && projection && report !== projection, '无法核对 QA 实际材料角色')
  return { reportKey, projectionKey, pair: hash({ report, projection }) }
}

function original(row: Entry, slot: Material, db: Journal, exchange: Exchange) {
  // Unread digests never leave the worker. A matching ledger label alone
  // does not prove either the private BLOB or the published copy is intact.
  try {
    const bytes = db.asset(row.task.id, slot.key)
    const digest = createHash('sha256').update(bytes).digest('hex')
    if (slot.file && slot.sha256 === digest && bytes.length === slot.size &&
        exchange.readAsset(row.task.id, slot.key).equals(bytes)) return { digest, bytes }
  } catch { /* Do not return a private path or a database error. */ }
  throw new Conflict('已交材料的私有原件或共享副本无法核对，请保留原单并检查备份')
}

// Keep the validated bytes local to this module. Do not reopen them between
// the integrity check and the comparison of the recorded agreement.
function readPair(row: Entry, db: Journal, exchange: Exchange) {
  const { task, qaSupply } = row
  const m = task.materials
  requireState(task.context?.projectId === 'yakusokux-qa' && m?.independent && m.released &&
    canComplete(task) && !row.publishing?.length, '本轮实际材料尚未全部验读')
  const actual = m.files.filter(f => f.phase === 'actual')
  requireState(actual.every(f => f.read?.actor === task.to), '本轮验读记录不全')
  const files = new Map(actual.map(f => [f.key, original(row, f, db, exchange)]))
  const reportKey = qaSupply?.reportKey, projectionKey = qaSupply?.projectionKey
  if (qaSupply) {
    const binding = bindQaPack(actual, { reportKey, projectionKey })
    requireState(binding.pair === qaSupply.pair, '本轮配对记录异常')
  }
  return { files, checked: { reportKey, projectionKey, verified: [...files.keys()] } }
}

export function inspectReadPair(row: Entry, db: Journal, exchange: Exchange) {
  return readPair(row, db, exchange).checked
}

// Only after release, full readback and return. Keep the report, plan hash
// and observed/missing split inside the worker, even on a parsing failure.
export function inspectReturn(row: Entry, data: Record<string, unknown>, db: Journal, exchange: Exchange) {
  const { task } = row
  const candidate = proposal.safeParse(data)
  requireState(task.status === 'returned' && lockedExpectation(task) && task.context && candidate.success,
    '请先核实退补单的原预期与约定')
  const { checked, files } = readPair(row, db, exchange)
  const { reportKey, projectionKey, verified } = checked
  // Older unbound packs need exactly two actual files. A strict report
  // and its projection have disjoint schemas; try both role assignments.
  const pairs = reportKey && projectionKey ? [[reportKey, projectionKey]]
    : verified.length === 2 ? [verified, [...verified].reverse()] : []
  for (const [report, projection] of pairs) {
    const prior = files.get(projection)!
    try {
      const agreement = compareQaAgreement(files.get(report)!.bytes, prior.bytes,
        { externalId: task.context.externalId, attemptId: task.context.attemptId, projectionSha256: prior.digest },
        candidate.data.scope, candidate.data.planSha)
      return { ...checked, agreement }
    } catch (err) {
      if (!(err instanceof Invalid)) throw err
    }
  }
  return { ...checked, agreement: undefined }
}

// Used unchanged by the read-only preview and again by the single writer.
// Slots marked as existing are evidence, never members of the write set.
export function inspectQaSupply(row: Entry, raw: unknown, db: Journal, exchange: Exchange) {
  const parsed = proof.safeParse(raw)
  requireState(parsed.success, '请使用同版工作台重新核对 QA 文件')
  const { report, projection, reportKey, projectionKey, pairBytes } = parsed.data
  const { task, qaSupply: prior } = row
  const m = task.materials
  requireState(task.context?.projectId === 'yakusokux-qa' && task.status === 'sent' &&
    m?.independent && m.released && !row.publishing?.length, '仅可核对已开放且发布完成的 QA 文件单')
  requireState((reportKey || projectionKey) && reportKey !== projectionKey && report !== projection,
    '请指定不同的报告和投影文件编号')
  const actual = m.files.filter(f => f.phase === 'actual')
  const eligible = (f: Material) => !f.file && f.source === task.from &&
    (f.state === 'missing' || f.state === 'collected')
  // A no-op supply must not serve as an equality test on unread files.
  requireState(!(prior?.reportKey && prior.projectionKey) && actual.some(f =>
    (f.key === reportKey || f.key === projectionKey) && eligible(f)), '所指材料没有可补交的缺件，请沿用原单')
  const pair = hash({ report, projection })
  requireState(!prior || (pair === prior.pair &&
    (!prior.reportKey || !reportKey || prior.reportKey === reportKey) &&
    (!prior.projectionKey || !projectionKey || prior.projectionKey === projectionKey)),
    '本单已补过其他批次或同类材料，请核对第一次补交的原件')
  const keys = { reportKey: reportKey ?? prior?.reportKey, projectionKey: projectionKey ?? prior?.projectionKey }
  // A legacy pack or generic supply can already contain the other member.
  // In the one-key shorthand, only identical bytes can establish its role.
  // Multiple matches require a named key. Never use filenames or slot order.
  if (!keys.reportKey || !keys.projectionKey) {
    const candidates = actual.filter(f => f.file && f.key !== keys.reportKey && f.key !== keys.projectionKey)
    if (candidates.length) {
      const other = !keys.reportKey ? 'reportKey' : 'projectionKey'
      const expected = other === 'reportKey' ? report : projection
      const matches = candidates.filter(f => f.sha256 === expected)
      requireState(matches.length === 1, '已交原件与本次配对不符或有歧义，请按原约定同时指定 --report-key 和 --projection-key')
      keys[other] = matches[0].key
    } else {
      // A partial binding blocks generic supply until this exact pair is
      // complete. Check both slots and both byte lengths before locking it.
      requireState(actual.some(f => f.key !== keys.reportKey && f.key !== keys.projectionKey && eligible(f)),
        '原单没有同一来源可补交的另一件，请核对缺件清单和来源')
      requireState(pairBytes !== undefined, '请使用同版工作台核对整对材料的大小')
      requireState(m.files.reduce((n, f) => n + (f.size ?? 0), pairBytes) <= maxPackageBytes,
        '补齐报告和投影后将超出整单上限，请核对原单材料大小')
    }
  }
  const pending = new Map<string, string>()
  const verified: string[] = []
  for (const [key, digest] of [[keys.reportKey, report], [keys.projectionKey, projection]] as const) {
    if (!key) continue
    const slot = actual.find(f => f.key === key)
    requireState(slot, '请核对实际材料编号，首阶段文件不能参与配对')
    if (slot.file) {
      requireState(original(row, slot, db, exchange).digest === digest, '已交原件与本次报告或投影不符，请找回同一批次')
      verified.push(key)
    } else {
      requireState(eligible(slot) && key !== prior?.reportKey && key !== prior?.projectionKey,
        '请核对原单缺件状态、来源和已登记的配对')
      pending.set(key, digest)
    }
  }
  requireState(pending.size, '所指材料均已交付，请沿用原单，不重复补件')
  return { binding: { pair, ...keys }, verified, pending }
}

export function confirmQaSupply(check: ReturnType<typeof inspectQaSupply>, assets: Map<string, Buffer>) {
  requireState(assets.size === check.pending.size, '补交范围与已核对缺件不一致')
  for (const [key, bytes] of assets) {
    requireState(check.pending.get(key) === createHash('sha256').update(bytes).digest('hex'),
      '补交字节与本次核对的对应材料不符')
  }
  return check.binding
}
