import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { reference } from './context.ts'
import { Invalid, parseUniqueJson } from './protocol.ts'

// Mirror the two QA v2 report envelopes, not their business oracles. Nested
// facts stay opaque except for resolving each check's source in its own row.
const lanes = ['orders', 'history', 'settlement', 'exclusive', 'multiple', 'automatic',
  'language', 'mobile', 'admin', 'purchase', 'quote', 'market'] as const
const kinds = ['ended', 'live'] as const
const code = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/)
const digest = z.string().regex(/^[0-9a-f]{64}$/)
const commit = z.string().regex(/^[0-9a-f]{40}$/)
const text = z.string().refine(s => !!s.trim() && s.isWellFormed() && !s.includes('\0'))
const instant = z.iso.datetime({ offset: true })
  .regex(/T\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/)
const facts = z.custom<Record<string, unknown>>(v => v !== null && typeof v === 'object' && !Array.isArray(v))
const metadata = z.strictObject({
  schemaVersion: z.literal(1), evidenceKind: z.enum(['OBSERVED', 'SYNTHETIC']),
  environment: z.enum(['SIM', 'TEST', 'PROD']), taskId: code, runId: code, owner: code, space: code,
  qaSha: commit, targetSha: commit, observedSha: commit.nullable(), serviceBuild: code.nullable(),
  sourceRef: code, sourceSha256: digest, planSha: digest.optional()
})
const reportReference = z.strictObject({
  meta: metadata, sha256: digest, gaps: z.array(text),
  originalVerified: z.literal(false), actualConclusion: z.null(), externalActions: z.literal(0)
})
const common = {
  reference: reportReference, needs: z.array(text),
  status: z.enum(['REVIEW_REQUIRED', 'COMPARISONS_MATCH'])
}
const finding = z.strictObject({
  pointId: text, verdict: z.enum(['PASS', 'PRODUCT_FAIL', 'PARTIAL', 'BLOCKED', 'UNKNOWN']),
  reason: text, need: text.optional(), sources: z.array(text).min(1)
})
const amount = text.nullable().optional()
const businessFinding = finding.extend({
  targetChildId: text.optional(), unit: text.optional(), expectedE6: amount, actualE6: amount, deltaE6: amount
})
const sample = { lane: z.enum(lanes), sampleId: code, capturedAt: instant }
const businessProjection = z.strictObject({
  meta: metadata, observations: z.array(z.strictObject({ ...sample, data: facts })).min(1)
})
const businessReport = z.strictObject({
  ...common, scopes: z.array(sample.lane).min(1), notExamined: z.array(sample.lane),
  results: z.array(z.strictObject({ ...sample, checks: z.array(businessFinding).min(1) })).min(1)
})
const visit = {
  visitId: code, contractId: code, kind: z.enum(kinds),
  locale: z.enum(['zh-CN', 'zh-TW', 'en-US', 'ja-JP', 'de-DE', 'es-ES', 'fr-FR',
    'id-ID', 'ko-KR', 'pt-BR', 'ru-RU', 'th-TH', 'tr-TR', 'vi-VN']),
  startAt: instant, endAt: instant
}
const observeProjection = z.strictObject({
  meta: metadata,
  visits: z.array(z.strictObject({ ...visit, http: facts.nullable(), book: facts.nullable() })).min(1).max(2)
})
const observeReport = z.strictObject({
  ...common, missingVisits: z.array(visit.kind), projectionReproduced: z.boolean().optional(),
  results: z.array(z.strictObject({
    ...visit, checks: z.array(finding).min(1), unverified: z.array(text)
  })).min(1).max(2)
})

type Binding = { externalId: string; attemptId: string; projectionSha256: string; reportSha256?: string;
  scope: string; planSha?: string }

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Invalid(message)
}

