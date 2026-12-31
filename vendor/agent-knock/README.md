# AgentKnock 本地模块

上游为 [AgentKnock v1.0.0](https://github.com/wizardfactorywithwizard-a11y/agent-knock/tree/f6259bab5e39dff42998856c9bdc7dd84ea73661)，固定提交 `f6259bab5e39dff42998856c9bdc7dd84ea73661`，保留 [MIT 原许可及署名](LICENSE)。

`src/` 下 9 个模块和许可直接取自该提交，未改源文件。本目录的私有 `package.json` 和本说明由本项目添加，方便 npm 从本地路径安装。只使用 Store 及其直接与间接依赖。没有启用上游 HTTP、Webhook、MCP、网络连接和后台调度。包装层见 [relay.ts](../../server/relay.ts)，用到的内部接口在 [agent-knock.d.ts](../../server/agent-knock.d.ts) 中声明。上游内部 API 可能改变，因此不要浮动跟踪主分支。

从仓库根目录使用独立的上游检出核对。本命令只比较文件，不向项目目录写入代码。

```sh
set -e
work="$(mktemp -d)"
git clone --depth 1 --branch v1.0.0 https://github.com/wizardfactorywithwizard-a11y/agent-knock.git "$work/upstream"
rev=f6259bab5e39dff42998856c9bdc7dd84ea73661
test "$(git -C "$work/upstream" rev-parse HEAD)" = "$rev"
cd vendor/agent-knock
for module in LICENSE src/*.mjs src/adapters/node-db.mjs; do
  git -C "$work/upstream" show "$rev:$module" | cmp - "$module"
done
```

更新时先在隔离区核对新提交的许可、模块引用、SQLite 结构、幂等键和回复语义。在副本上演练旧账本重启和回退，更新本地版本、来源、类型声明和锁文件，再执行 `npm run check`。第三方代码与本地适配层分开维护，避免在上游文件中引入业务规则。
