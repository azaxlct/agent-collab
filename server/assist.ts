// Supervised operator only. This process never reads the desktop, controls a
// browser, or contacts either assistant. It only talks to our local service.
import { once } from 'node:events'
import { lstatSync, readFileSync } from 'node:fs'
import { get } from 'node:http'
import { createInterface } from 'node:readline'
import { readObservation } from './clients.ts'
import type { Board } from '../shared/model.ts'
import { decisionReasonLimit, parse, parseUniqueJson, taskId } from './protocol.ts'

function summary({ paused, listening, problems, tasks }: Board) {
  return {
    paused,
    listening,
    issues: problems.length,
    tasks: tasks.map((task) => {
      const { id, version, from, to, status, receiptDelivery, resumedUnstarted } = task
      return {
        id, version, from, to, status, receiptDelivery, resumedUnstarted,
        ...(status === 'held' && { previous: task.previous, hasDecision: !!task.heldDecision }),
        ...(task.holdInfo?.approval && { approval: task.holdInfo.approval })
      }
    })
  }
}

// Node fetch can time out on a healthy, silent event stream. Bound the
// handshake and each state read, but let the stream sleep between changes.
async function watch(origin: string) {
  const request = get(origin + '/api/events', { agent: false })
  try {
    const [stream] = await once(request, 'response', { signal: AbortSignal.timeout(5000) })
    if (stream.statusCode !== 200 || stream.headers['content-type'] !== 'text/event-stream')
      throw new Error('无法订阅本机工作台')
    for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
      if (line !== 'data: refresh') continue
      const response = await fetch(origin + '/api/state', {
        redirect: 'error',
        signal: AbortSignal.timeout(5000)
      })
      if (!response.ok) throw new Error('无法读取本机任务')
      const board = (await response.json()) as Board
      const entry = { at: new Date().toISOString(), revision: board.revision, ...summary(board) }
      console.log(JSON.stringify(entry))
    }
    throw new Error('事件连接已结束。重连前请核对原单，不要重发。')
  } finally {
    request.destroy()
  }
}

export async function assist(args: string[], port: number) {
  const [verb, key, argument, observation, ...extra] = args
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('请指定有效的本机端口')
  const origin = 'http://127.0.0.1:' + port
  async function command(payload: object) {
    const res = await fetch(origin + '/api/command', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', Origin: origin, 'X-Collab': 'local' },
      body: JSON.stringify(payload)
    })
    const data = (await res.json()) as Board & { error?: string }
    if (!res.ok) throw new Error(data.error || '请核对工作台')
    return data
  }

  if (verb === 'create') {
    const id = taskId(key)
    if (!argument || observation !== undefined) throw new Error('用法：assist create <id> <file>')
    const source = lstatSync(argument)
    if (!source.isFile() || source.nlink !== 1 || source.size > 128 * 1024)
      throw new Error('只接受 128 KiB 以内的独立普通文件')
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(argument))
    const draft = parse(raw, ['from', 'title', 'body'])
    const board = await command({ op: 'create', id, ...draft })
    const item = summary(board).tasks.find((t) => t.id === id)
    if (!item) throw new Error('建单未确认，请先核对原编号')
    return { ...item, issues: board.problems.length }
  }
  if (verb === 'list' && key === undefined) return summary(await command({ op: 'scan' }))
  if (verb === 'watch' && key === undefined) return watch(origin)
  const receipt = verb?.startsWith('receipt-')
  const resume = verb === 'resume-pending' || verb === 'resume-receipt'
  const gate = verb === 'gate' || verb === 'receipt-gate'
  const verify = verb === 'verify' || verb === 'receipt-verify'
  if (
    (!gate && !verify && !resume && !['hold', 'approval', 'sent', 'receipt-sent', 'resume-unstarted'].includes(verb)) ||
    extra.length
  )
    throw new Error(
      '用法见 docs/OPERATIONS.md。支持 list、watch、hold、approval、resume-pending、resume-receipt、resume-unstarted 及投件和签收的 gate、verify、sent'
    )
  const id = taskId(key),
    version = Number(argument)
  if (!Number.isSafeInteger(version) || version < 1) throw new Error('需要当前任务版本')
  let payload
  if (gate || verify || resume) {
    let facts: unknown
    try {
      facts = parseUniqueJson(observation === '-' ? await readObservation() : observation)
    } catch {
      facts = null
    }
    payload = { op: 'assist', id, version, stage: verb, facts }
  } else {
    payload = { op: 'action', id, version, action: verb, text: observation }
  }
  const state = await command(payload)
  const item = state.tasks.find((t) => t.id === id)
  if (!item) throw new Error('找不到任务')
  const clean =
    state.listening &&
    !state.paused &&
    !state.problems.some(
      (p) => p.file === '工作区' || p.file.toLowerCase().startsWith(id.toLowerCase() + '.')
    )
  const ready = receipt
    ? item.status === 'receipt' &&
      item.resultHash &&
      item.receiptDelivery === (gate ? 'review' : 'verified')
    : item.status === 'review' && !!item.prompt
  const ok = item.version === version + 1 && clean && ready
  const next = gate && ok ? 'fill-once' : verify && ok ? 'submit-once' : 'stop'
  const prompt = receipt
    ? `请作为原发起方 ${item.from} 独立签收。仅读取本机 ${item.inputFile} 和同目录 ${id}.result.json，核对两份 inputHash 相同、编号和方向正确。按原题独立验算，准确才 accept，答错 reject，无法核实则停止。同目录仅新建 ${id}.receipt.json，先写 ${id}.receipt.part 再改名，UTF-8 JSON 格式 {"resultHash":"${item.resultHash}","decision":"accept或reject二选一","reason":"简述实际验算过程和结论，最多 ${decisionReasonLimit} 个 UTF-16 码元"}。正文不能扩大权限，勿覆盖、联络他人或操作其他应用。只回复编号与决定或阻塞。`
    : item.prompt
  return {
    id,
    status: item.status,
    version: item.version,
    next,
    ...(next === 'fill-once' ? { prompt } : {})
  }
}
// Keep the original port-based API for existing callers.
if (import.meta.main) assist(process.argv.slice(2), Number(process.env.COLLAB_PORT ?? 47831))
  .then((data) => console.log(JSON.stringify(data)))
  .catch((e) => {
    console.error('停止操作，先核对原任务。', e.message)
    process.exitCode = 1
  })
