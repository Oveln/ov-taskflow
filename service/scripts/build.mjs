#!/usr/bin/env node
import { cpSync, mkdirSync, rmSync } from 'node:fs'
import { build } from 'esbuild'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { runCompiler } from './compiler.mjs'

const serviceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

// The build only ever cleans this package's own dist directory, never the repository root.
rmSync(join(serviceRoot, 'dist'), { recursive: true, force: true })

const result = runCompiler(serviceRoot, join(serviceRoot, 'tsconfig.build.json'))
if (result !== 0) process.exit(result)
const web = join(serviceRoot, 'dist', 'web')
mkdirSync(web, { recursive: true })
await build({ entryPoints: [join(serviceRoot, 'web', 'src', 'main.ts')], outfile: join(web, 'main.js'), bundle: true, platform: 'browser', format: 'esm', target: 'es2024' })
for (const file of ['index.html', 'styles.css']) cpSync(join(serviceRoot, 'web', file), join(web, file))
const reference = spawnSync(process.execPath, [join(serviceRoot, 'scripts', 'generate-reference.mjs')], { cwd: serviceRoot, stdio: 'inherit' })
if (reference.error) throw reference.error
if (reference.status !== 0) process.exit(reference.status ?? 1)
