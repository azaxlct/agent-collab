import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { Board, Task, TaskContext } from '../shared/model.ts'
import { attention, canComplete, hasFileProblem } from '../shared/attention.ts'
import { checkParent, lockedExpectation, reference, sameAttempt, validateDraft } from './context.ts'
import { maxPackageBytes } from './files.ts'
import { readSource } from './material-files.ts'
import { fileKey, type FileOptions, materialRoot, sha256 } from './pack.ts'
import type { Service } from './service.ts'
import { hash, Invalid, requireState, supplementGuidance } from './protocol.ts'
import { type compareQaAgreement, verifyQaEvidence } from './qa-evidence.ts'

const projectId = 'yakusokux-qa'
const localId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/)
const optionsSchema = z.strictObject({
  externalId: reference, attemptId: reference, projectionSha256: sha256, reportSha256: sha256.optional(),
  planSha: sha256.optional(), scope: z.string().min(1).max(256),
  from: z.enum(['dot', 'muse']),
  // This label is visible before release. Never generate it from a finding.
  materialVersion: reference.regex(/^(?:v|pack-)?[0-9]+(?:[._-][0-9]+)*$/),
  maxRounds: z.string().regex(/^(?:[1-9]|1[0-9]|20)$/).optional(),
  after: localId.optional(), newReview: z.literal(true).optional(), supplyTo: localId.optional(),
  reportKey: fileKey.optional(), projectionKey: fileKey.optional()
})
type Options = z.infer<typeof optionsSchema>

function digest(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex')
}

// Derive the entire first phase from the operator's predeclared, enumerated
// scope. Even projection identifiers, field names, sizes and counts may give
// away an outcome. No text or selection from results enters this function.
function blindBrief(scope: string) {
  const [kind, names] = scope.split(':')
  return {
    kind, scope: names.split(','),
    question: kind === 'observe'
      ? '按约定访次分别列出应观察的行为、先后关系和判断所需记录。'
      : '按约定业务组分别列出预期行为、不变量和判断所需事实。',
    method: '先依据已获准的规则独立写下预期与推导依据。依据不足时注明未验，不能猜测或重做现场操作。'
  }
}

function nextRound(options: Options, current?: Task) {
  const { from, externalId, attemptId, materialVersion, after, maxRounds } = options
  const previous = current?.context
  if (current) {
    requireState(after === current.id && previous && current.resultHash &&
      (current.status === 'accepted' || current.status === 'returned'),
      '只允许从当前已退补或已签收的上一轮续单')
    requireState(!maxRounds || Number(maxRounds) === previous.maxRounds, '续单必须沿用首轮上限')
    requireState(previous.round < previous.maxRounds, '本次尝试已到轮次上限')
  } else requireState(!after, '未找到指定的上一轮，不能改建首单')
  const round = (previous?.round ?? 0) + 1
  const context: TaskContext = { projectId, externalId, attemptId, materialVersion, round,
    maxRounds: previous?.maxRounds ?? Number(maxRounds ?? 1),
    ...(current && { parentId: current.id, parentResultHash: current.resultHash!,
      kind: current.status === 'returned' ? 'supplement' : 'review' }) }
  if (current) checkParent(context, from, current)
  return context
}

// A reference for an ordinary correction only. No draft body, attached
// candidates or approval token. Never walk past the immediate parent.
async function checkReturn(origin: string, snapshot: { instance: string; revision: number },
  parent: Task, context: TaskContext, options: Options) {
  const lock = lockedExpectation(parent)
  const status = lock ? 'locked' : parent.materials?.independent ? 'unverified' : 'not-recorded'
  const result = lock && await checkPair(origin, { ...snapshot, mode: 'return', id: parent.id,
    version: parent.version, scope: options.scope, planSha: options.planSha }).catch(() => null)
  const scopeCheck = result?.agreement?.scopeCheck ?? 'unverified'
  const planCheck = result?.agreement?.planCheck ?? 'unverified'
  const changed = scopeCheck === 'different' || planCheck === 'different'
  const comparable = scopeCheck === 'same' && (planCheck === 'same' || planCheck === 'not-bound')
  const guidance = !lock ? '紧邻退补单没有可核实的锁定预期，请回原单核对，勿借用其他轮的预期。'
    : changed ? '约定范围或计划已变，不能直接套用原预期。回原单核对新问题、复核资格和授权。'
    : !comparable ? '缺少可核实的原范围或计划，请回原单人工核对，不能自动引用原预期。'
    : '获准后回原单核实是否同一接收人、预期覆盖及退补范围。仅在都确认后，普通续单可引用此 context。' + supplementGuidance
  return {
    action: 'check-return', id: parent.id, version: parent.version, from: parent.from,
    round: parent.context!.round, materialVersion: parent.context!.materialVersion,
    context: lock && comparable ? { ...context, parentExpectedHash: lock.hash } : context,
    expectation: { status, ...(lock && { actor: lock.actor, at: lock.at }) },
    scopeCheck, planCheck, coverage: changed ? 'changed' : 'unverified', guidance,
    recipientIdentity: 'unverified', authorization: 'unverified', eligibility: 'unverified',
    avoid: '已看过答案不能重建独立性。新问题另核资格，确需独立推导才用 --new-review。不得自动交付材料。',
    next: 'stop'
  }
}

