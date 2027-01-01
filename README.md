# Agent Collab

Agent Collab 在本机保存 Dot 和 Muse 之间的任务、材料和回执。用 yakusokux-qa 测试前端时，**直接请 QA 负责人给出三段启动提示**。默认提示已包含 Agent Collab 的启动和结束步骤，无需另行提醒，也无需打开管理页。

1. **开始。** 将三段提示分别发给 Dot、Muse 和 Puse。Dot 在获准的本机静默启动本次服务，Muse 接续同一任务。Muse 与 Puse 通过原生互联交接。
2. **结束。** 对 Dot 说「结束测试」。Dot 通知 Muse 停手并转告 Puse，停止本次服务并报告封存结果、未收回的回执和未确认的清理项。
3. **复盘。** 可以直接请 AI「按原单复盘这次测试的工程问题，说明哪些等待和返工可以避免，下次怎样验证改进」。服务停止后仍可查记录，无需重启。

Dot 须有本机命令权限，Agent Collab 不监听聊天。若 Dot 无法执行或确认停服，应保留原编号并报告未确认。每次测试的授权、业务验收和资源释放由 QA 另行核实。

## 给 QA 负责人

在与本仓同级的 `yakusokux-qa` 仓根运行，参数取自原单。示例只生成提示，用户无需执行命令。已绑定计划时沿用原计划摘要。交给用户前按角色核对可见内容，独立复核方不能提前看到答案。

```sh
npm --silent --prefix v2 run prompts -- --task-id QA-17 --run-id try-02 --scope 前台移动端详情
```

| 需要核对什么 | 操作手册 |
| --- | --- |
| 三段提示、专用服务、停服与复盘 | [QA 调用约定](docs/OPERATIONS.md#qa-run) |
| 已有交付和退补 | [按原单追溯](docs/OPERATIONS.md#trace) · [核对 QA 报告与投影](docs/OPERATIONS.md#handoff) · [退补和续单](docs/OPERATIONS.md#rounds) |
| 文件、独立复核和签收 | [补交缺件](docs/OPERATIONS.md#materials) · [分阶段开放](docs/OPERATIONS.md#independent) · [委托签收](docs/OPERATIONS.md#receipt) |
| 阻塞、审核和恢复 | [Bark 提醒](docs/OPERATIONS.md#bark) · [恢复原单](docs/OPERATIONS.md#return) · [异常与备份](docs/OPERATIONS.md#faults) |

<a id="start"></a>

## 首次安装

Windows 和 macOS 均使用 [Node.js 24.19.0](.nvmrc) 或更新的 24.x 和 npm。在 `agent-collab` 仓根执行以下命令。升级前先停止旧服务并[备份整个工作区](docs/OPERATIONS.md#faults)。回退时恢复同一时点的完整备份，另存升级后的交付。

```sh
node --version
npm ci --ignore-scripts
```

三段提示流程安装至此即可。Dot 启动时会自检，无需构建管理页。仅共享本次获准的 `exchange` 目录，保留 `private` 在本机。文件以明文保存，能访问本机接口或目录的程序可能读写任务。请勿存入凭据和私人聊天记录。角色名和文件摘要不能证明身份。

<details>
<summary>可选的普通工作台与人工交接</summary>

普通工作台与 QA 专用服务各自独立。先运行 `npm run build` 和 `npm run doctor`，再按需选择[普通启停命令](docs/OPERATIONS.md#control)。新服务默认打开管理页。只关标签页不会停服，页面的「停止服务」也不能替代 Dot 结束 QA 测试。

普通工作台也可用 Windows 的 [start.cmd](start.cmd)、[stop.cmd](stop.cmd) 或 macOS 的 [启动工作台.command](启动工作台.command)、[停止工作台.command](停止工作台.command)。启动窗口需保留。

<a id="clients"></a>

### 网页投递前的双端检查

仅收取文件或只读查单无需打开网页。获准通过网页投递时，先在方便的时间准备已登录的 Dot、Muse 专用会话，核对身份、最后一条消息及同一共享目录的读取、新建和改名权限。登录成功不能证明文件权限。

填写和提交前分别核对两端在后台、空闲且实际草稿为空，选中页和最近激活记录一致。占用或不明时留单，不清草稿，不切前台。[双端自检](docs/OPERATIONS.md#clients)依据本人或外部程序提供的近期观察，投递时仍需复核。

<a id="first"></a>

### 交接第一单

在普通管理页新建文本任务，核对方向、编号及同号输入文件。登记投递后将取件指令原样交给接收方一次，看到消息发出才确认已发送。收到同号结果后核对依据，再签收、拒收或[请发起方复核](docs/OPERATIONS.md#receipt)。结果早于发送确认到达时直接查结果，不补发。

<a id="delegate"></a>

### 委托 Codex 在后台处理

只委托一名操作者，指定工作区、任务号、允许读写的文件和是否可请求签收。按[后台投递流程](docs/OPERATIONS.md#assist)核实原件与会话，不抢焦点、键鼠或剪贴板。发生占用、审核或异常时保留原单和最后确认动作，获准继续后先[核对原状态](docs/OPERATIONS.md#return)。

</details>

## 开发与验证

`npm run check` 运行类型检查、隔离测试和构建。参阅[需求与验收](docs/DEVELOPMENT_PLAN.md)、[实机验证边界](docs/EXPERIMENTS.md)和 [AgentKnock 来源与许可](vendor/agent-knock/README.md)。项目自身许可证待维护者选定，不提交私人工作区和实验原件。
