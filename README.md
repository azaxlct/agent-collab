# Agent Collab

Agent Collab 在本机管理 Dot 和 Muse 之间的文本及文件交接。双方可以互换角色，共用一个文件夹。你可以随时暂停，回来后按原编号核对每轮交付、卡住的步骤和下一步。

| 想做什么 | 入口 |
| --- | --- |
| 在 Windows 或 macOS 上安装、自检、启停 | [快速开始](#start) · [浏览器准备](#clients) |
| 让其他程序调工作台、创建任务或查进度 | [命令与返回值](docs/OPERATIONS.md#control) · [建单和文件协议](docs/OPERATIONS.md#files) |
| 沿用外部编号、核对交接或导出记录 | [关联原单](docs/OPERATIONS.md#linked) · [登记进度](docs/OPERATIONS.md#progress) · [只读查询与导出](docs/OPERATIONS.md#export) |
| 需要补充材料或反向复核 | [退补和下一轮](docs/OPERATIONS.md#rounds) |
| 交接多份文件，先独立判断再比对 | [准备清单与补件](docs/OPERATIONS.md#materials) · [独立复核](docs/OPERATIONS.md#independent) |
| 用 yakusokux-qa 的完整报告和投影拟稿，或查手中版本是否与本轮交付一致 | [QA 交接草稿](docs/OPERATIONS.md#handoff) · [已有单对照](docs/OPERATIONS.md#qa-existing) |
| 查哪些单在等我、为何中断、恢复到哪一步 | [需要我处理](docs/OPERATIONS.md#inbox) · [按原单追溯](docs/OPERATIONS.md#trace) |
| 交接一份文本 | [手动操作](#first) · [委托 Codex](#delegate) · [请发起方签收](docs/OPERATIONS.md#receipt) |
| 需要本人审核或协作长时间无进展 | [本地演练](docs/OPERATIONS.md#bark-dry-run) · [启用 Bark 提醒](docs/OPERATIONS.md#bark) · [接入 Codex 审批事件](docs/OPERATIONS.md#codex-hook) |
| 处理占用、断线和迟到结果 | [回到原单](docs/OPERATIONS.md#return) · [异常与备份](docs/OPERATIONS.md#faults) |
| 了解实现和限制 | [需求与开发计划](docs/DEVELOPMENT_PLAN.md) · [实验记录](docs/EXPERIMENTS.md) |

**工作台自动完成**本机文件收取、编号去重、版本校验、历史保存和有效回执归档。关机期间到达的文件会在下次启动时补收。暂停的任务保留原编号和原因。

**需要多轮时**，新建任务时勾选「关联外部原单」，填好项目、外部编号、尝试号、材料版本和总轮数。每轮有独立编号。收到结果后，先判断是否需要[退补](docs/OPERATIONS.md#rounds)，登记签收请求后即不能退补。补件单要写清本轮获准使用的前提、排除条件和验收依据。已签收后可另建复核单。工作台保留每轮结果，不自动续单。

**交接文件时**，先用 `node bin/agent-collab.mjs assist schema pack` 查看草稿格式，再用命令行指定材料目录并建单。接收方逐份回报实读摘要。独立复核时，实际材料留在私有账本，须先锁定预期和依据，再经本人同意开放。命令行和管理页都可以登记复核进度。

**向会话发送消息和作出签收决定需要指定操作者。** 本人或获准的 Codex 负责投递，发起方读回并独立决定是否接受，也可由本人在工作台裁定。启动服务默认只打开本机管理页，不会打开 Dot 或 Muse 会话、操控键鼠或自动同意结果。

<a id="start"></a>

## 快速开始

需要 Node.js 24.19.0 或更新的 24.x 和 npm。Windows 用 PowerShell 或命令提示符，macOS 用终端。以下命令均在项目根目录逐条运行。首次安装需要访问依赖源或已有缓存。版本见 [.nvmrc](.nvmrc)。使用 nvm 且已安装该版本时，先执行 `nvm use 24.19.0`，再核对 `node --version`。

```sh
node --version
npm ci --ignore-scripts
npm run build
npm run doctor
```

自检通过后，按用途选择一种启动方式。每次启动都会重新自检。缺少依赖或页面资源时，按输出中的提示修复再启动。

**升级到 v0.5.0** 时，先停止旧服务并[备份整个工作区](docs/OPERATIONS.md#faults)，包括私有账本和外置共享目录。更新代码后执行上面的安装、构建和自检，再按原配置启动并刷新管理页。本版一起提供 [v0.4 和 v0.5](docs/DEVELOPMENT_PLAN.md#v05) 的功能。旧单沿用原编号和摘要，不补写历史。旧版不认识新材料及复核条件，回退时要用升级前的完整备份，另存升级后产生的交付。

| 操作 | 两个平台通用的命令 |
| --- | --- |
| 只在本机收件或整理待办，后台运行 | `npm run start:background` |
| 静默启动，不打开管理页 | `npm run start:background -- --no-open` |
| 希望交接给 Dot 和 Muse，先完成[双端核对](#clients) | `npm run start:background -- --clients` |
| 查运行地址、共享目录、暂停状态与异常数 | `npm run status` |
| 前台运行，保留终端，按 `Ctrl+C` 关闭 | `npm start` |
| 停止工作台，保留原件和队列 | `npm stop` |

**打开管理页。** 新服务就绪后，系统默认浏览器会自动打开 [Agent Collab 管理界面](http://127.0.0.1:47831/)。自定义端口以实际输出的 `url` 为准。复用已运行的服务时不会重复打开。若需要手动打开，执行 `npm run status` 查看地址。

**停止服务。** 点击侧栏底部的「停止服务」（窄屏在右上角），再点「确认停止」。看到「本机服务已停止」后可以关闭页面。已保存的任务和暂停记录会保留，重启后补收文件。只关闭标签页会让服务继续运行。希望保留收件和提醒时，请用「暂停投递」。

默认工作区位于个人主目录下的 `AgentCollab`。**只给助手共享 `exchange`，不要共享 `private`。** 独立工作区每次都要沿用[原目录和端口](docs/OPERATIONS.md#workspace)。

也可以双击启动或停止默认工作区。Windows 用 [start.cmd](start.cmd) 和 [stop.cmd](stop.cmd)，macOS 用 [启动工作台.command](启动工作台.command) 和 [停止工作台.command](停止工作台.command)。快捷方式启动前台本机队列，窗口需保留。要检查双端，请用带 `--clients` 的命令。更新依赖后重装，更新页面后重新构建。

### 需要我介入时提醒我

**只验证提醒时机**，用 `--bark-dry-run` 启动[本地演练](docs/OPERATIONS.md#bark-dry-run)。不需要设备密钥，不触发 GitHub Actions。任务和文件仍会正常处理，试用请选独立工作区。

在自己的 GitHub 仓库配置 `BARK_URL_AND_KEY`，安装并登录 GitHub CLI 后，用下面的命令**代替普通后台启动**。把 `OWNER/REPO` 换成承载 [Bark 工作流](.github/workflows/bark.yml) 的仓库。需要同时核对网页时再加 `--clients`。

```sh
npm run start:background -- --bark OWNER/REPO --blocked-after 180
```

启用后，登记本人审核、收到已配置的 Codex 审批事件或独立预期待批准开放时会请求通知。工作台不会监看聊天内容。无法区分卡顿和等待时，按可配置的无进展时长提醒，默认 180 秒。已暂停的任务继续保留，不自动同意、续投或重发。普通待办不催办。默认关闭外部通知，启用条件、计时起点和检测范围见[操作手册](docs/OPERATIONS.md#bark)。

<a id="clients"></a>

## 需要提前打开浏览器吗

只收取本机文件、查看记录或手动签收时不需要。要按已验证的网页方式协作，请先在方便的时间完成准备。

1. 在同一台电脑的浏览器中打开个人 Dot 和 Muse 的专用会话，分别登录并核对账号、会话和最后一条消息。只看域名不能确认已登录。
2. 两端分别核实可读取指定输入、在同一 `exchange` 新建文件并改名。网页可发消息也可能无权读本机文件。
3. 两页都留在后台，确认空闲、实际输入框为空，前台与最近激活记录一致。占用或不清楚时先留单，不清草稿。
4. 只检查用 `npm run doctor -- --clients`。直接后台启动用 `npm run start:background -- --clients`。按提示分别确认，任一端未确认就不启动新服务。

检查依据来自本人回答或[外部程序提供的近期观察](docs/OPERATIONS.md#clients)。程序不读取浏览器的登录凭据。结果只代表当次观察，投递前须重新核对。已有双端实测来自 macOS 上的 Chrome，Windows 上还需分别验证两端的文件访问与后台操作能力。

<a id="first"></a>

## 交接第一单

下面用 Dot 发起、Muse 处理举例。首次可以只完成建单并核对输入文件，确认会话和目录权限后再投递。

1. 点「新建任务」，选 **Dot → Muse**，标题填“核对字数”，内容填“只统计‘春风’两个汉字的数量，写出数量和依据。无需查其他资料。”点「创建任务」。
2. 打开「编号与文件」，记下自动生成的 `T-…` 编号，核对同号 `.input.json`。此时状态为「待处理」，Muse 尚未收到聊天消息。
3. **人工交接**时，先确认 Muse 专用会话空闲，点「登记投递」，把显示的取件指令原样交给 Muse 一次。看到消息确已发出后点「确认已发送」。若让 Codex 协助，从第 2 步结束处交给它，避免重复登记。
4. Muse 写回同号 `.result.json`，工作台校验后显示「待签收」。若结果比发送登记先到，直接核对结果。只有聊天回复时，可以用「回填结果」保留原文。
5. 选择一种签收方式。本人在工作台核实结果和依据，点「签收结果」或「拒收结果」。也可委托 Codex [请原发起方 Dot 独立复核](docs/OPERATIONS.md#receipt)，由 Dot 写回执。以「已归档」中该单的实际决定和理由为准。

反向交接时选择 **Muse → Dot**，由 Dot 处理、Muse 复核。完成一单后不会自动发起下一单。

<a id="delegate"></a>

## 委托 Codex 在后台处理

在能操作本机专用页的 Codex 会话中发送下列文字，替换方括号内容。只交给一个操作者。专用页未准备好时先保留任务，准备页面可能切换前台。

> 按 agent-collab/docs/OPERATIONS.md 的后台投递流程，在 [工作台地址] 核对 [共享目录] 的 [任务编号]。允许你仅对这一单操作我的 Dot 和 Muse 专用后台会话，向接收方提交一次取件请求，收到结果后请原发起方独立验算并签收或拒收。只允许读写该单约定的文件。不切前台，不使用系统键鼠或剪贴板。看到必须由我处理的审批时，按手册用 `assist approval` 记录来源。遇到草稿、占用、权限不足或状态不明时停止，保留原单和原因等我回来。报告原编号、实际决定和未验项。

回来后可以先说“只核对 [任务编号] 的原件、进度和暂停原因，不发送”。确认要继续后，再说“允许继续 [任务编号] 原单，重新核对两端，沿用上次范围。已发送的步骤不重做，再遇异常就停下”。[不同暂停状态的处理](docs/OPERATIONS.md#return)各不相同。

## 使用边界与开发

工作台适合可信的单人环境。只监听本机 `127.0.0.1`，不需要公网入口、定时轮询或常驻插件。Dot 和 Muse 在线服务仍需网络。本机文件为明文，能访问本机接口或共享目录的其他程序可能读写任务。角色和摘要不能认证身份。请勿写入账号凭据、私人对话或未经授权的资料。

运行 `npm run check` 执行类型检查、隔离测试和构建，不连接真实助手。命令行和脚本的依赖见[工具选型](docs/DEVELOPMENT_PLAN.md#tools)，本地中继见 [AgentKnock](vendor/agent-knock/README.md)。项目自身许可证待维护者选定，第三方代码保留原许可。仓库仅收录可公开材料，不提交工作区、聊天记录和实验原件。