function file(key: string, phase: 'input' | 'actual', version: string, source: Options['from'], bytes: Buffer) {
  return { key, phase, source, version, sha256: digest(bytes), data: bytes.toString('base64') }
}

// Reusing a task sends no candidate information. A return compares only
// the proposed scope and plan. Only a real supply proposes file digests.
async function checkPair(origin: string, request: object) {
  const response = await fetch(origin + '/api/qa-check', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
    headers: { 'Content-Type': 'application/json', Origin: origin, 'X-Collab': 'local' },
    body: JSON.stringify(request)
  })
  const result = await response.json() as ReturnType<Service['checkQaMaterials']> &
    { error?: string; agreement?: ReturnType<typeof compareQaAgreement> }
  requireState(response.ok && Array.isArray(result.verified), result.error || '请核对同版原单的配对记录')
  return result
}

async function existing(origin: string, snapshot: { instance: string; revision: number }, board: Board,
  task: Task, available: boolean, options: Options, report: Buffer, projection: Buffer) {
  const { id, status, version, from, materials: m } = task
  const { round, maxRounds, materialVersion } = task.context!
  const { missing, next, avoid } = attention(board, task, Date.now())
  const versionMatches = materialVersion === options.materialVersion
  const fromMatches = from === options.from
  const base = { id, status, version, from, round, maxRounds, materialVersion, missing, avoid }
  const unverified = (reason: string, guidance = next) => ({
    ...base, guidance, comparison: { status: 'unverified', reason, versionMatches, fromMatches }
  })
  if (!available) return unverified('unavailable', '先核对暂停、监听、在途文件和各轮异常，恢复后再查原单。')
  if (!m?.independent) return unverified('no-pair', '本轮没有独立文件配对记录，请按原单核对交付。')
  if (!m.released) return unverified('unreleased')
  if (m.files.some(f => f.state === 'unreadable')) return unverified('unreadable')
  if (missing.length) return unverified('missing', status === 'sent' && versionMatches && fromMatches
    ? '按原约定核对缺件编号和角色，同版补件用 qa-draft --supply-to 预览，勿覆盖已交件。'
    : '先核对本轮状态、方向和版号，再决定是否可在原单补件。')
  // Do not even ask the service about roles until every file was read.
  if (!canComplete(task)) return unverified('unread')
  const actual = m.files.filter(f => f.phase === 'actual')
  const checked = await checkPair(origin, { ...snapshot, id, version, mode: 'existing' }).catch(() => null)
  if (!checked || !actual.every(f => f.read && f.sha256 && checked.verified.includes(f.key)))
    return unverified('recheck', '快照或原件无法确认，检查工作区、原件和共享副本后重新查询。')

  const recorded = !!checked.reportKey && !!checked.projectionKey
  if (recorded && options.reportKey &&
    (options.reportKey !== checked.reportKey || options.projectionKey !== checked.projectionKey))
    return unverified('role-conflict', '指定角色与原登记不一致，请核对原单编号。')
  const r = digest(report), p = digest(projection)
  // Old unbound packs can only prove a complete, unambiguous match. A
  // mismatch against arbitrary attachments would be a false difference.
  const basis = recorded ? 'registered' : options.reportKey ? 'specified' : 'exact-bytes'
  const select = (key: string | undefined, expected: string) => key
    ? actual.find(f => f.key === key)
    : actual.length === 2 && actual.find(f => f.sha256 === expected)
  const a = select(checked.reportKey ?? options.reportKey, r)
  const b = select(checked.projectionKey ?? options.projectionKey, p)
  if (!a || !b || a === b)
    return unverified('unknown-roles', '按原约定同时指定 --report-key 和 --projection-key 再查，不猜角色。')
  const bytesMatch = a.sha256 === r && b.sha256 === p
  const same = versionMatches && fromMatches && bytesMatch
  const comparison = { status: same ? 'same' : 'different', basis, versionMatches, fromMatches,
    report: a.sha256 === r ? 'same' : 'different', projection: b.sha256 === p ? 'same' : 'different' }
  const guidance = same ? next : !versionMatches || !fromMatches
    ? '核对最新轮的方向和材料版号，不能把其他轮的材料当作本轮交付。'
    : '核对本轮原件与修改依据。确需修订已交件时按原状态审核退补或续轮，勿直接覆盖。'
  return { ...base, comparison, guidance }
}

