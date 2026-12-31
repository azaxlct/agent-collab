import assert from 'node:assert/strict'
import { globSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { execa } from 'execa'

const rev = 'f6259bab5e39dff42998856c9bdc7dd84ea73661'
const source = 'https://github.com/wizardfactorywithwizard-a11y/agent-knock.git'
const local = join(import.meta.dirname, '..', 'vendor', 'agent-knock')
const temp = mkdtempSync(join(tmpdir(), 'collab-source-'))
try {
  const git = execa({ cwd: temp, timeout: 60000, env: { GIT_TERMINAL_PROMPT: '0' } })
  await git('git', ['clone', '--depth', '1', '--no-checkout', '--branch', 'v1.0.0', source, '.'])
  assert.equal((await git('git', ['rev-parse', 'HEAD'])).stdout, rev)
  const files = ['LICENSE', ...globSync('src/**/*.mjs', { cwd: local })]
  assert.equal(files.length, 10, '请核对模块清单')
  for (const file of files) {
    const ref = rev + ':' + file.split(sep).join('/')
    const { stdout } = await git('git', ['show', ref], { encoding: 'buffer', stripFinalNewline: false })
    assert.ok(readFileSync(join(local, file)).equals(stdout), file + ' 与上游不同')
  }
  console.log('AgentKnock · 9 个模块和许可与固定上游提交一致')
} finally {
  rmSync(temp, { recursive: true, force: true, maxRetries: 5 })
}
