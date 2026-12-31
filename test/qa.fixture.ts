import { createHash } from 'node:crypto'

export const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
export const json = (data: unknown) => Buffer.from(JSON.stringify(data, null, 2) + '\n')
const meta = {
  schemaVersion: 1, evidenceKind: 'SYNTHETIC', environment: 'SIM', taskId: 'sim-1', runId: 'try-1',
  owner: 'private-owner', space: 'private-space', sourceRef: 'private-source',
  qaSha: 'a'.repeat(40), targetSha: 'b'.repeat(40), observedSha: 'b'.repeat(40),
  serviceBuild: 'private-build', sourceSha256: 'c'.repeat(64)
}
const time = '2026-06-01T10:00:00Z'
function binding(projection: { meta: object }, scope: string) {
  const projectionSha256 = sha(json(projection))
  const input = { externalId: meta.taskId, attemptId: meta.runId, projectionSha256, scope }
  const reference = { meta: structuredClone(projection.meta), sha256: projectionSha256, gaps: [] as string[],
    originalVerified: false, actualConclusion: null, externalActions: 0 }
  return { input, reference }
}

// Same outer shape as v2 runtime. No QA repo, CLI, account or real input needed.
export function businessCase(samples = 3, scopes = ['mobile']) {
  const observations = [1, 2, 3].slice(0, samples).map(i => ({
    lane: scopes[(i - 1) % scopes.length], sampleId: 'private-sample-' + i, capturedAt: time, data: { iphone: null, android: null }
  }))
  const projection = { meta: { ...meta }, observations }
  const { input, reference } = binding(projection, 'business:' + scopes.join(','))
  const results = observations.map(({ data, ...identity }, i) => ({
    ...identity, checks: Array.from({ length: 7 }, (_, j) => ({
      pointId: 'private-point-' + j, verdict: 'PARTIAL', reason: 'private-reason', need: 'private-need',
      sources: [reference.sha256 + '#/observations/' + i + '/data/' + (j % 2 ? 'android' : 'iphone')]
    }))
  }))
  const report = {
    reference, results, status: 'REVIEW_REQUIRED', scopes,
    notExamined: ['orders', 'history', 'settlement', 'exclusive', 'multiple', 'automatic',
      'language', 'admin', 'purchase', 'quote', 'market', 'mobile'].filter(name => !scopes.includes(name)),
    needs: results.flatMap(r => r.checks.map(c => [r.sampleId, c.pointId, c.need].join(' ')))
  }
  return { projection, report, input }
}

export function observeCase(planned = false, kinds = planned ? ['ended'] : ['ended', 'live'],
  count = 1, liveId = '202') {
  const { taskId, runId, environment, targetSha, qaSha } = meta
  const locale = 'en-US'
  const visits = kinds.map(kind => ({ kind, contractId: kind === 'ended' ? '101' : liveId }))
  const plan = planned ? { planSha: sha(Buffer.from(JSON.stringify({
    taskId, runId, environment, targetSha, qaSha, locale, visits
  }))) } : {}
  const projection = { meta: { ...meta, ...plan }, visits: visits.slice(0, count).map((v, i) => ({
    ...v, locale, visitId: 'private-' + v.kind, http: null, book: null,
    startAt: '2026-06-01T10:0' + i + ':00Z', endAt: '2026-06-01T10:0' + i + ':30Z'
  })) }
  const { input, reference } = binding(projection, 'observe:' + kinds.join(','))
  const results = projection.visits.map(({ http, book, ...identity }, i) => {
    const sources = [reference.sha256 + '#/visits/' + i + '/http']
    const checks = [{ pointId: 'API-009.scope', verdict: 'PARTIAL', reason: 'private-1', sources },
      { pointId: 'book.scope', verdict: 'BLOCKED', reason: 'private-2', sources }]
    return { ...identity, checks, unverified: ['API-009.title', 'API-009.category', 'API-024.panel', 'book.' + identity.kind] }
  })
  const report = {
    reference, ...(planned && { projectionReproduced: true }), status: 'REVIEW_REQUIRED',
    missingVisits: kinds.slice(count), needs: ['private-need'], results
  }
  return { projection, report, input: { ...input, ...plan } }
}
