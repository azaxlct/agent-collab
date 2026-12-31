#!/bin/zsh
# 仅使用已有的运行环境和构建产物。不要在启动时联网安装或打开浏览器。
set -eu
cd "${0:A:h}"
version="$(cat .nvmrc)"
runtime="${NVM_DIR:-$HOME/.nvm}/versions/node/v$version/bin"
if [[ -x "$runtime/node" ]]; then
  export PATH="$runtime:$PATH"
fi
if ! command -v node >/dev/null || [[ ! -d node_modules || ! -f dist/index.html ]]; then
  print -r -- "请先按 README.md 安装 Node.js $version，并在项目目录执行 npm ci --ignore-scripts 和 npm run build。"
  exit 1
fi
exec node server/main.ts