function supplementation(task: Task | undefined, options: Options, report: Buffer, projection: Buffer) {
  const { supplyTo, reportKey, projectionKey, from, materialVersion } = options
  requireState(task && task.id === supplyTo && task.context?.materialVersion === materialVersion &&
    task.from === from && task.status === 'sent' && task.materials?.independent && task.materials.released,
    '只能补交当前已开放实际材料的同方向、同版原单')
  requireState((reportKey || projectionKey) && reportKey !== projectionKey, '请分别指定报告或投影对应的实际缺件编号')
  const materials = task.materials
  const files = []
  let total = materials.files.reduce((sum, f) => sum + (f.size ?? 0), 0)
  for (const [key, bytes] of [[reportKey, report], [projectionKey, projection]] as const) {
    if (!key) continue
    const slot = materials.files.find(f => f.key === key)
    requireState(slot?.phase === 'actual', '请核对实际材料编号，不能补作首阶段输入')
    if (slot.file) continue
    requireState(slot.source === from && (slot.state === 'missing' || slot.state === 'collected'),
      '请核对缺件状态和来源')
    total += bytes.length
    files.push(file(key, 'actual', slot.version, slot.source, bytes))
  }
  requireState(total <= maxPackageBytes, '补件后材料将超出整单上限')
  return { op: 'supply' as const, id: task.id, version: task.version, files }
}