function read<S extends z.ZodType>(bytes: Buffer, schema: S, label: string): z.infer<S> {
  let raw: unknown
  try {
    raw = parseUniqueJson(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    throw new Invalid(label + '须为 UTF-8 JSON，不能包含重复字段')
  }
  const result = schema.safeParse(raw)
  check(result.success, label + '结构不完整、版本字段无效或不符合本次指定类型')
  return result.data
}

function exactSet(actual: readonly string[], expected: readonly string[]) {
  const values = new Set(actual)
  return actual.length === expected.length && actual.length === values.size &&
    expected.length === new Set(expected).size && expected.every(v => values.has(v))
}

// Reconstruct the agreed set from the verified earlier report. A partial
// observation still includes every planned kind in results + missingVisits.
export function compareQaAgreement(reportBytes: Buffer, projectionBytes: Buffer,
  original: Pick<Binding, 'externalId' | 'attemptId' | 'projectionSha256'>,
  scope: string, planSha?: string) {
  const prior = read(reportBytes, z.union([businessReport, observeReport]), '原单报告')
  const type = 'scopes' in prior ? 'business' : 'observe'
  const selected = 'scopes' in prior ? prior.scopes : [...prior.results.map(v => v.kind), ...prior.missingVisits]
  const previousPlan = prior.reference.meta.planSha
  verifyQaEvidence(reportBytes, projectionBytes, { ...original,
    scope: type + ':' + selected.join(','), planSha: previousPlan })
  const [candidateType, members] = scope.split(':')
  const same = type === candidateType && exactSet(selected, members.split(','))
  return {
    scopeCheck: same ? 'same' : 'different',
    planCheck: previousPlan !== planSha ? 'different' : previousPlan ? 'same' : 'not-bound'
  } as const
}

function binding(meta: z.infer<typeof metadata>, ref: z.infer<typeof reportReference>, input: Binding) {
  check(ref.sha256 === input.projectionSha256, '报告引用的投影摘要与原单不符')
  check(meta.taskId === input.externalId && ref.meta.taskId === input.externalId &&
    meta.runId === input.attemptId && ref.meta.runId === input.attemptId, '报告、投影与指定的原单或尝试号不符')
  check(isDeepStrictEqual(meta, ref.meta), '报告与同次投影的元数据不一致')
  check((meta.evidenceKind === 'SYNTHETIC') === (meta.environment === 'SIM'), '证据类型与环境不符')
  check(meta.targetSha === meta.observedSha && meta.serviceBuild && !ref.gaps.length,
    '请补齐版本依据并核对目标版本、实测版本和服务构建')
  check(meta.planSha === input.planSha, '原计划摘要缺失或与投影不符')
}

function sources(checks: z.infer<typeof finding>[], prefix: string, root: unknown) {
  for (const item of checks) for (const source of item.sources) {
    check(source === prefix || source.startsWith(prefix + '/'), '检查项未引用本次投影的对应样本')
    // A pointer can legitimately resolve to null (a fact was not captured).
    // Never look up an inherited member, another row, or a non-index array property.
    let value = root
    for (const token of source.slice(prefix.length).split('/').slice(1)) {
      check(!/~(?![01])/.test(token), '检查项的来源指针转义无效')
      const key = token.replaceAll('~1', '/').replaceAll('~0', '~')
      check(value !== null && typeof value === 'object' && Object.hasOwn(value, key) &&
        (!Array.isArray(value) || /^(0|[1-9]\d*)$/.test(key)), '检查项的来源指针在投影中不存在')
      value = (value as Record<string, unknown>)[key]
    }
  }
}

function summary(report: z.infer<typeof businessReport> | z.infer<typeof observeReport>) {
  const pending = report.results.some(row => row.checks.some(c => c.verdict !== 'PASS') ||
    ('unverified' in row && row.unverified.length > 0)) ||
    ('missingVisits' in report && report.missingVisits.length > 0)
  check(pending === (report.needs.length > 0) && pending === (report.status === 'REVIEW_REQUIRED'),
    '完整报告的待核项、缺样和汇总状态不一致')
}

export function verifyQaEvidence(reportBytes: Buffer, projectionBytes: Buffer, input: Binding): void {
  check(reference.safeParse(input.externalId).success && reference.safeParse(input.attemptId).success,
    '请独立指定工作台可用的原单和尝试号')
  check(createHash('sha256').update(projectionBytes).digest('hex') === input.projectionSha256,
    '投影原字节与原单留存的投影摘要不符')
  if (input.reportSha256 !== undefined)
    check(createHash('sha256').update(reportBytes).digest('hex') === input.reportSha256,
      '完整报告原字节与独立留存的报告摘要不符，请核对同次原件')
  const scope = typeof input.scope === 'string' && /^(business|observe):([a-z]+(?:,[a-z]+)*)$/.exec(input.scope)
  check(scope, '请指定复核类型和明确范围')
  const selected = scope[2].split(',')
  if (scope[1] === 'business') {
    const projection = read(projectionBytes, businessProjection, '业务投影')
    const report = read(reportBytes, businessReport, '业务完整报告')
    check(input.planSha === undefined && projection.meta.planSha === undefined, '业务复核不支持绑定访次计划')
    binding(projection.meta, report.reference, input)
    const rows = projection.observations
    const groups = [...new Set(rows.map(row => row.lane))]
    check(exactSet(selected, groups) && exactSet(report.scopes, groups) &&
      exactSet(report.notExamined, lanes.filter(lane => !groups.includes(lane))), '业务组、未选组或指定范围不一致')
    check(rows.length === report.results.length && new Set(rows.map(row => row.sampleId)).size === rows.length,
      '业务样本数量不符或样本编号重复')
    rows.forEach(({ data, ...identity }, i) => {
      const { checks, ...row } = report.results[i]
      check(isDeepStrictEqual(row, identity), '业务报告样本与投影不对应')
      sources(checks, report.reference.sha256 + '#/observations/' + i + '/data', data)
    })
    summary(report)
    return
  }
  const projection = read(projectionBytes, observeProjection, '访次投影')
  const report = read(reportBytes, observeReport, '访次完整报告')
  binding(projection.meta, report.reference, input)
  check(input.planSha !== undefined || report.projectionReproduced === undefined, '无计划的访次报告不能声明投影复现状态')
  const rows = projection.visits
  const observed = rows.map(v => v.kind)
  check(rows.length !== 2 || (observed[0] === 'ended' && observed[1] === 'live'), '双访次须按已截止、进行中顺序交付')
  check(exactSet([...observed, ...report.missingVisits], selected) &&
    (input.planSha !== undefined || exactSet(selected, kinds)),
    '访次、缺样与指定范围不一致，未绑定计划时须核对默认的两类访次')
  check(rows.length === report.results.length && new Set(rows.map(v => v.visitId)).size === rows.length &&
    new Set(rows.map(v => v.contractId)).size === rows.length, '访次数量不符或访次与目标编号重复')
  rows.forEach((v, i) => {
    const { http, book, ...identity } = v
    const { checks, unverified, ...row } = report.results[i]
    check(isDeepStrictEqual(row, identity), '访次报告样本与投影不对应')
    check(v.locale === rows[0].locale && Date.parse(v.startAt) < Date.parse(v.endAt) &&
      (!i || Date.parse(rows[i - 1].endAt) <= Date.parse(v.startAt)), '访次语言、时间或顺序不符')
    sources(checks, report.reference.sha256 + '#/visits/' + i, v)
  })
  summary(report)
}
