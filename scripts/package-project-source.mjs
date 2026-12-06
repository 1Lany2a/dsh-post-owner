import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const resolvedRoot = fs.realpathSync(root)
const destination = process.argv[2]
if (!destination || process.argv.length !== 3) {
  throw new Error('Usage: node scripts/package-project-source.mjs <output-directory>')
}

function run(command, args, input) {
  const result = spawnSync(command, args, { cwd: root, input, maxBuffer: 16 * 1024 * 1024 })
  if (result.error || result.status !== 0) {
    throw new Error(`${command} failed: ${result.error?.message ?? result.stderr.toString('utf8').trim()}`)
  }
  return result.stdout
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const blockedFolders = new Set(['.git', '.mnemon', '.dsh', '.aws', '.codex', '.agents', 'state',
  'node_modules', '.pnpm-store', 'logs', 'projectlog', 'evidence'])
const blockedFile = /(?:^|\.)(?:env|credentials|secrets?)(?:\.|$)|^(?:\.npmrc|id_(?:rsa|ed25519|ecdsa)(?:\.pub)?|auth\.json|config\.local(?:\..*)?)$|\.(?:pem|key|pfx|p12|kdbx|sqlite\d?|db|jsonl|log|tgz|zip)$/i
const privateBytes = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,}|sk-proj-[A-Za-z0-9_-]{60,})\b/
const listed = run('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z']).toString('utf8')
const names = [...new Set(listed.split('\0').filter(Boolean))].sort()
const files = []
let excludedCount = 0
for (const name of names) {
  const components = name.split('/')
  if (components.some((part) => [ '', '.', '..' ].includes(part) || /[:\\\x00-\x1f]/.test(part))) {
    throw new Error(`Unsupported archive path: ${JSON.stringify(name)}`)
  }
  if (components.some((part) => blockedFolders.has(part.toLowerCase())) || blockedFile.test(components.at(-1))) {
    excludedCount += 1
    continue
  }
  const absolute = path.join(root, ...components)
  const stat = fs.lstatSync(absolute, { throwIfNoEntry: false })
  if (!stat) continue
  const relativeTarget = path.relative(resolvedRoot, fs.realpathSync(absolute))
  if (!stat.isFile() || relativeTarget === '..' || relativeTarget.startsWith('..' + path.sep) || path.isAbsolute(relativeTarget)) {
    throw new Error(`Archive entry is not a regular file under the project root: ${name}`)
  }
  const bytes = fs.readFileSync(absolute)
  if (privateBytes.test(bytes.toString('utf8'))) throw new Error(`Credential signature in archive candidate: ${name}`)
  files.push({ path: name, bytes: bytes.length, sha256: sha256(bytes) })
}

const output = path.resolve(destination)
const archive = path.join(output, 'dsh-domain-role-decouple-source.zip')
const manifest = path.join(output, 'project-source-manifest.json')
if (fs.existsSync(archive) || fs.existsSync(manifest)) throw new Error('Use an output directory without a source archive.')
fs.mkdirSync(output, { recursive: true })
const zipWriter = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.Encoding]::UTF8
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.IO.Compression.FileSystem
$spec = [Console]::In.ReadToEnd() | ConvertFrom-Json
$zip = [IO.Compression.ZipFile]::Open($spec.archive, 'Create', [Text.Encoding]::UTF8)
try {
  foreach ($name in $spec.files) {
    $source = Join-Path $spec.root $name
    [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $source, $name, 'Optimal') | Out-Null
  }
} finally { $zip.Dispose() }
$zip = [IO.Compression.ZipFile]::OpenRead($spec.archive)
try { $zip.Entries.FullName | ConvertTo-Json -AsArray -Compress }
finally { $zip.Dispose() }
`
const entries = new Set(JSON.parse(run('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', zipWriter],
  Buffer.from(JSON.stringify({ root, archive, files: files.map((file) => file.path) }))).toString('utf8')))
if (entries.size !== files.length || files.some((file) => !entries.has(file.path))) {
  throw new Error('Archive entry names do not match the manifest.')
}
fs.writeFileSync(manifest, JSON.stringify({
  baseCommit: run('git', ['rev-parse', 'HEAD']).toString('utf8').trim(),
  source: 'working-tree',
  archive: path.basename(archive),
  sha256: sha256(fs.readFileSync(archive)),
  excludedCount,
  files,
}, null, 2) + '\n', { flag: 'wx' })
console.log(`${files.length} files archived to ${archive}`)
