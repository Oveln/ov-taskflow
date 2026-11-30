#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const serviceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)

// The build only ever cleans this package's own dist directory, never the repository root.
rmSync(join(serviceRoot, 'dist'), { recursive: true, force: true })

let manifestPath
try {
  manifestPath = require.resolve('typescript/package.json')
} catch {
  console.error('error: typescript is not installed; run pnpm --dir service install first')
  process.exit(1)
}

const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
const tsRoot = dirname(manifestPath)

function binFromManifest(tsPackageRoot) {
  const binField = manifest.bin
  const relativeBin =
    typeof binField === 'string'
      ? binField
      : binField !== null && typeof binField === 'object'
        ? (binField.tsc ?? Object.values(binField)[0])
        : undefined
  return typeof relativeBin === 'string' ? join(tsPackageRoot, relativeBin) : undefined
}

// pnpm may unpack a dependency (typescript declares preferUnplugged) and then cannot resolve its
// own optional platform package from that copy. The virtual-store copy keeps the sibling
// @typescript/typescript-<platform> package next to it, so prefer that one when it exists.
const compilerCandidates = [
  join(serviceRoot, 'node_modules', '.pnpm', `typescript@${manifest.version}`, 'node_modules', 'typescript'),
  tsRoot,
]
const compilerRoot = compilerCandidates.find((candidate) => {
  const bin = binFromManifest(candidate)
  return bin !== undefined && existsSync(bin)
})

if (compilerRoot === undefined) {
  console.error('error: the installed typescript package does not expose a tsc executable')
  process.exit(1)
}

const compiler = binFromManifest(compilerRoot)
const project = join(serviceRoot, 'tsconfig.build.json')
// typescript 7 ships an extensionless JS shim (bin/tsc); native executables end in .exe/.cmd/.bat.
const isNativeBinary = /\.(?:exe|cmd|bat)$/i.test(compiler)
const result = isNativeBinary
  ? spawnSync(compiler, ['-p', project], { cwd: serviceRoot, stdio: 'inherit' })
  : spawnSync(process.execPath, [compiler, '-p', project], { cwd: serviceRoot, stdio: 'inherit' })

if (result.error) {
  console.error(`error: could not start the TypeScript compiler: ${result.error.message}`)
  process.exit(1)
}
process.exit(result.status ?? 1)
