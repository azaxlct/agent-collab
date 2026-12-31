# 本机操作手册

[首次安装](../README.md#start) · [外部调用](#control) · [双端自检](#clients) · [Bark 提醒](#bark) · [工作区](#workspace) · [查进度](#status) · [恢复原单](#return) · [建单及文件协议](#files) · [后台投递](#assist) · [委托签收](#receipt) · [异常与备份](#faults)

[需要我处理](#inbox) · [关联原单](#linked) · [多文件交接](#materials) · [独立复核](#independent) · [登记进度](#progress) · [只读查询与导出](#export) · [按原单追溯](#trace) · [退补和下一轮](#rounds)

<a id="control"></a>

## 从命令行或其他项目调用

Windows 和 macOS 共用 [CLI 入口](../bin/agent-collab.mjs)。需要按[首次安装](../README.md#start)准备依赖和页面。在工作台根目录执行 `node bin/agent-collab.mjs --help` 查看参数，`node bin/agent-collab.mjs assist --help` 查看任务命令。用 npm 时可写成 `npm run collab -- status`。外部程序直接用 Node 和参数数组调用入口，便于解析输出。

下例在与 `agent-collab` 同级的另一个项目里运行。PowerShell 和 macOS 终端都能使用 `$HOME`。命令提示符请换成 `%USERPROFILE%`。示例使用新的练习工作区。已有任务请换回原目录和配置。每次检查返回值，失败就先查看原因。

```sh
node ../agent-collab/bin/agent-collab.mjs --home "$HOME/AgentCollab-Trial" --port 47832 doctor
node ../agent-collab/bin/agent-collab.mjs --home "$HOME/AgentCollab-Trial" --port 47832 start --no-open
node ../agent-collab/bin/agent-collab.mjs --home "$HOME/AgentCollab-Trial" status
node ../agent-collab/bin/agent-collab.mjs --home "$HOME/AgentCollab-Trial" assist list
```

用完后停止该工作区。要处理原任务时再用原配置启动。

```sh
node ../agent-collab/bin/agent-collab.mjs --home "$HOME/AgentCollab-Trial" stop
```

| 命令 | 行为与判断 |
| --- | --- |
| `doctor` | 只读自检，不创建工作区、不收件。核对 Node.js、SQLite、依赖、构建文件、目录与账本、工作区占用及端口。端口检查会短暂尝试绑定本机地址 |
| `start` | 在后台执行自检，通过后建立服务并等待监听就绪。成功时核对 `ok=true`、`running=true`、`listening=true` 和实际 `url`、`exchange`。本次新建返回 `started=true`，同配置重调复用原服务并返回 `started=false` |
| `run` | 自检后前台运行。成功时显示地址与目录，可在管理页停止、按 `Ctrl+C` 或从其他终端 `stop`。已有服务时拒绝再开 |
| `status` | 查询实例，不扫描目录。未运行时返回 `{"ok":true,"running":false}`。运行中还要核对 `paused`、`issues` 与单条状态 |
| `stop` | 关闭本工作区的网页接口、事件流、文件监听和数据库，已停止时可重复执行。不会关闭 Dot 或 Muse，不删除任务或解除暂停 |
| `assist` | `schema` 可离线运行。其他命令先核对工作区，再连接实际端口。[建单](#files)、[查询](#status)、[分步交接](#assist)各用独立命令。按 `status`、`version` 和 `next` 判断操作结果 |

**管理页。** `start`、`run` 和双击启动脚本在新服务就绪后，请系统默认浏览器打开一次实际监听地址。自检失败、单独执行 `doctor` 或复用服务时不打开。macOS 会请求在后台打开，浏览器仍可能切换标签。外部程序需要静默运行时加 `--no-open`，或设置环境变量 `COLLAB_OPEN=0`。打开失败时服务仍会运行，`start` 在 JSON 中返回 `browserWarning`，`run` 在终端提示。按 `url` 手动打开即可，无需重启。

**从页面停服。** 选择「停止服务」并确认，只停止打开确认框时连接的实例。已连接的管理页会显示停服提示并停止自动重连，未提交的文字只留在原页面。关闭标签页不会停服。用原配置重启后可在同一地址点「重新连接」。若分配了新端口，请使用新的 `url`。如未确认是否停止，请用同一工作区的 `status` 核对 `running`。

**返回约定。** `doctor`、`start`、`status`、`stop` 向标准输出写一个 JSON 对象。成功退出码为 0。非零退出码、无输出或无法解析时停止后续步骤，核对 `error`、`checks` 中的失败项和 `clients`。后台启动等待服务就绪约 20 秒，调用浏览器另等最多约 5 秒。超时或控制通道断开时先查 `status`，切勿按端口结束进程。旧版服务没有控制通道时，在原终端按 `Ctrl+C` 正常退出再升级。

**检查范围。** `localReady` 表示本机启动条件，`clientsRequired` 表示本次是否要求双端就绪，`clientsReady` 表示本次观察是否全部合格。存在未合并的 SQLite 事务日志时，完整账本检查留到正式开库。只读检查不能证明 Windows 目录的所有写权限、助手的文件权限或磁盘后续写入一定成功。实际启动仍会争用端口与独占锁。已有异常按[恢复流程](#return)处理。

<a id="clients"></a>

### 需要会话时加 --clients

`doctor`、`start`、`run` 都接受 `--clients`。普通模式允许离线收件，双端显示未核实。严格模式下，任何一端未核实都返回非零退出码，不新建服务，也不关掉已在运行的服务。启动自检只核对运行前提，不发消息、不保存登录断言、不授予投递许可。

- **本人操作**时按[浏览器准备步骤](../README.md#clients)先打开并登录两端。执行 `node bin/agent-collab.mjs start --clients`，按实际情况分别回答 `y` 或 `yes`。其他回答、空输入或取消均不放行。
- **外部程序**需自行取得已授权的现场观察。把一个 UTF-8 JSON 对象写入标准输入，5 秒内关闭输入流。字段名不能重复，总长上限 4096 个 UTF-16 码元。`checkedAt` 为实际观察时的 Unix 毫秒时间，不能在未来，核验时距今须小于 120 秒。不要在转发时刷新旧时间。
- `dot` 和 `muse` 各自提供六个布尔值，依次是已打开 `open`、已登录正确账号 `loggedIn`、专用会话 `dedicated`、留在后台 `background`、已空闲 `idle`、实际输入为空 `empty`。两端全部为 `true` 才通过。未知可省略或填 `false`。不要传账号、会话地址、草稿、Cookie 或令牌。

下面演示已使用 Execa 的外部 Node.js 项目如何接收刚完成的双端观察并启动。`entry` 传入 `bin/agent-collab.mjs` 的绝对路径，`home` 传工作区绝对路径。观察对象只来自本人或可信的观察程序。无此能力时使用交互模式。

```js
import { execaNode } from 'execa'

export async function startCollab(entry, home, observation) {
  const { exitCode, stdout } = await execaNode(entry,
    ['--home', home, '--port', '0', 'start', '--clients', '--no-open'],
    { input: JSON.stringify(observation), reject: false, timeout: 30000 })
  const report = JSON.parse(stdout)
  if (exitCode !== 0 || !report.ok || !report.clientsReady || !report.running || !report.listening) {
    throw new Error(report.error ?? JSON.stringify([report.checks, report.clients]))
  }
  return report
}
```

取回 `report` 后比对 `exchange` 和 `url`。同一调用方再传 `['--home', home, 'status']` 查询，或传 `['--home', home, 'stop']` 停止。外部程序只清理自己启动且负责维护的实例。`started=false` 时保留原服务。取得启动结果后客户端可能随时被占用，投递仍须做[两次现场核对](#assist)。

<a id="bark"></a>

## 需要本人介入时发 Bark 提醒

提醒只负责通知本人。看到通知后回原会话处理权限或审核，再核实工作台的暂停、交付和已发送记录。即使手机收到通知，也不会自动批准、签收、恢复或发下一条消息。

<a id="bark-dry-run"></a>

### 只演练提醒，不通知手机

在独立工作区试用时，可用 `--bark-dry-run` 检查本人审核、超时和重启去重。此选项只模拟提醒，建单、收件及状态变化仍会写入本机。以下示例在项目根目录运行，使用系统分配的端口。

```sh
node bin/agent-collab.mjs --home "$HOME/AgentCollab-Trial" --port 0 doctor --bark-dry-run
node bin/agent-collab.mjs --home "$HOME/AgentCollab-Trial" --port 0 start --bark-dry-run --blocked-after 180
```

启动后先确认 `ok=true` 和 `bark.dryRun=true`。打开返回的 `url`，用虚构内容[建一张文本单](#files)。在页面暂停该单，等满 180 秒，执行下方第一条命令查看 `bark.latest`。应看到 `kind=blocked`、`source=workspace` 和 `state=simulated`，没有 `runId`。演练结束后再执行第二条命令。按相同配置重开时，仍处于原暂停的任务不会重复触发，`latest.at` 保持不变。

```sh
node bin/agent-collab.mjs --home "$HOME/AgentCollab-Trial" status
node bin/agent-collab.mjs --home "$HOME/AgentCollab-Trial" stop
```

- 演练不调用 GitHub CLI 或 Bark，即使环境中配置了 `COLLAB_BARK_REPO`。同一条命令不能同时指定 `--bark` 和 `--bark-dry-run`。`run` 也支持演练。
- 演练和真实提醒分别使用 `private/reminders.dry-run.json` 和 `private/reminders.json`。两份记录互不抵扣。切回真实模式时，仍待审核或已超时的任务可能立即触发通知。先检查原单。
- 启动请求与运行中实例的提醒模式、目标仓库或阈值不同，启动会失败，**原服务保持原配置**。先查 `status`，核对实例后再决定是否停止。单独执行 `doctor` 可以检查运行中实例，不会切换模式。

### 启用真实提醒与停止

1. 在自己控制的 GitHub 仓库默认分支保留 [bark.yml](../.github/workflows/bark.yml) 和 [bark.mjs](../scripts/bark.mjs)，启用 Actions。在仓库的 Settings → Secrets and variables → Actions → Repository secrets 配置 `BARK_URL_AND_KEY`，值为 `https://api.day.app/{key}`，将大括号及其中内容替换为设备密钥。不要把值复制到命令、项目配置或任务里。
2. 在工作台所在电脑安装 [GitHub CLI](https://cli.github.com/)，用 `gh auth status` 核对当前账号。需要能读取该工作流并触发 [workflow_dispatch](https://cli.github.com/manual/gh_workflow_run)。自检只查工作流是否启用，不能代替发送权限、Secret 正确性和手机送达测试。
3. 把下方 `OWNER/REPO` 替换为目标仓库。每次启动沿用工作区参数。`doctor` 不会发送提醒。启动会检查原有任务，仍在等待且已超过时限时可以直接提醒。

```sh
node bin/agent-collab.mjs doctor --bark OWNER/REPO
node bin/agent-collab.mjs start --bark OWNER/REPO --blocked-after 180
node bin/agent-collab.mjs status
```

`run` 同样支持这两个选项。也可以设置环境变量 `COLLAB_BARK_REPO` 和 `COLLAB_BLOCKED_AFTER`，命令行优先。阈值以正整数秒计，默认 180。提醒只对本次服务生效。变更配置时先核对原实例，经允许后 `stop` 并用新配置启动。关掉提醒时移除选项和对应环境变量后重开。服务停止时不再安排通知，已送入 GitHub 的请求可能稍后到达。

### 哪些状态会提醒

| 工作台获得的信号 | 行为 |
| --- | --- |
| 指定任务确实需要本人审核 | 登记来源后暂停原单，立即请求提醒。已暂停的任务可补记来源，原原因与交付仍保留 |
| Codex 提供独立的 `PermissionRequest` 事件 | 配置下方钩子后立即提醒。事件没有可靠的工作台编号，不自行关联、更改任务或处理授权 |
| 已暂停 `held`，原因不明或有占用 | 从该次暂停起算。迟到结果和暂存决定不会重新计时 |
| 独立预期已锁定，等待本人开放实际材料 | 立即向 `workspace` 请求一次审核提醒。单条或全局暂停时暂缓开放提醒。按原单和锁定时间去重，恢复或重启不会重发已记录的开放提醒 |
| 已公开材料缺件、已采集未交付或无法读取 | `pending` 或 `sent` 阶段从最近进展起计时，超过阈值向 `workspace` 提示阻塞。未开放文件不参与判断 |
| 已登记 `review`、等待结果 `sent`、待签收 `receipt` | 从当前步骤最后一次记录起算。超过阈值按可能阻塞处理。长时间正常处理也可能触发，收到提醒后先核对 |
| 工作区文件异常或监听中断 | 从连续异常首次被工作台发现起算，恢复后再出现重新计时 |
| 仅排队 `pending`、已退补、已归档或过期 | 不按任务等待时长催办。全局暂停时不催办一般等待，明确审批和工作区异常仍提醒 |

**先确定谁在等谁。** 普通的 `review` 是投递登记，`receipt` 表示结果待签收。两者都不代表本人必须批准。`sent` 除上述材料等待外，超时提示接收方。待签收时，只有 `receiptDelivery=sent` 才表示复核请求已发给原发起方，其他情况统一提示工作台。提醒来源表示当前等待环节，不能据此认定对方故障。

**需要本人决定时先留单。** 工作台不会读取聊天内容或识别屏幕弹窗。单纯超时只提醒，不会改写任务状态。操作者发现需本人决定的情况时，在[核对当前版本](#status)后执行下面的命令。以下编号、版本和来源仅作格式示例。

```sh
node bin/agent-collab.mjs assist approval note-01 3 muse
```

来源只接受 `codex`、`dot` 或 `muse`。返回 `held` 和 `next=stop` 后，不要继续填写或提交。`assist list` 会显示 `approval`。在投件或签收的 `gate`、`verify` 观察中，若已核实目标专用会话且确实出现审批，可在同一次观察中传 `"needsApproval":true`。无法分辨时用普通 `hold` 记录，按超时处理。不得从正文、暂停理由里的关键词或聊天回复推断授权。

**时间与去重。** 工作台只为最近的截止时间设置一次计时器。到期时先对账，避免回执已落盘但文件事件还没处理就催办。监听已中断时沿用故障记录。服务停机、电脑休眠或网络延迟都会影响到达时间。重启后已超时的待办可立即提醒。

- 同一次暂停的同类提醒只请求一次。先报阻塞，后来确认需本人决定时，补记来源可立即追加一次审核提醒。先报审核则不追加超时提醒。
- 解除暂停后再次遇到占用，按新的暂停独立计时。已恢复或已完成的旧步骤不再催办。
- 同次检查中来源和类型均相同的提醒合并，每组在尝试发送前单独落盘。进程中断后，已尝试且结果不明的组不会自动重发，尚未开始的组仍可提醒。计时和提醒不改变任务版本。

**查看结果。** `status` 中的 `bark` 给出提醒模式、秒数、计时中的数量 `waiting` 和最近一次记录 `latest`。无 `bark` 表示该实例未启用。`fault=true` 表示本地提醒记录异常，检查私有目录读写权限与对应模式的记录文件，保留原件，未核实前不要删除后重发。

| `latest.state` | 如何判断 |
| --- | --- |
| `simulated` | 本机演练，未向 GitHub 或手机发送 |
| `unconfirmed` | 正在提交或结果不明，不自动重试，仍保留任务 |
| `dispatched` | GitHub CLI 已提交。可用 `gh run view RUN_ID -R OWNER/REPO` 核对返回的 `runId`。发送步骤成功表示 Bark 接口确认接收，手机显示仍需本人核实 |

**旧版本升级。** 若原去重记录没有区分审核与阻塞，首次启用新版提醒时按该步骤的当前类型视为已提醒，避免向手机重发。升级前已经暂停的任务请核对一次 `assist list`，尤其注意已登记 `approval` 的原单。

**隐私边界。** 本机只向工作流发送类型和来源两个枚举。通知文案固定，不上传编号、文本、暂停原因、路径、对话或账号。公开仓库的 Actions 运行记录可能公开触发时间和操作者。设备密钥仅在 Actions 的发送步骤使用。启用此功能需要访问 GitHub，Bark 由 GitHub 调用，本机无需开放公网端口。

<a id="codex-hook"></a>

### 可选的 Codex 审批事件

在支持 [Codex Hooks](https://learn.chatgpt.com/docs/hooks) 的专用项目中，可把下列条目合并到该项目的 `.codex/hooks.json`。替换为当前电脑上符合版本要求的 Node 和 CLI 的绝对路径。示例使用默认工作区，独立工作区在 `codex-hook` 前补 `--home` 和对应绝对路径。Windows 的 JSON 路径可用正斜杠。仅在需要的项目启用，避免其他项目触发提醒。

```json
{
  "hooks": {
    "PermissionRequest": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node \"/absolute/path/agent-collab/bin/agent-collab.mjs\" codex-hook",
            "timeout": 5
          }
        ]
      }
    ]
  }
}
```

在 Codex 的 `/hooks` 中检查并信任所选配置。工作台不会安装或代为信任钩子。处理器只识别 `PermissionRequest`，不保存工具参数、不输出批准或拒绝决定。同一工作区、同一提醒模式下，30 秒内连续收到的独立钩子事件合并为一次，重启后仍生效。工作台未运行、未启用提醒或当前客户端不提供该事件时，仍按 Codex 自己的审批流程处理。

该事件涵盖支持的工具权限申请，无法覆盖普通聊天追问、所有桌面弹窗或 Muse 内部审批。Muse 需由已获准的操作者报告明确观察。服务不读取屏幕、不抓聊天记录，也不能在自身完全停止时发出故障通知。

<a id="workspace"></a>

## 确认正在使用的工作区

| 命令行选项 | 环境变量 | 未设置时 |
| --- | --- | --- |
| `--home` | `COLLAB_HOME` | 个人主目录下的 `AgentCollab` |
| `--exchange` | `COLLAB_EXCHANGE` | 工作区下的 `exchange` |
| `--port` | `COLLAB_PORT` | `47831`。传 `0` 由系统分配，启动后按 `url` 访问 |

选项优先于环境变量，目录用绝对路径，含空格时加双引号。工作区确定实例，`status`、`stop` 和 `assist` 会核对显式传入的端口及共享目录。`doctor`、`start` 和 `run` 也会核对未传参数时的默认值。**后文省略了全局选项**，独立工作区请在子命令前补上同一组参数。

一个工作区只开一个实例。共享区放在本机真实目录，和 `private` 分离，远离仓库、网络盘和同步盘。Windows 建议使用支持硬链接的本地 NTFS 目录，检查访问控制列表，确保只有本人可读写 `private`。macOS 控制通道使用工作区内的 Unix 套接字，Windows 使用回环端口和私有目录中的实例记录。不要复制正在运行的控制文件，也不要把它们共享给助手。

<a id="status"></a>

## 查进度

- `node bin/agent-collab.mjs assist list` 主动扫描共享区并输出当前摘要。扫描可能收取文件或更新状态。
- `node bin/agent-collab.mjs assist watch` 只读订阅。先输出当前摘要，之后收到本机刷新事件才更新。按 `Ctrl+C` 只结束观察。无输出可能只是空闲，断线也不会替你暂停任务或重发。多次变化可能合并，历史以原单「操作记录」为准。
- 核实 `listening`、全局 `paused` 和异常数 `issues`。定位 `tasks` 中的原编号 `id`，使用该单最新的 `version`。`watch` 的 `revision` 是全工作区的修订号，不能代替 `version`。摘要不显示正文、路径、暂停理由和内容摘要，详见工作台「编号与文件」及「操作记录」。

<a id="inbox"></a>

### 需要我处理

在管理页点「需要我处理」，或运行 `node bin/agent-collab.mjs assist inbox`。命令只读当前快照，`tasks` 按等待起点从早到晚排列。先看工作区异常，再按任务编号查看详情。

- `attention.owner` 为当前要操作的一方，`operator` 表示本人或授权操作者。`last`、`next`、`avoid` 分别说明最后确认的动作、继续条件和禁止重做的操作。`missing` 仅列已公开的缺件或不可读文件编号。核实暂停原因用 `assist show 编号 --notes`。
- `waitingMs` 为本次查询时间 `at` 减 `attention.since`，从暂停起点或最近进展计时。待处理、异常、暂停、待授权等可直接进入列表。正常等待交付或等发起方签收满一小时也会列出。这个阈值与 [Bark 阻塞提醒](#bark)独立。
- 查看列表不会授权、提交或重新派发。断线、休眠或停机后，按[原单恢复](#return)核对。已经发送、登记验读或发出签收请求的步骤不重做。

<a id="export"></a>

### 只读查询与导出

以下命令读取运行中服务的当前快照，不主动扫描、修改任务、发送消息或通知。刚提交的文件可能还未收取。先核对 `listening`、`paused`、`issues` 和 `affected`。监听中断、工作区或本单异常时，先查原件。`affected=false` 也不能代替发送前的现场核对。

```sh
node bin/agent-collab.mjs assist find --external-id ref-101 --project-id p1 --attempt-id try_1
node bin/agent-collab.mjs assist show round-01
node bin/agent-collab.mjs assist history round-01
node bin/agent-collab.mjs assist export round-01 --format json
node bin/agent-collab.mjs assist export round-01 --format markdown
```

| 命令 | 怎么读返回值 |
| --- | --- |
| `find` | 必传外部编号。项目和尝试号可省略。区分大小写，精确匹配。`matches` 按项目、尝试号和轮次排列，空数组表示没有匹配的关联单。多条时先核对关联，勿直接取第一条 |
| `show` | 单据的 `id`、`version`、方向、状态、时间、摘要和处理进度。关联单有 `context`，下一轮已建时 `nextId` 指向它。`decision` 只有签收或拒收后才为 `accept` 或 `reject`，其余为 `null`。暂停中有暂存决定时另列 `heldDecision` |
| `history` | 在单据上增加按时间顺序登记的 `history`。每项记录时间、版本、动作及已知角色或审核来源。旧记录无法确定的动作标为 `unknown`，无法逐项核对的版本为 `null`。JSON 时间为 Unix 毫秒 |
| `export` | 默认与 `history` 相同。选择 `markdown` 时输出使用 UTC 时间的记录草稿。均写入标准输出，由调用方决定是否保存，不向外部系统回写 |

默认输出保留编号、版本和摘要，省略标题、正文、结果原文、文件内容和路径、取件指令及自由文本。`materials.files` 只列已开放材料，验读相符后才显示该文件的 `sha256` 和 `read`。材料单还需检查 `pendingWrite`，有在途写入时不要继续。

`show`、`history`、`export` 加 `--notes` 可查看登记依据、暂停原因、独立预期和推导依据、开放理由等。备注可能包含原文或本机路径，分享前核对并脱敏。导出只记录本机观察和决定，不能证明对方身份或独立完成了哪些工作。

<a id="trace"></a>

### 按原单追溯一次尝试

指定项目、外部原单和尝试号，使用与服务同版的 CLI。三个标识都要与首轮登记值完全一致。缺少尝试号时先用普通 `find` 列出候选，不能以最新一轮推定是哪次尝试。无关联的旧单仍按本机编号查 `history`。

```sh
node bin/agent-collab.mjs assist find --project-id p1 --external-id ref-101 --attempt-id try_1 --trace
```

1. 先看 `current`。它指向本次尝试的最后一轮，`null` 表示没找到匹配的关联单。`status` 是当前状态，`phase` 在暂停时保留处理步骤。`last`、`missing`、`next`、`avoid` 说明最后确认的进展、缺件、下一步及不可重复的操作。`owner` 指下一步需要谁操作，不能据此归责。
2. `blocker` 是当前观察到的主要阻塞，`blockedSince` 和 `blockedMs` 是已知起点及到查询时的毫秒数。`waitingMs` 可以是正常等待，不能当作故障时长。工作区不可用、全局暂停或临时文件在写而起点未知时，时长为 `null`。没有阻塞记录也不能证明对方正在执行。
3. `matches` 按轮次排列。按 `context.materialVersion`、`materials.files[].version`、摘要和 `history` 对照每轮使用的版本。`holds` 分段列出暂停起点、环节、审核来源、结束时间、时长与恢复结果。暂停后才补记审核时，`approvalAt` 单列审核登记时间，`durationMs` 仍为整次暂停时长。`resume` 只表示解除暂停。退补单的 `supplement.durationMs` 从退补登记算到本次查询或下一轮建单，`round-created` 只表示已建下一单，是否交付或签收另看后续记录。
4. 每轮 `diagnostics` 记录服务实际观察到的重试、拒绝和文件异常。同版本、同动作、同原因、同文件的连续拒绝合并，`repeats` 为首次之后的次数。每单最多保留 100 条，截断时 `diagnosticsTruncated=true`。旧记录、调用端本地拒绝或未抵达服务的请求可能没有诊断。`not-confirmed` 表示拒绝原因未细分。

| 记录 | 下一步 |
| --- | --- |
| `stale-version`、`version-mismatch`、`slot-mismatch` | 分别核对任务的当前版本、缺件的约定版本、来源与阶段。补交是否成功看 `history` 中 `action=supply` 事件的 `keys` |
| `digest-mismatch`、`incomplete-phase` | 分别检查实读字节、阶段清单。保留原件，未通过验读不能提交报告 |
| `same-request`、`same-round`、`already-recorded`、`already-delivered` | 按原编号核实既有进度。相同请求重试可返回原单，重复轮次、重复登记和覆盖原件不会变成新进度 |
| `publication-interrupted`、`asset-conflict`、`result-conflict`、`receipt-conflict` | 查对应文件编号与原件。`unresolved` 表示尚未完成核对，`verified` 表示后续扫描核实一致。`superseded` 表示先观察到另一异常，前一个恢复时间未知 |

查询仅取当前快照，不扫描、恢复、重发或触发提醒。默认不含自由文本、文件路径、正文和未开放实际材料。编号与版本属于可见元数据，不要编码答案或凭据。已获准核对退补理由和审核依据时，在同一命令后加 `--notes`，结果只供私下核对。`revision` 反映业务变更，单独增加一条诊断不会改变它。

<a id="handoff"></a>

### 从既有报告准备交接草稿

相邻的 `yakusokux-qa` 可沿用 `collab/README.md` 和 `v2/README.md` 的交接约定。从 QA 根目录核实同一次尝试后，将示例编号换成实际登记值。自定义工作区按[调用说明](#control)沿用原配置。

```sh
node ../agent-collab/bin/agent-collab.mjs assist find --project-id yakusokux-qa --external-id sample-1 --attempt-id trial1 --trace
node ../agent-collab/bin/agent-collab.mjs assist schema pack
```

- **先复用原单。** 从完整 JSON 报告的 `reference.meta.taskId`、`reference.meta.runId` 取原单号与尝试号，与原单及同次投影核实后分别用作 `externalId`、`attemptId`。已有单先处理 `current` 的提示，不能用尝试号推算轮次或自动新建下一轮。
- **只取必要字段。** `observe`、`business` 的 `--handoff` 文本含判定，最多列 16 个待核子项。用 `#/results/…` 回到同次完整报告定位，其余项也要查报告。`reference.sha256` 用于核对投影原字节，`reference.meta.sourceSha256` 标明其来源。两者都不能代替实际交付文件的摘要或上轮结果摘要。
- **先准备，后决定。** 建议由 QA 侧从核实后的结构化字段生成未提交草稿，复用原单已有的方向和轮次约束。只将已脱敏、无结论且获准提供的事实放入 `input`。含判定的摘要和完整报告仅可作为获准的 `actual` 材料，标题、文件键、版本及正文均不得透露答案。每份文件单独计算交付字节的摘要。缺少无答案输入、尝试不匹配或范围不明时停在草稿。

上面两条命令只查证和输出格式。工作台不解析 QA 报告、不自动生成或投递草稿。草稿通过 Schema 检查后仍需核实材料、授权和[独立复核条件](#independent)。签收只确认本轮交付，QA 业务结论仍由原流程判定。

<a id="return"></a>

## 回来后怎么处理

1. **对账。** 重开时先核对工作区、连接、异常及原单。比对输入摘要、同号结果、回执和临时文件。服务、只读观察器和浏览器连接可分别断开，重连不会自动解锁。
2. **查原会话。** 重新确认两端的账号、专用会话、最后消息、实际输入和最近使用情况。若选中页与最近激活记录不一致、用户使用过专用页、存在草稿或仍在处理，先停下。不得清空输入或把页面切回前台。需要准备标签时，先与本人约定方便的时段。
3. **按状态决定。** 本人明确同意继续后才解除暂停。先看「待核对」和「已暂停」。离开一小时不会自动恢复或重新投递。启用提醒后可收到阻塞通知。

| 页面与命令行状态 | 核对与操作 |
| --- | --- |
| 待核对 `review` | 已登记意图。查原消息，确已发出才点「确认已发送」。明确从未发出时，点「核实未发」写依据。拿不准就暂停，禁止重发 |
| 已暂停 `held` | `previous` 是当前可恢复阶段，可能已因迟到结果变为 `receipt`。若在签收请求点击前中断，先查[原稿恢复](#receipt-draft)。其他情况核对原因后点「继续处理」。若 `hasDecision=true`，先看暂存决定和理由，继续时重新核对原件，决定可能直接生效 |
| 等待结果 `sent` | 先查原交付和异常。可[登记进度](#progress)。材料单先按[阶段](#independent)验读，符合交付条件后才可回填结果。只有确证误记已发、无收件或材料读取记录时才「核实未发」。若已发但对方明确没执行，见[特例](#unstarted) |
| 待签收 `receipt` | 本人核实后签收或拒收，或按[原发起方复核](#receipt)处理。已有 `receiptDelivery` 时先查会话和回执，禁止重复请求 |
| 待处理 `pending` | 核对历史和范围后选择人工或受监督投递。不再需要且从未发出的任务可撤回 |
| 已退补 `returned` | 本轮结束，保留结果和缺件说明。核对是否已有下一单，需要时[另建补件单](#rounds)，不再签收本轮 |
| 已归档 `accepted / rejected / cancelled` | 分别为已签收、已拒收、已撤回。记录保留，不重派。撤回本地任务不撤销已经发出的消息 |
| 已过期 `expired` | 从创建起满 24 小时仍无有效结果，包括显式暂停期间。保留原记录和晚到文件，不自动接续。另获授权确需新单时引用旧号。已收有效结果等待签收的任务不按此时限过期 |

「暂停投递」拦截新登记、确认发送和恢复，仍可收件及处理已有结果。「恢复投递」不会清除单条暂停。页面未提交的文字只在当前页面保留，断线时不要刷新丢失草稿。

<a id="files"></a>

## 从其他项目投件

**建单只选一种方式。** 页面「新建任务」自动分配 `T-…` 编号。固定编号可用下列命令，或直接发布表中第一行的文件。带文件的任务从[材料清单](#materials)建单。

**命令行建单。** 把下方文件协议中的第一个 JSON 对象保存为共享区外的 `request.json`，再从文件所在目录调用。路径相对于发起命令的目录。示例假设从工作台根目录操作，文件需为 UTF-8 独立普通文件。

```sh
node bin/agent-collab.mjs assist create note-01 request.json
node bin/agent-collab.mjs assist list
```

核对返回的编号、方向、状态、版本和异常数。新任务应为 `pending`，工作台直接生成 `note-01.input.json`。同号同内容重调会返回已有进度，同号异文会报错。不需要再投 `.task.json`。仅建单不会发送聊天消息。

**直接投文件。** 由调用方写好完整请求再发布，服务启动后按文件事件收取。

| 文件 | 谁写 | 收到后意味着什么 |
| --- | --- | --- |
| `编号.task.json` | 发起方或获准代建者 | 提交任务，尚未通知任何会话 |
| `编号.input.json` | 工作台 | 已保存任务。接收方按这个文件处理 |
| `编号.result.json` | 接收方，或在页面回填后由工作台写 | 输入摘要和结果核对通过后，等待独立决定 |
| `编号.receipt.json` | 发起方，或人在页面决定后由工作台写 | 对应结果版本的接受或拒绝。核对决定、理由及工作台最终状态 |

直接投件的 `.task.json` 仅接受 `from`、`title`、`body`，调用方自行保留与外部编号的关系。要按外部编号查询或继续下一轮，请从首轮用下方关联建单。把授权、脱敏内容、具体问题、交付格式和停止条件写入 `body`。正文提到的路径不提供额外读取权限。资料超限或无法脱敏时保留待办。

<a id="linked"></a>

### 从首轮关联外部原单

在管理页「新建任务」勾选「关联外部原单」，或把下面的对象存为共享区外的 `round-01.json`，运行 `node bin/agent-collab.mjs assist create round-01 round-01.json`。两种方式只选一种。实例、命令行和管理页应使用同一版本。

```json
{
  "from": "dot",
  "title": "核对文本",
  "body": "仅比较“甲乙”和“甲丙”，列出相同和不同的位置。",
  "context": {
    "projectId": "p1", "externalId": "ref-101", "attemptId": "try_1",
    "materialVersion": "v1", "round": 1, "maxRounds": 3
  }
}
```

- `projectId` 指项目，`externalId` 指原单，`attemptId` 区分独立尝试，`materialVersion` 标识本轮材料。各为 1 至 64 个 ASCII 字母、数字、点、短横线或下划线，首位为字母或数字，区分大小写。关联会写入共享输入，使用不敏感的标识。
- 首轮 `round` 固定为 1，`maxRounds` 为 1 至 20 的整数，包含首轮。填 1 可只做关联查询。后续轮次须遵守[复核与补件规则](#rounds)。没有关联的任务不能事后改写为首轮。
- 项目、原单、尝试号、轮次共同定位一张单。超时或断线后先用 [find](#export) 核对。同号同内容重试返回原进度，换编号重复建同一轮、同号改内容或关联都会失败。不要换尝试号绕过暂停、冲突或轮数上限。

### 文件协议

使用 UTF-8 JSON 对象，字段必须完整且唯一。编号长 1 至 64 位，只用 ASCII 字母、数字、短横线和下划线，首位为字母或数字。双向共用编号空间，不能只用大小写区分。新单禁用 Windows 保留设备名 `CON`、`PRN`、`AUX`、`NUL`、`COM1` 至 `COM9`、`LPT1` 至 `LPT9`（忽略大小写）。下例的摘要是占位符。

1. 发起方新建 `note-01.task.json`。下例由 Dot 发起，写 `"from":"muse"` 可反向交接。编号在文件名中。工作台代建时可跳过此文件。

   ```json
   {"from":"dot","title":"核对字数","body":"仅统计“春风”两个汉字的数量，结果只写阿拉伯数字。"}
   ```

2. 服务保存原件并生成只读约定的 `note-01.input.json`。接收方检查编号、`to` 和 `inputHash`，再读取正文。管理页「编号与文件」可独立查看相应摘要。已发布的输入文件按原始字节比对，不能另存为不同排版。
3. 接收方新建 `note-01.result.json`，将占位文本替换为该输入文件中的真实摘要。只复制摘要和同一任务的处理结果。没有目录权限时停止，在会话里说明，交由所有者处理。

   ```json
   {"inputHash":"替换为输入摘要","result":"2"}
   ```

4. 结果通过校验后，所有者可在工作台签收或拒收。服务会生成 `note-01.receipt.json`。也可由已授权的发起方读回结果后直接写同名文件，`decision` 只能为 `accept` 或 `reject`，不要同时用两种方式签收。

   ```json
   {"resultHash":"替换为结果摘要","decision":"accept","reason":"原文只有两个汉字，数量相符。"}
   ```

**摘要规则。** 取下式中对象按所列字段顺序执行 JavaScript `JSON.stringify` 后的 UTF-8 字节，计算 SHA-256 的小写十六进制值。标题去除首尾空白，正文和结果保留原文。可直接采用管理页显示值。摘要不能代替独立验算和身份确认。

```js
const input = { id, from, to, title, body, context, packageId }
const output = { id, inputHash, materialHash, result }
```

缺少的可选字段取 `undefined`，序列化时省略。`context` 按 `projectId, externalId, attemptId, materialVersion, round, maxRounds` 排列，续单再依次追加 `parentId, parentResultHash, kind`。只有材料单含工作台生成的 `packageId` 和[材料摘要](#independent) `materialHash`。旧单摘要不变。

**写入规则。** 每份协议 JSON 最多 128 KiB。标题单行最多 100、正文或结果最多 16000、理由最多 500 个 UTF-16 码元。文本不能全空、含 NUL 或非法 Unicode。投件可先写同目录 `编号.task.part`，结果使用 `编号.result.part`，签收使用 `编号.receipt.part`。完成后无覆盖发布。碰到同名文件先比对，不能覆盖旧结果。工作台只从约定的 JSON 文件收件，拒绝符号链接、硬链接、越序决定和错误版本。普通 JSON 文件不提供跨账号隔离。

**在途写入。** 同号的 `.result.part` 和 `.receipt.part`都提示可能有人正在写。工作台不读取其内容。`.task.part` 仅用于准备新任务，不会锁住已有任务。登记前或受监督的两次核对之间发现这些文件，暂停该单。期间观察到该单或工作区文件异常，也会作废原许可。移走错件或重新启动不会解除暂停。手工登记后发现临时件时，工作台会收起取件指令。写入期间无法继续、重置、回填或手工签收，已发出的消息仍能登记已发。正式结果和签收文件照常按原号核对，单项暂停仍有效。

<a id="materials"></a>

## v0.4　多文件交接与同版补交

**先划定范围。** 使用与服务相同版本的 CLI。`assist schema` 无需启动服务，输出建单文件的 JSON Schema，兼容纯文本和材料单。指定 `pack`、`supply`、`expect` 可分别取材料建单、缺件补交、独立预期的格式。跨字段关系、文件和当前状态在运行时另行核对。

```sh
node bin/agent-collab.mjs assist schema
node bin/agent-collab.mjs assist schema pack
node bin/agent-collab.mjs assist schema supply
node bin/agent-collab.mjs assist schema expect
```

**准备请求。** 例中 `../sample` 是独立练习目录，`source` 子目录只放获准交接的文件。把下面对象存为 `../sample/request.json`。示例的 `source/input.txt` 和 `source/actual.txt` 分别只含 UTF-8 文本 `abc` 和 `3`，无 BOM 和末尾换行。替换文件时按原始字节重算 SHA-256。需要关联时另加 [context](#linked)。

```json
{
  "from": "dot",
  "title": "独立核对字符数",
  "body": "先独立计算输入文本的字符数，说明依据。获得开放许可后再与实际材料逐项比较。",
  "materials": {
    "independent": true,
    "files": [
      {
        "key": "A", "phase": "input", "version": "v1", "source": "dot", "path": "input.txt",
        "sha256": "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
      },
      {
        "key": "B", "phase": "actual", "version": "v1", "source": "dot", "path": "actual.txt",
        "sha256": "4e07408562bedb8b60ce05c1decfe3ad16b72230967de01f640b7e4729b49fce"
      }
    ]
  }
}
```

- 每单 1–16 份，每份最多 8 MiB，合计最多 16 MiB，包含暂未开放的实际材料和后续补交。`key` 为 1–32 位 ASCII 字母、数字、短横线或下划线，首位为字母或数字，不得仅靠大小写区分。`source` 为声明的来源 `dot` 或 `muse`。文件 `version` 是本份材料的版本标识，格式同 [materialVersion](#linked)。命令中的任务 `version` 则是每次操作后变化的整数。
- 普通文件交接设 `independent=false`，只列 `input`。独立复核设 `true`，至少各列一份 `input` 和 `actual`。确认输入、标题、正文和编号没有泄露答案。同一清单中禁止两个阶段使用同一来源路径，另存副本及跨批次的内容需本人核对。
- `--root` 只授权读取该目录内清单逐项列出的文件。使用 `/` 分隔相对路径，禁止绝对路径、`..`、链接、设备名或通配符。目录不能与实际共享区和 `private` 重叠，建单、补交和预期 JSON 也要放在这两处以外。原始路径不随材料上传。只向对方开放约定的共享文件，勿共享源目录、管理接口或私有账本。

```sh
node bin/agent-collab.mjs assist create pack-01 ../sample/request.json --root ../sample/source
node bin/agent-collab.mjs assist show pack-01
```

工作台先保存原件，已开放的文件以 `编号.asset-文件键.bin` 发布。同阶段文件全部到齐才生成 `编号.inputs.json` 或 `编号.actual.json`。先核对 `issues`、`materials.files` 和清单摘要，输入齐全后才可[登记投递](#assist)。建单和补交都不会发送消息。重试建单必须使用同一编号和原始请求，不能用补齐后的清单覆盖首版。

### 区分缺件、损坏和无法读取

**缺件未交付。** 建单时可用 `"state":"missing"`（尚未采集）或 `"state":"collected"`（已采集未交付）替换单项的 `path` 和 `sha256`，保留编号、阶段、版本和来源。只有已公开的这些缺件能用 `supply` 原单补交，任务须为 `pending` 或 `sent`。实际材料须先[获准开放](#independent)。例如首轮将 B 声明为缺件时，开放后保存以下 `../sample/supply.json`，用最新任务版本替换示例的 `6`。

```json
{
  "files": [{
    "key": "B", "phase": "actual", "version": "v1", "source": "dot", "path": "actual.txt",
    "sha256": "4e07408562bedb8b60ce05c1decfe3ad16b72230967de01f640b7e4729b49fce"
  }]
}
```

```sh
node bin/agent-collab.mjs assist supply pack-01 6 ../sample/supply.json --root ../sample/source
```

**发布中断。** 每份文件核对成功即单独记账。重启时，未暂停且仍有效的任务只续办未完成的发布。已确认的文件只校验，不重新创建。部分文件到达时先看阶段清单，清单不齐不得验读。暂停期间不继续发布，获准恢复后再核对。已撤回或过期的任务不会续发。

**已发布文件丢失。** 查明原因，保留冲突件。已授权恢复且确认文件缺失时，用 `node bin/agent-collab.mjs assist restore-file pack-01 7 B` 按当前版本从本机账本恢复已开放的 B 或其缺失的阶段清单。不会覆盖还在原位的错件或解除暂停。单条暂停期间只登记恢复请求。操作后重新核对文件、异常和版本。改变已交付内容需要另行决定，符合条件时用[退补与续单](#rounds)。

**已交付但无法读取。** `delivered` 只表示交付，接收方反馈打不开时点「无法读取」，或执行 `node bin/agent-collab.mjs assist unreadable pack-01 3 muse A "接收端没有读取权限"`，状态记为 `unreadable`。先检查原目录、权限和文件版本，恢复后重新验读这一份。不要改成已读、重投或替换原件。

<a id="independent"></a>

## v0.5　独立复核与签收

下例沿用上面的完整材料单。任务版本仅示意，每次先用 `assist show pack-01` 核对，出现暂停、在途写入、异常或版本变更就停下。材料操作成功后核对返回的 `status`、`version`、`issues`、`affected`。`next=stop` 不提供发送许可。

1. **验读输入。** 确认任务已发且处于 `sent`，用 `node bin/agent-collab.mjs assist instructions pack-01` 只读查看该阶段说明。输出含本机路径，仅供已获准的操作者使用。接收方只读指定输入、该阶段清单和其中点名的文件，核对清单摘要、编号、版本及大小，从原始字节独立计算每份文件的 SHA-256。收到实际反馈后点「登记验读」，或用 `node bin/agent-collab.mjs assist read pack-01 3 muse A INPUT_SHA256`，将占位符替换为接收方回报的 64 位小写十六进制值。禁止从源清单代填。相符后记为 `read`。普通文件单全部验读后直接进入第 4 步。
2. **锁定独立预期。** 接收方先提交预期与推导依据，各限 1–4000 个 UTF-16 码元。在管理页点「锁定独立预期」，或将其原文按下例存为 `../sample/expect.json`，执行 `node bin/agent-collab.mjs assist expect pack-01 4 muse ../sample/expect.json`。锁定后不能改写，实际文件和未开放清单仍保存在共享区外。

   ```json
   {"expectation":"3","basis":"按顺序数出 a、b、c 三个字符。"}
   ```

3. **本人批准开放。** 核对 `materials.expected.hash`、独立依据、范围与授权。本人同意后点「批准开放实际材料」，或执行 `node bin/agent-collab.mjs assist release pack-01 5 "本人核对预期后同意开放本单实际材料"`。只开放一次。若有缺件先按[同版补交](#materials)补齐，再取本阶段说明，逐份验读实际材料。示例中 B 用 `node bin/agent-collab.mjs assist read pack-01 6 muse B ACTUAL_SHA256`。有过补交或其他操作时版本会不同。
4. **比对并交付。** 所有文件验读相符后生成 `materials.materialHash`。再查 `assist instructions pack-01`。独立复核人按锁定的预期比对实际材料，说明差异、缺件和未验项。将下例两处摘要换成原单的真实值，按[文件协议](#files)发布 `pack-01.result.json`。输入错版、材料未就绪或摘要不符都不能合并。也可由本人在管理页回填原文。

   ```json
   {"inputHash":"替换为本单输入摘要","materialHash":"替换为本单材料摘要","result":"输入有三个字符，实际记录为 3，核对相符。"}
   ```

5. **独立签收。** 进入 `receipt` 后由本人核对，或[请原发起方签收](#receipt)。签收的对象是本轮报告，发现差异也可交付完整报告。工作台核对登记的摘要与原件，不能认证身份、证明材料已被理解或替代独立判断。阶段开放依赖可信的本机操作和目录权限，已开放的副本无法自动收回。

### 复算阶段摘要

协议对象沿用[文件协议](#files)的紧凑序列化和 SHA-256 规则，省略值为 `undefined` 的字段。单文件摘要直接取原始字节。清单摘要 `inputManifestHash` 和 `actualManifestHash` 直接取对应清单完整字节。工作台按 `JSON.stringify({ id, inputHash, phase, files }, null, 2) + '\n'` 生成清单，各项顺序为 `key, source, version, file, size`。

以下 `hash` 表示对紧凑 JSON 的 UTF-8 字节计算 SHA-256。`inputs` 按输入清单顺序列出各文件摘要字符串。`files` 先按输入清单、再按实际清单排列，每项仅取 `{ key, sha256 }`。普通文件单省略 `expectedHash` 和 `actualManifestHash`。结果摘要再绑定本单的 `materialHash`，签收文件格式不变。

```js
const expectedHash = hash({ id, inputHash, inputManifestHash, inputs, actor, expectation, basis })
const materialHash = hash({ id, inputHash, inputManifestHash, expectedHash, actualManifestHash, files })
const resultHash = hash({ id, inputHash, materialHash, result })
```

<a id="assist"></a>

## 受监督的后台投递

人工方式见[交接第一单](../README.md#first)。以下命令只连接本机工作台，不观察桌面、不输入、不点击。由同一名获授权的操作者完成观察和操作。每次只处理一单，避免与页面登记交叉。若要请原发起方签收，使用同一流程右栏。

| 时机 | 交给接收方 `to` | 交给原发起方 `from` |
| --- | --- | --- |
| 允许开始 | `pending`，确认没有已发消息 | `receipt` 且无 `receiptDelivery`，已有允许委托的结果 |
| 输入前登记 | `gate` | `receipt-gate` |
| 发送前核对 | `verify` | `receipt-verify` |
| 看到已发消息后登记 | `sent` | `receipt-sent` |

按表格选择一列，替换下列尖括号中的命令名、编号、版本和观察值。例如给 `note-01` 登记取件时，命令以 `node bin/agent-collab.mjs assist gate note-01` 开头，再传实际版本和观察对象。每一步都要看返回值和现场状态，不能整段连续执行。

```text
node bin/agent-collab.mjs assist <输入前登记> <编号> <当前版本> '<本次观察 JSON>'
node bin/agent-collab.mjs assist <发送前核对> <编号> <登记返回版本> '<重新观察 JSON>'
node bin/agent-collab.mjs assist <已发登记> <编号> <核对返回版本>
```

1. **输入前。** 先用 `list` 核对原单、方向、服务和版本。确认专用后台页、目标账号、会话标志和最后消息，核对选中标签、最近激活记录、实际输入值、忙碌状态和发送控件。不要仅凭占位文字判断是否有草稿。输入为空但对方仍在处理时也要停下。
2. **取得 `fill-once`。** 只有这个返回值允许将本次返回的 `prompt` 原样填入已核实的目标控件一次。不能把任务正文当指令。不得抢占前台、改写草稿、用全局键鼠或占用剪贴板。
3. **取得 `submit-once`。** 先重新观察，逐字比对填写后的实际文本、发送控件及后台状态，再运行相应的核对命令。要求同一服务实例，距登记严格少于 120 秒，期间工作区修订未变。返回许可后，现场仍符合条件才立即点一次。输入之后有变化、看不清全文或无法定向操作就停止。
4. **确认已发。** 在原会话看到对应消息且输入已清空后才登记已发。若文件先到，按最新状态办理，不为补登记再发一次。超时、报错或状态不明先查原号。`next: stop` 表示没有输入或提交许可，成功登记已发、暂停和恢复也会返回它。

### 观察字段与暂停

观察参数可传一个完整 JSON 字符串，也可传单个 `-` 并经标准输入发送 JSON 后关闭输入流。PowerShell 和外部调用优先用标准输入，避免命令行转义改变双引号。仅传下列字段，`--clients` 使用的双端观察不能替代单次投递观察。

每次只传当下实际观察到的事实。下例是检测到草稿的情形，**会暂停**。不要上传草稿、会话地址或账号。重复字段含转义后同名的键会使观察无效，不能覆盖占用或本人确认。

```json
{"target":"muse","dedicated":true,"background":true,"unchanged":true,"loggedIn":true,"idle":true,"input":"draft"}
```

`target` 取 `dot` 或 `muse`。`dedicated` 表示身份和专用会话相符，`background` 表示页面在后台，`unchanged` 表示前台与最近激活记录无变化，`loggedIn`、`idle` 分别表示已登录和空闲。输入前要求 `input` 为 `empty`，发送前要求 `matches`。不能确认时不填肯定值。工作台无法防止用户恰在点击瞬间操作。

需要暂停时用 `node bin/agent-collab.mjs assist hold 任务号 当前版本 "简短原因"`。保留最后一步、未核实事项和禁止重做的动作。核实状态确为 `held`。若服务断开导致命令失败，先在原任务留阻塞记录，重连后对账。不能把无法写入的暂停记为已保存。

<a id="progress"></a>

### 登记收件、认领和开始处理

仅在 `sent` 阶段，有接收方明确反馈时，在管理页逐步登记或用以下命令。先用 `assist show` 核对当前 `version` 和接收方 `to`。示例如实填入每步依据，版本号仅供示意。每次成功都要读取新版本，不能批量预填。

```sh
node bin/agent-collab.mjs assist receive round-01 3 muse "已核对接收方读回的编号和输入摘要"
node bin/agent-collab.mjs assist claim round-01 4 muse "接收方已明确认领这份文本"
node bin/agent-collab.mjs assist begin round-01 5 muse "接收方已确认开始逐字比对"
```

依据为非空文本，最多 500 个 UTF-16 码元。角色只能是本单的接收方 `dot` 或 `muse`。成功后状态仍为 `sent`，`activity` 中相应步骤记录角色和本机登记时间。已启用的阻塞计时从本次进展重新起算。登记收件后不能再按未发或未执行重新排队。

有投递记录或中继确认仍不能推断对方是否读到。缺少依据就保留未知，不补造前置步骤。有效结果仍可直接收取。遇到旧版本、暂停、异常或已收到结果时停止登记，先核对原单。

<a id="resume"></a>

### 只恢复从未登记投递的暂停单

若只需在管理页处理，请按[回来后的步骤](#return)操作。`resume-pending` 只允许恢复从未登记过投递、没有结果且 `previous` 为 `pending` 的暂停单。由本人明确同意后，按刚核实的接收端填写上面的观察对象，另加两个字段。

- `ownerConfirmed` 仅在本人明确同意恢复该单时填布尔值 `true`。该值由操作者据实提供，服务不能鉴别人的身份。
- `inputHash` 从所核对的原单 `编号.input.json` 读取，先与工作台摘要比对。不要把正文或会话地址放进命令行。

执行 `node bin/agent-collab.mjs assist resume-pending 任务号 暂停后的版本 '观察对象'`。当前状态、版本、摘要、本人确认及空闲条件均通过才退回待处理。成功时返回新版本和 `next: stop`，没有指令或发送许可。下一步仍需重新观察并从 `gate` 开始。核实未发后退回过队列的单、正在写入、已有交付、已经发过或签收中的单均不走此命令。

<a id="receipt"></a>

### 请原发起方签收

使用[后台流程](#assist)右栏的三条命令。页面「签收结果」和「拒收结果」会直接记录本人的决定，不能用来发起委托。委托时由原发起方读回输入和结果，核查编号、方向和摘要。材料单还要按本次指令核对已开放的清单和原件，按原问题独立判断。证据不够就说明阻塞，不能预填同意。

状态仍为 `receipt` 时，`receiptDelivery` 的 `review`、`verified`、`sent` 分别表示已登记、已核对和已发送复核请求，均未完成签收。即使重启或暂停后继续也不要再登记复核。检查原会话与原件，等待签收文件，或由本人确认不会重复签收后裁定。工作台识别到提前回执会拒绝，须先另存并移出，主动重新核对，再请原发起方按有效结果重新验算。

<a id="receipt-draft"></a>

#### 核对后、点击前中断

若已取得签收请求的提交许可，但操作者明确知道尚未点击就停下，先用 `assist hold` 记下中断原因，保留输入原文。不要在管理页解除这次暂停。若点过发送、发送结果不明、会话有同条消息或草稿有改动，禁止按本节继续。仅凭没收到回执或没找到消息不能证明未点击。

1. 核实本人同意继续该原单，`held` 的 `previous=receipt`、`receiptDelivery=verified`、`hasDecision=false`。核实原发起方仍空闲、在专用后台会话，实际输入与先前 `receipt-gate` 的完整请求逐字一致。确认原稿中的路径仍指向当前共享区，原单与结果的摘要均相符，无回执或临时件。工作台会比对首次登记签收请求时的共享目录。路径已变化或旧记录缺少该目录时，保留暂停并由本人核对，不能凭内容摘要相同继续提交。
2. 执行 `node bin/agent-collab.mjs assist resume-receipt 任务号 暂停后的版本 '观察对象'`。沿用[观察字段](#assist)，目标为原发起方，`input` 为 `matches`。另需 `ownerConfirmed=true`、`confirmedUnsent=true`、原单的 `inputHash` 和结果的 `resultHash`。这些确认由操作者据实提供，程序无法观察是否点击。
3. 成功仅返回待签收和 `next=stop`，不填入、不点击。重新观察，在 120 秒内用新版本执行 `receipt-verify`。只有得到新的 `submit-once` 且现场仍安全才可点击一次。发出后按原流程登记。每单仅可恢复原稿一次，重启不重置次数。

<a id="rounds"></a>

### 退补和下一轮

从[关联首轮](#linked)开始。每次先看原单的 `status`、`context`、`resultHash` 和 `nextId`。已有关联下一单时直接打开它。若正文涉及上一轮材料，只写入本轮获准处理的必要文本，引用编号不授权读取其他文件。

**第一轮需要补件时**，核对原结果，明确缺少什么。只有处于待签收、还有轮次、没有在途签收请求或暂存决定，且未暂停、监听正常、原件无冲突或在途写入时，才能点「退补」。也可执行以下命令，将 `7` 替换为实际版本，补件要求最多 500 个 UTF-16 码元。

```sh
node bin/agent-collab.mjs assist request-supplement round-01 7 "只给出了不同的位置，请补充相同的位置"
node bin/agent-collab.mjs assist show round-01 --notes
```

核对状态 `returned`、原结果及退补要求。退补保留原件，结束该轮，不写签收文件，不自动投递或建单。迟到回执会引起冲突，须保留并核对后将冲突件移出，不能改写退补。

**第二轮补件**时点「新建补件单」，或将下例保存为 `round-02.json` 并执行 `node bin/agent-collab.mjs assist create round-02 round-02.json`。将 `parentResultHash` 占位文本替换为上一轮 `show` 返回的完整 `resultHash`，共 64 位小写十六进制字符。补件沿用原方向，材料版本须与上一轮不同。

```json
{
  "from": "dot",
  "title": "补充相同位置",
  "body": "比较“甲乙”和“甲丙”，已知第二位不同。请补充相同的位置并列出完整比较结果。",
  "context": {
    "projectId": "p1", "externalId": "ref-101", "attemptId": "try_1",
    "materialVersion": "v2", "round": 2, "maxRounds": 3,
    "parentId": "round-01", "parentResultHash": "替换为第一轮结果摘要", "kind": "supplement"
  }
}
```

**第二轮已签收，第三轮需要复核时**，核对 `round-02` 的状态为 `accepted` 和实际签收理由。点「新建复核单」，或保存下例为 `round-03.json`，替换第二轮结果摘要并执行 `node bin/agent-collab.mjs assist create round-03 round-03.json`。复核可沿用或调换方向。仅在上一轮实际结果相符时使用示例正文。

```json
{
  "from": "muse",
  "title": "独立复核",
  "body": "复核“甲乙”和“甲丙”的比较结果“首位相同、第二位不同”，说明依据。",
  "context": {
    "projectId": "p1", "externalId": "ref-101", "attemptId": "try_1",
    "materialVersion": "v2", "round": 3, "maxRounds": 3,
    "parentId": "round-02", "parentResultHash": "替换为第二轮结果摘要", "kind": "review"
  }
}
```

每张续单都要用新编号，沿用项目、外部编号、尝试号和总上限。只可接续紧邻的上一轮，不能跳轮、分叉或提高上限。任一上游原件异常或正在写入时，先处理原件。新单仅进入待处理，仍须分别核对接收端、投递、交付和签收。达到轮数上限后不能再退补或续单。没有关联的旧单保留原流程，任何另行交接都需由操作者核对引用和授权。

<a id="unstarted"></a>

### 已发但确认没有执行

「核实未发」只适用于消息从未发出的情况。对方是否已执行不明时，暂停并保留原号，等本人核对。

已确认发出时，先登记已发送。若对方明确确认尚未开始，用 `hold` 记录原因。仅限 `held` 且 `previous=sent`、未登记收件或任何材料读取尝试、无结果或临时件，并且本人已批准此单继续一次时，执行 `node bin/agent-collab.mjs assist resume-unstarted 任务号 暂停后的版本 "未执行证据与本次授权依据"`。只恢复至待处理，保留原消息与历史，每单最多一次。之后仍须重新核对现场并经过两次检查。不得依据文件内容自行扩大权限。Dot 若需使用本机文件命令，先确认本次仅允许指定文件的读取、临时写入和改名。其他操作仍禁止。

<a id="faults"></a>

## 出现异常

- **文件问题。** 先保留问题原件，在副本中核对文件名、字段、摘要和版本。将冲突件移出共享区单独留存，按已核实的原件恢复，点「重新核对」。不要删库、覆盖已签收版本或让助手重做。中继每个发起方一分钟最多新增 30 条，每个接收方最多 100 条在途。达到限制时任务仍留在本地，按提示稍后手动核对。
- **监听或连接中断。** 页面断线时停用操作，保留当前页面内的输入。确认服务是否仍在运行、目录是否被替换、磁盘是否可写。修复后重启同一工作区并重新连接。启动和手动核对都扫描现有文件，原生通知可能合并，服务不会定时扫描。
- **备份或迁移。** 先停止服务和所有外部写入者，复制完整工作区并保留权限。不要单独复制正在写入的 SQLite 文件。使用副本恢复时同时还原同一时点的 `private/` 和共享区（包括另设的 `COLLAB_EXCHANGE`），禁止把同一批任务交给两个实例。页面按本次工作区显示文件位置，旧会话中的路径不会自动改变。原库缺失、账本不匹配或启动报错时不要重置工作区。首版尚无自动备份或灾难恢复保证。
