import { Command, CommanderError, Option } from 'commander'
import { execaNode, getOneMessage, sendMessage } from 'execa'
import manifest from '../package.json' with { type: 'json' }
import { assist } from './assist.ts'
import { inputSchema, readRequest } from './pack.ts'
import { qaPrompts } from './qa-prompts.ts'
import { freezeRun, lockQaStart, qaCommand, qaFile, qaTarget, type QaRun } from './qa-run.ts'
import { openBoard } from './browser.ts'
import { once } from 'node:events'
import { lstatSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { clientChecks, observeClients, readShortInput } from './clients.ts'
import { parseUniqueJson } from './protocol.ts'
import { inspect, manage, matches, matchesExplicit, snapshot, type Config } from './instance.ts'
import { barkConfig, checkBark, Reminders, sameBarkConfig } from './reminders.ts'
import { preflight, type Check } from './preflight.ts'

process.umask(0o077)
const worker = process.env.COLLAB_CHILD === '1' && !!process.send && import.meta.main
type Report = {
  ok: boolean
  running?: boolean
  started?: boolean
  url?: string
  exchange?: string
  browserWarning?: string
  error?: string
  checks?: Check[]
  bark?: ReturnType<Reminders['state']>
}

function baseHome() {
  const home = process.env.COLLAB_HOME ?? join(homedir(), 'AgentCollab')
  if (!isAbsolute(home)) throw new Error('COLLAB_HOME 必须是绝对路径')
  return resolve(home)
}

function config(): Config {
  const home = baseHome()
  const exchange = process.env.COLLAB_EXCHANGE ?? join(home, 'exchange')
  if (!isAbsolute(exchange)) throw new Error('COLLAB_EXCHANGE 必须是绝对路径')
  const value = process.env.COLLAB_PORT ?? '47831'
  if (!/^\d+$/.test(value) || Number(value) > 65535) throw new Error('COLLAB_PORT 必须是 0 至 65535 的整数')
  return { home, exchange: resolve(exchange), port: Number(value) }
}

async function portCheck(port: number): Promise<Check> {
  const probe = createServer()
  try {
    probe.listen(port, '127.0.0.1')
    await once(probe, 'listening')
    return { name: 'port', ok: true, message: '本机端口可用' }
  } catch {
    return { name: 'port', ok: false, message: '端口不可用，请核对原服务或设置其他 COLLAB_PORT' }
  } finally {
    if (probe.listening) await new Promise<void>((done) => probe.close(() => done()))
  }
}

// A service started by older versions may hold the lock without a control
// socket. Never mistake that for a stopped service or try to kill it by PID.
async function checkWriter(home: string) {
  const file = join(home, 'private', 'owner.sqlite')
  const st = lstatSync(file, { throwIfNoEntry: false })
  if (!st) return
  if (!st.isFile() || st.nlink !== 1) throw new Error('工作区锁必须是独立普通文件')
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    db.prepare('PRAGMA schema_version').get()
  } catch {
    throw new Error('工作区已占用或锁无法核实，请在原服务终端检查')
  } finally {
    db.close()
  }
}

