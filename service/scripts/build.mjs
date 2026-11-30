#!/usr/bin/env node
import { rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { runCompiler } from './compiler.mjs'

const serviceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

// The build only ever cleans this package's own dist directory, never the repository root.
rmSync(join(serviceRoot, 'dist'), { recursive: true, force: true })

process.exit(runCompiler(serviceRoot, join(serviceRoot, 'tsconfig.build.json')))
