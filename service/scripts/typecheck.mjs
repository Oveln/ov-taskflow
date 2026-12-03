#!/usr/bin/env node
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { runCompiler } from './compiler.mjs'

const serviceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const server = runCompiler(serviceRoot, join(serviceRoot, 'tsconfig.json'))
process.exit(server === 0 ? runCompiler(serviceRoot, join(serviceRoot, 'web', 'tsconfig.json')) : server)