async function run(verb: string, cfg: Config, raw?: string, dryRun = false, qa?: QaRun): Promise<Report> {
  const supervised = raw !== undefined
  const state = await inspect(cfg, verb === 'stop', qa?.key)
  if (!state.running && !qa) await checkWriter(cfg.home)
  if (verb === 'status' || verb === 'stop') {
    if (state.running && !matchesExplicit(cfg, state))
      return { ...state, ok: false, error: '工作区实际端口或共享目录与传入配置不符' }
    return { ok: !state.running || state.listening, ...state }
  }

  const bark = barkConfig(process.env.COLLAB_BARK_REPO, process.env.COLLAB_BLOCKED_AFTER, dryRun)
  if (!qa && verb !== 'doctor' && lstatSync(qaFile(cfg.home), { throwIfNoEntry: false }))
    throw new Error('QA 专用工作区只能以原单和尝试号通过 qa start 启动')
  const checks = await preflight(cfg.home, cfg.exchange, undefined, !!qa)
  // A plain doctor may inspect an existing instance. Starting without alerts
  // must never silently reuse a process that sends real notifications.
  if (state.running && (verb !== 'doctor' || bark) && !sameBarkConfig(bark, state.bark))
    checks.push({ name: 'bark', ok: false, message: '运行中的提醒配置不同，请核对原实例，按需停止再重开' })
  else if (bark) checks.push(await checkBark(bark))
  if (state.running) {
    const ok = matches(cfg, state) && state.listening
    checks.push({ name: 'instance', ok, message: ok ? '工作区已启动' : '原服务配置不符或监听已中断' })
  } else checks.push(await portCheck(cfg.port))
  const clients = clientChecks(raw ?? '')
  const clientsReady = clients.every((c) => c.ok)
  const localReady = checks.every((c) => c.ok)
  const report = {
    ok: localReady && (!supervised || clientsReady), ...state, checks,
    localReady, clientsReady, clients, clientsRequired: supervised
  }
  if (!report.ok || verb === 'doctor') return report
  if (state.running) {
    if (verb === 'run' && !worker) throw new Error('该工作区已有实例，请用 status 查看')
    return { ...report, started: false }
  }

  // Import only after reporting missing runtime dependencies and assets.
  const { serve } = await import('./http.ts')
  const lock = qa && lockQaStart(cfg.home, qa)
  let active: Awaited<ReturnType<typeof serve>> | undefined
  try {
    if (qa) {
      const existing = await inspect(cfg, false, qa.key)
      if (existing.running) return { ...report, ...existing, ok: existing.listening, started: false }
      await checkWriter(cfg.home)
    }
    const app = await serve(cfg.home, cfg.port, cfg.exchange, qa && {
      projectId: 'yakusokux-qa', externalId: qa.taskId, attemptId: qa.runId
    })
    active = app
    if (!app.service.state().listening) throw new Error('监听未就绪，请核对工作区')
    const reminders = bark && new Reminders(cfg.home, bark)
    const stop = await manage(app, cfg.home, reminders, qa && {
      key: qa.key, freeze: () => freezeRun(cfg.home, qa, app.service.trace())
    })
    lock?.confirm()
    const close = () => void stop().catch(() => { process.exitCode = 1 })
    process.once('SIGINT', close)
    process.once('SIGTERM', close)
    return { ...report, ...snapshot(app, reminders), started: true }
  } catch (error) {
    if (active) {
      lock?.close()
      await active.close()
    }
    throw error
  } finally { lock?.close() }
}

// Wait for the child's actual post-listen response. A successful spawn alone
// cannot tell the caller whether the workspace lock and HTTP bind succeeded.
async function background(raw: string | undefined, dryRun: boolean, qa?: { cfg: Config; run: QaRun }) {
  const child = execaNode(fileURLToPath(import.meta.url), ['run'], {
    detached: true, windowsHide: true, stdio: 'ignore', nodeOptions: [],
    env: { COLLAB_CHILD: '1', ...(qa && { COLLAB_HOME: qa.cfg.home, COLLAB_EXCHANGE: qa.cfg.exchange,
      COLLAB_PORT: '0', COLLAB_OPEN: '0' }) },
    ipcInput: { raw: raw ?? null, dryRun, qa: qa?.run }, reject: false
  })
  const deadline = setTimeout(() => child.kill(), 20_000)
  try {
    return await child.getOneMessage() as Report
  } catch {
    throw new Error('启动未确认，请用 status 核对原工作区')
  } finally {
    clearTimeout(deadline)
    const { nodeChildProcess } = child
    if (nodeChildProcess.connected) nodeChildProcess.disconnect()
    nodeChildProcess.unref()
  }
}

async function output(report: Report, foreground = false, supervised = false) {
  if (!report.ok) process.exitCode = 1
  if (worker) await sendMessage(report)
  else if (foreground && report.ok && report.url) {
    console.log('Agent Collab 本机工作台  ' + report.url)
    if (report.browserWarning) console.log(report.browserWarning)
    console.log('共享目录  ' + report.exchange)
    if (report.bark) {
      const { dryRun, fault, seconds } = report.bark
      const mode = dryRun ? '本地提醒演练，不外发' : 'Bark 提醒'
      console.log(mode + (fault ? '记录异常，请检查工作区 private 目录' : '，阻塞提醒阈值 ' + seconds + ' 秒'))
    }
    console.log(supervised ? '已核对两端本次观察，投递前仍须复查。' :
      '仅运行本机队列。后台交接前请打开并登录 Dot 和 Muse 专用页，执行 doctor --clients。')
    console.log('在管理界面点击「停止服务」或按 Ctrl+C 停止，任务会保留。')
  } else console.log(JSON.stringify(report))
}

