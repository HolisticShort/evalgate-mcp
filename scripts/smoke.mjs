#!/usr/bin/env node
/**
 * End-to-end smoke test: starts the built server over stdio and drives every
 * tool against evalgate's own example suite. Requires a checkout of evalgate
 * next to this repo (or EVALGATE_DIR), because the example suite ships there.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { existsSync } from 'node:fs'
import { resolve, join } from 'node:path'

const EVALGATE = resolve(process.env.EVALGATE_DIR ?? '../evalgate')
if (!existsSync(EVALGATE)) {
  console.error(`evalgate checkout not found at ${EVALGATE} — set EVALGATE_DIR`)
  process.exit(1)
}

const suiteDir = join(EVALGATE, 'examples/support-agent')
const sutModule = join(suiteDir, 'sut.mjs')

const client = new Client({ name: 'smoke', version: '0.0.0' })
await client.connect(
  new StdioClientTransport({ command: 'node', args: [resolve('dist/server.js')] }),
)

let failures = 0
const check = (name, cond, detail = '') => {
  console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`)
  if (!cond) failures++
}

const call = async (name, args) => {
  const res = await client.callTool({ name, arguments: args })
  if (res.isError) return { error: res.content[0]?.text ?? 'unknown error' }
  return JSON.parse(res.content[0].text)
}

const { tools } = await client.listTools()
const names = tools.map(t => t.name).sort()
check('tools/list', names.length === 5, names.join(', '))

const suites = await call('list_suites', { suitePath: suiteDir })
check('list_suites', suites.suites?.[0]?.cases?.length === 5, `${suites.suites?.[0]?.cases?.length} cases`)

const run = await call('run_suite', { suitePath: suiteDir, sutModule })
const s = run.suites?.[0]
check('run_suite fails as designed', run.passed === false, `mean ${s?.mean?.toFixed(3)}`)
check(
  'run_suite surfaces the contradiction',
  JSON.stringify(s?.cases).includes('$75'),
  'policy-v3 span present',
)
check(
  'run_suite warns about the uncalibrated judge',
  run.warnings?.some(w => w.includes('calibration')),
)

// Bad paths must come back as tool errors, not crashes.
const missing = await call('explain_result', { resultPath: '/nonexistent/result.json' })
check('explain_result on a missing artifact errors cleanly', Boolean(missing.error))

const badSuite = await call('list_suites', { suitePath: '/nonexistent' })
check('list_suites on a bad path errors cleanly', Boolean(badSuite.error))

await client.close()
console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) failed`)
process.exit(failures === 0 ? 0 : 1)
