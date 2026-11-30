import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const require = createRequire(import.meta.url)

function binFromManifest(manifest, tsPackageRoot) {
  const binField = manifest.bin
  const relativeBin =
    typeof binField === 'string'
      ? binField
      : binField !== null && typeof binField === 'object'
        ? (binField.tsc ?? Object.values(binField)[0])
        : undefined
  return typeof relativeBin === 'string' ? join(tsPackageRoot, relativeBin) : undefined
}

/**
 * Locate the local TypeScript compiler.
 *
 * typescript 7 is a native compiler that resolves a per-platform package next to itself. pnpm keeps
 * that platform package as a sibling inside the virtual store but exposes node_modules/typescript as
 * a junction, and the ESM resolver does not follow the junction when walking upwards, so invoking
 * bin/tsc through the junction fails. Prefer the virtual-store copy (where the sibling resolves),
 * fall back to the regular package location for npm-style installs.
 */
export function resolveCompiler(serviceRoot) {
  let manifestPath
  try {
    manifestPath = require.resolve('typescript/package.json')
  } catch {
    return { error: 'typescript is not installed; run pnpm --dir service install first' }
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const candidates = [
    join(serviceRoot, 'node_modules', '.pnpm', `typescript@${manifest.version}`, 'node_modules', 'typescript'),
    dirname(manifestPath),
  ]
  for (const candidate of candidates) {
    const compiler = binFromManifest(manifest, candidate)
    if (compiler !== undefined && existsSync(compiler)) return { compiler }
  }
  return { error: 'the installed typescript package does not expose a tsc executable' }
}

/** Run tsc with inherited stdio; returns the process exit code. */
export function runCompiler(serviceRoot, project, extraArgs = []) {
  const resolved = resolveCompiler(serviceRoot)
  if (resolved.error !== undefined) {
    console.error(`error: ${resolved.error}`)
    return 1
  }
  const compiler = resolved.compiler
  const args = ['-p', project, ...extraArgs]
  // typescript 7 ships an extensionless JS shim (bin/tsc); native executables end in .exe/.cmd/.bat.
  const isNativeBinary = /\.(?:exe|cmd|bat)$/i.test(compiler)
  const result = isNativeBinary
    ? spawnSync(compiler, args, { cwd: serviceRoot, stdio: 'inherit' })
    : spawnSync(process.execPath, [compiler, ...args], { cwd: serviceRoot, stdio: 'inherit' })
  if (result.error) {
    console.error(`error: could not start the TypeScript compiler: ${result.error.message}`)
    return 1
  }
  return result.status ?? 1
}