const cli = new Command('agent-collab')
  .version(manifest.version)
  .description('本机任务交接与签收')
  .option('--home <path>', '工作区绝对路径')
  .option('--exchange <path>', '共享区绝对路径')
  .option('--port <number>', '本机端口，0 允许自动分配')
  .option('--qa-run <taskId/runId>', '仅供 assist 选择 QA 专用工作区', (value, previous) => {
    if (previous !== undefined) throw new Error('只能选择一个 QA 专用工作区')
    return value
  })
  .exitOverride()
  .configureOutput({ writeErr: () => {} })
  .hook('preAction', (_, command) => {
    const { home, exchange, port, qaRun } = cli.opts()
    if (qaRun !== undefined && command.parent?.name() !== 'assist')
      throw new Error('--qa-run 仅用于 assist，启停请用 qa 子命令')
    if ((qaRun !== undefined || command.parent?.name() === 'qa') && (exchange !== undefined || port !== undefined))
      throw new Error('QA 专用工作区自动选择共享区和端口，请勿混用 --exchange 或 --port')
    if (home !== undefined) process.env.COLLAB_HOME = home
    if (exchange !== undefined) process.env.COLLAB_EXCHANGE = exchange
    if (port !== undefined) process.env.COLLAB_PORT = port
  })

cli.action(() => { cli.help() })

const qa = cli.command('qa').description('按原单及尝试号管理独立测试，静默运行，停服后只读复盘')
qa.action(() => { qa.help() })
qa.command('prompts <file>').description('生成三段提示，不启动或投递。用 - 从标准输入读取公共 JSON')
  .action(async (file: string) => {
    const input = file === '-' ? parseUniqueJson(await readShortInput()) : readRequest(resolve(file))
    console.log(JSON.stringify(qaPrompts(input)))
  })
for (const [verb, help] of Object.entries({
  start: 'Dot 静默启动或接续同一次测试', status: '核对本轮服务与计划，不启动',
  record: '登记原交接记录未覆盖的工程事件', end: 'Dot 封存本次记录并停止专用服务',
  recap: '只读复盘本次测试，运行中读快照，结束后离线读封存记录'
})) {
  const command = qa.command(verb + ' <taskId> <runId>' + (verb === 'record' ? ' <file>' : '')).description(help)
  if (verb === 'start') command.option('--plan-sha <sha>', '原单独立留存的访次计划摘要', (value, previous) => {
    if (previous !== undefined) throw new Error('请只提供一份计划摘要')
    return value
  })
  command.action(async () => {
    const [taskId, runId, file] = command.args
    const result = await qaCommand(baseHome(), verb, taskId, runId, {
      planSha: command.opts().planSha, file: file && resolve(file)
    }, (cfg, run) => background(undefined, false, { cfg, run }), checkWriter)
    await output(result)
  })
}

for (const [verb, help] of Object.entries({
  doctor: '仅检查环境', start: '自检并在后台启动', run: '自检并在当前终端运行',
  status: '查询本工作区的服务状态', stop: '停止本工作区的服务并保留任务'
})) {
  const command = cli.command(verb).description(help)
  if (verb !== 'stop' && verb !== 'status')
    command.option('--clients', '要求提供 Dot 和 Muse 的最新登录与后台就绪观察')
      .option('--bark <owner/repo>', '通过指定 GitHub 仓库的 bark.yml 发送提醒')
      .option('--bark-dry-run', '仅在本机演练提醒，不调用 GitHub 或 Bark')
      .option('--blocked-after <seconds>', '阻塞提醒等待秒数，默认 180')
  if (verb === 'start' || verb === 'run')
    command.option('--no-open', '启动后不自动打开管理界面，也可设置 COLLAB_OPEN=0')
  command.action(async ({ clients, bark, blockedAfter, barkDryRun = false, open }) => {
    if (barkDryRun && bark !== undefined) throw new Error('--bark 和 --bark-dry-run 只能选择一种')
    if (bark !== undefined) process.env.COLLAB_BARK_REPO = bark
    if (blockedAfter !== undefined) process.env.COLLAB_BLOCKED_AFTER = blockedAfter
    const cfg = config()
    const raw = clients ? await observeClients() : undefined
    const report = verb === 'start' ? await background(raw, barkDryRun) : await run(verb, cfg, raw, barkDryRun)
    // Only the caller opens the page, after the worker confirms readiness.
    if (open && process.env.COLLAB_OPEN !== '0' && report.ok && report.started && report.url) {
      try {
        await openBoard(report.url + '/')
      } catch {
        report.browserWarning = '服务已启动，无法自动打开管理界面，请手动打开 ' + report.url + '/'
      }
    }
    await output(report, verb === 'run', clients)
  })
}

