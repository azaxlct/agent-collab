import { createHash } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { draft, reference } from './context.ts'
import { assetKeyPattern, directoryKey, maxPackageBytes, readStableFile } from './files.ts'
import { isMaterialPath, readSource } from './material-files.ts'
import { Invalid, parseUniqueJson } from './protocol.ts'

export const fileKey = z.string().regex(assetKeyPattern)
export const sha256 = z.string().regex(/^[0-9a-f]{64}$/)
export const baseFile = z.strictObject({
  key: fileKey,
  phase: z.enum(['input', 'actual']),
  version: reference,
  source: z.enum(['dot', 'muse'])
})
export const placeholder = baseFile.extend({ state: z.enum(['missing', 'collected']) })
const localFile = baseFile.extend({
  path: z.string().min(1).max(1024).refine(isMaterialPath),
  sha256
})
const distinct = (files: { key: string }[]) =>
  new Set(files.map(f => f.key.toLowerCase())).size === files.length
export const manifest = z.strictObject({
  files: z.array(localFile).min(1).max(16).refine(distinct)
})
export const packDraft = draft.extend({
  materials: z.strictObject({
    independent: z.boolean(),
    files: z.array(z.union([localFile, placeholder])).min(1).max(16).refine(distinct)
  }).refine(({ independent, files }) =>
    files.some(f => f.phase === 'input') && files.some(f => f.phase === 'actual') === independent)
})
const reviewText = z.string().min(1).max(4000).refine(value =>
  !!value.trim() && value.isWellFormed() && !value.includes('\0'))
export const expectation = z.strictObject({ expectation: reviewText, basis: reviewText })

// Emit the file format, never the transport schema containing raw bytes.
// Cross-field checks (e.g. keys unique ignoring case) still run at import.
export function inputSchema(type = 'create') {
  const schema = {
    create: z.union([draft, packDraft]), pack: packDraft, supply: manifest, expect: expectation
  }
  if (!Object.hasOwn(schema, type)) throw new Invalid('类型只能是 create、pack、supply 或 expect')
  return z.toJSONSchema(schema[type as keyof typeof schema])
}

export type FileOptions = { root?: string; workspace?: { home: string; exchange: string } }

function canonical(path: string) {
  try {
    return directoryKey(realpathSync.native(path))
  } catch {
    throw new Invalid('无法核实材料目录或请求文件，请检查路径和权限')
  }
}

function externalFile(file: string | undefined, options: FileOptions) {
  const { root, workspace } = options
  if (!workspace) throw new Invalid('请从工作台命令行核对本机工作区')
  const request = file && canonical(file)
  const source = root ? canonical(root) : undefined
  for (const dir of [workspace.exchange, join(workspace.home, 'private')]) {
    const reserved = canonical(dir)
    if (request?.startsWith(reserved)) throw new Invalid('请将请求文件移到共享区和私有目录以外')
    if (source && (reserved.startsWith(source) || source.startsWith(reserved)))
      throw new Invalid('材料目录不能与共享区或私有目录重叠')
  }
}

export function readRequest(file: string, scope?: FileOptions) {
  const check = () => { if (scope) externalFile(file, scope) }
  check()
  let raw: string
  try {
    raw = new TextDecoder('utf-8', { fatal: true }).decode(readStableFile(file, check, 'json'))
  } catch {
    throw new Invalid('请求文件须为可读取的 UTF-8 独立普通文件，最多 128 KiB')
  }
  return parseUniqueJson(raw)
}

export function readExpectation(file: string, options: FileOptions) {
  const result = expectation.safeParse(readRequest(file, options))
  if (!result.success) throw new Invalid('请提供 expectation 和 basis，各限 1 至 4000 个字符')
  return result.data
}

export function materialRoot(options: FileOptions) {
  const root = options.root
  if (!root || !isAbsolute(root))
    throw new Invalid('请用 --root 指定独立的本机材料目录')
  try {
    if (!lstatSync(root).isDirectory()) throw new Error()
  } catch {
    throw new Invalid('材料目录必须可访问，不能是链接')
  }
  externalFile(undefined, options)
  return root
}

export function bundle(id: string, file: string, options: FileOptions, version?: number) {
  const root = materialRoot(options)
  const parsed = (version === undefined ? packDraft : manifest).safeParse(readRequest(file, options))
  if (!parsed.success) throw new Invalid('请核对材料清单、阶段、相对路径、摘要和重复编号')
  const data = parsed.data
  const list = 'materials' in data ? data.materials.files : data.files
  let total = 0
  const phases = new Map<string, 'input' | 'actual'>()
  const files = list.map(entry => {
    if ('state' in entry) return entry
    const { path, ...metadata } = entry
    const bytes = readSource(root, path)
    // A case or normalization alias must not publish a sealed file as an input.
    // Resolve names only after readSource has checked every path segment.
    const location = canonical(join(root, path)).normalize('NFC').toLowerCase()
    if (phases.has(location) && phases.get(location) !== entry.phase)
      throw new Invalid('同一来源文件不能同时作为输入和未开放的实际材料')
    phases.set(location, entry.phase)
    total += bytes.length
    if (total > maxPackageBytes)
      throw new Invalid('文件每份最多 8 MiB，合计最多 16 MiB')
    if (createHash('sha256').update(bytes).digest('hex') !== metadata.sha256)
      throw new Invalid('材料摘要不符，请核对同一版本的文件')
    // Only the caller knows the source directory and relative paths.
    return { ...metadata, data: bytes.toString('base64') }
  })
  externalFile(file, options)
  if ('materials' in data)
    return { op: 'pack', id, ...data, materials: { independent: data.materials.independent, files } }
  return { op: 'supply', id, version, files }
}
