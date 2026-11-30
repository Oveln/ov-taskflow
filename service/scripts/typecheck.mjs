#!/usr/bin/env node
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { runCompiler } from './compiler.mjs'

const serviceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
process.exit(runCompiler(serviceRoot, join(serviceRoot, 'tsconfig.json')))