// Optional Codex PermissionRequest hook. No output or decision is returned to
// Codex, even if the local service is stopped. Never forward the tool input.
cli.command('codex-hook').description('仅接收 Codex PermissionRequest 事件，不作授权决定')
  .action(async () => {
    try {
      if (process.stdin.isTTY) return
      let data = ''
      for await (const part of process.stdin.setEncoding('utf8')) {
        data += part
        if (data.length > 1024 * 1024) return
      }
      if (JSON.parse(data)?.hook_event_name === 'PermissionRequest') await inspect(config(), 'codex')
    } catch { /* Leave the normal approval prompt intact. */ }
  })

// Select the instance by workspace even when the OS chose a port. Explicit
// configuration mismatches must not send a command to another instance.
const tasks = cli.command('assist').description('操作本机工作区，观察 JSON 可用 - 从标准输入读取')
tasks.action(() => { tasks.help() })
tasks.command('schema [type]').description('离线输出 JSON Schema，类型为 create（默认）、pack、supply 或 expect')
  .action((type?: string) => { console.log(JSON.stringify(inputSchema(type))) })
for (const [spec, help] of Object.entries({
  list: '扫描共享区并查询任务摘要',
  watch: '订阅本机队列事件',
  inbox: '只读列出需要本人处理的任务、等待时间及恢复条件',
  'instructions <id>': '只读查看已发材料单的本步操作说明，不发送',
  'show <id>': '只读查询单条任务、处理进度及前后轮关联',
  'history <id>': '只读查询单据与操作时间线',
  find: '按外部编号查找各轮任务，不扫描共享区',
  'qa-draft <report> <projection>': '只读核对同次 QA 完整报告和投影，返回待审草稿或原单进度',
  'qa-apply <report> <projection>': '重新核验已审核草稿，仅在本机建单或补件，不投递',
  'export <id>': '向标准输出导出单据和历史草稿',
  'create <id> <file>': '从 UTF-8 JSON 文件建单，不发消息',
  'supply <id> <version> <file>': '按清单补交原单缺少的文件',
  'restore-file <id> <version> <key>': '从本机账本恢复缺失的已公开文件，不覆盖已有文件',
  'read <id> <version> <actor> <key> <sha256>': '核对接收方实际读回的文件摘要',
  'unreadable <id> <version> <actor> <key> <reason>': '记录接收方无法读取文件的原因',
  'expect <id> <version> <actor> <file>': '从 JSON 文件锁定独立预期及依据',
  'release <id> <version> <reason>': '经本人批准后开放实际材料',
  'receive <id> <version> <actor> <evidence>': '登记接收方实际收件依据',
  'claim <id> <version> <actor> <evidence>': '登记接收方认领依据',
  'begin <id> <version> <actor> <evidence>': '登记接收方开始处理的依据',
  'request-supplement <id> <version> <reason>': '在 receipt-gate 登记前退补，保留结果，不发出新任务',
  'approval <id> <version> <source>': '明确需要本人审核，来源为 codex、dot 或 muse',
  'hold <id> <version> <reason>': '暂停并保留原因',
  'resume-unstarted <id> <version> <reason>': '获准后按未执行证据恢复一次',
  'resume-pending <id> <version> <observation>': '获准后核对原件并恢复未投递单',
  'resume-receipt <id> <version> <observation>': '获准后复核点击前中断的签收原稿一次，不再填入',
  'gate <id> <version> <observation>': '取件前登记',
  'verify <id> <version> <observation>': '发送取件请求前复查',
  'sent <id> <version>': '确认取件请求已发',
  'receipt-gate <id> <version> <observation>': '登记签收请求，成功后即使未发送也不能退补',
  'receipt-verify <id> <version> <observation>': '发送签收请求前复查',
  'receipt-sent <id> <version>': '确认签收请求已发'
})) {
  const command = tasks.command(spec).description(help)
  if (['qa-draft', 'qa-apply'].includes(command.name())) {
    command.requiredOption('--root <dir>', '获准的私有材料根目录，两个文件名均相对此目录')
      .requiredOption('--external-id <id>', '独立核实的 QA 原单号')
      .requiredOption('--attempt-id <id>', '独立核实的 QA 尝试号')
      .requiredOption('--projection-sha256 <sha>', '原单留存的投影原字节 SHA-256')
      .option('--report-sha256 <sha>', '原单独立留存的完整报告 SHA-256，不能从待核文件自证')
      .requiredOption('--scope <scope>', '原约定范围，例如 observe:ended,live 或 business:mobile')
      .requiredOption('--from <role>', '提供材料的发起方 dot 或 muse')
      .requiredOption('--material-version <label>', '中性批次版本，例如 v1 或 pack-1')
      .option('--plan-sha <sha>', 'observe 已绑定计划时必填，取原计划摘要')
      .option('--max-rounds <count>', '首轮上限 1 至 20，默认 1')
      .option('--after <id>', '核对紧邻退补单的原预期，或从已签收单发起新复核')
      .option('--new-review', '仅退补另需独立推导且已核实复核资格时使用，不引用原预期')
      .option('--supply-to <id>', '同版补交当前已开放的实际缺件')
      .option('--report-key <key>', '完整报告的实际材料编号，查已有单时同时指定两件')
      .option('--projection-key <key>', '投影的实际材料编号，查已有单时同时指定两件')
    if (command.name() === 'qa-apply')
      command.requiredOption('--reviewed <hash>', '本人已审核的草稿 reviewHash，沿用原参数')
    // Commander normally keeps the last duplicate argument. Never quietly
    // replace an independently supplied task/run, scope or reviewed hash.
    for (const option of command.options) option.argParser((value, previous) => {
      if (previous !== undefined) throw new Error('QA 草稿参数不能重复')
      return value
    })
  }
  if (command.name() === 'create') command.option('--root <dir>', '含材料时必填，仅授权此目录中清单点名的文件')
  if (command.name() === 'supply') command.requiredOption('--root <dir>', '仅授权此目录中清单点名的文件')
  if (command.name() === 'find') command
    .requiredOption('--external-id <id>', '外部任务编号，区分大小写')
    .option('--project-id <id>', '仅查指定项目')
    .option('--attempt-id <id>', '仅查指定尝试号')
    .option('--trace', '按项目、原单和尝试还原各轮交接、异常和恢复')
    .option('--notes', '仅与 --trace 合用，包含已记录的原因等私有备注')
  if (['show', 'history', 'export'].includes(command.name()))
    command.option('--notes', '包含操作备注、处理依据和决定理由，分享前请核对内容')
  if (command.name() === 'export')
    command.addOption(new Option('--format <type>', '输出格式').choices(['json', 'markdown']).default('json'))
  command.action(async () => {
    const pair = cli.opts().qaRun
    const target = pair === undefined ? undefined : qaTarget(baseHome(), pair)
    const cfg = target?.cfg ?? config()
    // inspect may change cwd for a short Unix socket path.
    const args = [...command.args]
    const options = command.opts()
    if (target && ['qa-draft', 'qa-apply', 'find'].includes(command.name())) {
      if (options.externalId !== target.taskId || (options.attemptId && options.attemptId !== target.runId) ||
        (options.projectId && options.projectId !== 'yakusokux-qa'))
        throw new Error('请核对本次 QA 原单和尝试号')
      if (target.planSha && options.scope?.startsWith('observe:') && options.planSha !== target.planSha)
        throw new Error('访次计划摘要与本次 QA 启动时不符')
    }
    if (['create', 'supply', 'expect'].includes(command.name()))
      args[args.length - 1] = resolve(args.at(-1)!)
    if (options.root !== undefined) {
      if (!options.root.trim()) throw new Error('需要明确指定材料目录')
      options.root = resolve(options.root)
    }
    const state = await inspect(cfg, false, target?.key)
    if (!state.running || !matchesExplicit(cfg, state)) throw new Error('请先用 status 核对工作区、端口和共享目录')
    const data = await assist([command.name(), ...args], Number(new URL(state.url).port), {
      ...options, workspace: { home: cfg.home, exchange: state.exchange }
    })
    console.log(data && 'markdown' in data ? data.markdown : JSON.stringify(data))
  })
}

async function main() {
  if (worker) {
    const args = await getOneMessage() as { raw: string | null; dryRun: boolean; qa?: QaRun }
    if (typeof args?.dryRun !== 'boolean' || (args.raw !== null && typeof args.raw !== 'string'))
      throw new Error('启动参数不完整，未启动工作台')
    return output(await run('run', config(), args.raw ?? undefined, args.dryRun, args.qa))
  }
  await cli.parseAsync()
}

await main().catch(async (error) => {
  if (error instanceof CommanderError && error.exitCode === 0) return
  await output({ ok: false, error: error instanceof Error ? error.message : '操作未确认' })
})