async function plan(origin: string, board: Board, instance: string, reportName: string, projectionName: string,
  scope: FileOptions, options: Options) {
  const { externalId, attemptId, from, materialVersion, after, supplyTo, reportKey, projectionKey } = options
  requireState(!supplyTo || (!after && !options.maxRounds), '补件不能同时续单或另设轮次')
  const root = materialRoot(scope)
  const report = readSource(root, reportName)
  const projection = readSource(root, projectionName)
  materialRoot(scope)
  verifyQaEvidence(report, projection, options)
  const reportCheck = options.reportSha256 ? 'matched' : 'not-provided'
  const rounds = board.tasks.filter(t => t.context && sameAttempt(t.context, { projectId, externalId, attemptId }))
    .sort((a, b) => a.context!.round - b.context!.round)
  const current = rounds.at(-1)
  requireState(!options.newReview || (after && current?.status === 'returned'),
    '--new-review 仅用于已核实需另作独立推导的退补续轮')
  const snapshot = { instance, revision: board.revision }
  const available = board.listening && !board.paused && !board.problems.some(p => p.file === '工作区') &&
    rounds.every(t => !t.pendingWrite && !hasFileProblem(board, t.id))
  if (!supplyTo && (reportKey || projectionKey))
    requireState(current && !after && reportKey && projectionKey && reportKey !== projectionKey,
      '查已有单须按原约定同时指定两个不同编号，建单或续轮不能指定材料编号')
  if (current && !after && !supplyTo) {
    const comparison = await existing(origin, snapshot, board, current, available, options, report, projection)
    return { summary: { action: 'existing', ...comparison, reportCheck, next: 'stop' } }
  }
  requireState(available, '工作区或原单暂停、异常或正在写入，请先核对原单')
  // The operator reviews a private receipt for these exact bytes and this
  // snapshot. It is not a transferable approval or an executable pack.
  const inputs = { root, reportName, projectionName, report: digest(report), projection: digest(projection), options }
  if (supplyTo) {
    const batch = { report: inputs.report, projection: inputs.projection, reportKey, projectionKey,
      pairBytes: report.length + projection.length }
    const payload = { ...supplementation(current, options, report, projection), batch }
    const resolved = await checkPair(origin, { ...snapshot, id: payload.id, version: payload.version, batch })
    const slots = payload.files.map(({ key, phase, source, version }) => ({ key, phase, source, version }))
    const preview = { action: 'supply', id: payload.id, version: payload.version, projectId, externalId,
      attemptId, materialVersion, scope: options.scope, reportCheck, reportKey: resolved.reportKey,
      projectionKey: resolved.projectionKey, verified: resolved.verified, slots }
    const reviewHash = hash({ ...snapshot, inputs, preview })
    return { summary: { ...preview, reviewHash, next: 'stop' }, command: { op: 'qa', ...snapshot, payload } }
  }
  const context = nextRound(options, current)
  if (current?.status === 'returned' && !options.newReview)
    return { summary: { ...await checkReturn(origin, snapshot, current, context, options), reportCheck } }
  const id = 'qa-' + hash({ projectId, externalId, attemptId, round: context.round }).slice(0, 24)
  const draft = validateDraft({
    from, title: '独立核对约定范围',
    body: '先核对范围，独立提交预期与依据。获准开放后再对照本次材料，逐项说明差异、缺件和未验项。只做离线核对。',
    context
  })
  const brief = blindBrief(options.scope)
  requireState(!board.tasks.some(t => t.id.toLowerCase() === id.toLowerCase()) && !hasFileProblem(board, id),
    '生成编号已占用或存在同号文件，请保留原件核对')
  const input = Buffer.from(JSON.stringify(brief, null, 2) + '\n')
  requireState(input.length + report.length + projection.length <= maxPackageBytes, '材料合计超出整单上限')
  const preview = { action: 'create', id, ...draft, independent: true, brief, reportCheck,
    ...(current && { eligibility: 'unverified', guidance: '须另核问题范围、复核人独立性和授权。本轮不引用旧预期。' }) }
  const reviewHash = hash({ ...snapshot, inputs, preview })
  const roles = { reportKey: 'report', projectionKey: 'projection' }
  const files = [
    file('brief', 'input', materialVersion, from, input),
    file(roles.reportKey, 'actual', materialVersion, from, report),
    file(roles.projectionKey, 'actual', materialVersion, from, projection)
  ]
  const payload = { op: 'pack', id, ...draft, materials: { independent: true, files } }
  return { summary: { ...preview, reviewHash, next: 'stop' },
    command: { op: 'qa', ...snapshot, roles, newReview: options.newReview, payload } }
}

export async function qaHandoff(origin: string, args: string[], options: FileOptions & { reviewed?: string },
  send: (payload: object, upload: boolean) => Promise<Board>) {
  const [verb, reportName, projectionName] = args
  const { root, workspace, reviewed, ...raw } = options
  const parsed = optionsSchema.safeParse(raw)
  if (args.length !== 3 || !parsed.success)
    throw new Invalid('请核对独立原单号、尝试号、投影及报告摘要、方向、数字版号、范围与轮次参数')
  const response = await fetch(origin + '/api/state?qa=1', { redirect: 'error', signal: AbortSignal.timeout(5000) })
  const instance = response.headers.get('x-collab-instance')
  if (!response.ok || !instance)
    throw new Invalid('请先确认本机工作台支持 QA 草稿，升级后重新启动')
  const board = await response.json() as Board & { qaProtocol?: number }
  requireState(board.qaProtocol === 3, '工作台缺少最新轮材料核对能力，请升级后重启')
  const { summary, command } = await plan(origin, board, instance, reportName, projectionName, { root, workspace }, parsed.data)
  if (verb === 'qa-draft') return summary
  requireState(summary.action !== 'check-return', '退补核对不能直接应用，请核实缺项与授权后按普通续单处理')
  requireState(verb === 'qa-apply' && command && 'reviewHash' in summary && reviewed === summary.reviewHash,
    '原单、材料或草稿已变化，请重新生成并审核，未执行写入')
  const result = await send(command, true)
  const task = result.tasks.find(t => t.id === summary.id)
  requireState(task?.materials && task.context?.attemptId === parsed.data.attemptId &&
    task.context.externalId === parsed.data.externalId && task.context.projectId === projectId,
    '操作结果未确认，请按原单查证，不要重试')
  return { id: task.id, status: task.status, version: task.version, issues: result.problems.length,
    affected: hasFileProblem(result, task.id) || !!task.pendingWrite, next: 'stop' }
}
