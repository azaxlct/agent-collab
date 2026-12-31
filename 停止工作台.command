#!/bin/zsh
set -eu
root=${0:A:h}
runtime="${NVM_DIR:-$HOME/.nvm}/versions/node/v$(<"$root/.nvmrc")/bin"
export PATH="$runtime:/opt/homebrew/bin:/usr/local/bin:$PATH"
exec node "$root/bin/agent-collab.mjs" stop "$@"
