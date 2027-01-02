'use strict'

const { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } = require('fs')
const { spawn } = require('child_process')
const { once } = require('events')
const { tmpdir } = require('os')
const path = require('path')
const test = require('ava')

const ROOT = path.join(__dirname, '..')
const FIXTURES = 'test/fixtures/ava-concurrency'
const MAX_CONCURRENCY = 4
const CASE_TIMEOUT_MS = 120_000
const WORKER_FILES = readdirSync(path.join(ROOT, FIXTURES))
  .filter(name => name.startsWith('worker-'))
  .map(name => `${FIXTURES}/${name}`)

const killProcessGroup = pid => {
  try {
    process.kill(-pid, 'SIGKILL')
  } catch (error) {
    if (error.code !== 'ESRCH') throw error
  }
}

const peakWorkers = async (t, { cpus, ci, expected, flags = [] }) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'ava-concurrency-'))
  t.teardown(() => rmSync(directory, { recursive: true, force: true }))
  const folders = ['running', 'started', 'peaks'].map(name => path.join(directory, name))
  folders.forEach(folder => mkdirSync(folder))
  const [RUNNING_DIR, STARTED_DIR, PEAKS_DIR] = folders

  const child = spawn(
    process.execPath,
    [
      '--require',
      path.join(ROOT, FIXTURES, 'stub-cpus.js'),
      path.join(ROOT, 'node_modules/ava/entrypoints/cli.mjs'),
      ...WORKER_FILES,
      '--timeout=1m',
      ...flags
    ],
    {
      cwd: ROOT,
      detached: true,
      env: {
        ...process.env,
        AVA_FORCE_CI: ci ? 'ci' : 'not-ci',
        STUB_CPUS: String(cpus),
        EXPECTED_PEAK: String(expected),
        RUNNING_DIR,
        STARTED_DIR,
        PEAKS_DIR
      }
    }
  )
  t.teardown(() => killProcessGroup(child.pid))
  let output = ''
  child.stdout.on('data', chunk => (output += chunk))
  child.stderr.on('data', chunk => (output += chunk))
  const [status] = await once(child, 'close')
  t.is(status, 0, output)
  t.is(readdirSync(PEAKS_DIR).length, WORKER_FILES.length, output)

  return Math.max(
    ...readdirSync(PEAKS_DIR).map(name => Number(readFileSync(path.join(PEAKS_DIR, name), 'utf8')))
  )
}

const CASES = [
  { title: 'a 32-thread machine runs 4 workers', cpus: 32, ci: false, expected: 4 },
  { title: 'a 2-thread machine still runs 2 workers', cpus: 2, ci: false, expected: 2 },
  { title: 'CI keeps the 2 workers of ava', cpus: 32, ci: true, expected: 2 },
  { title: '--serial still runs 1 worker', cpus: 32, ci: false, expected: 1, flags: ['--serial'] }
]

for (const { title, ...options } of CASES) {
  test.serial(title, async t => {
    t.timeout(CASE_TIMEOUT_MS)
    t.is(await peakWorkers(t, options), options.expected)
  })
}

test('no package script asks for more workers than the cap', t => {
  const scripts = Object.values(require('../package.json').scripts).filter(script =>
    /\bava\b/.test(script)
  )
  const asked = scripts.flatMap(script =>
    [...script.matchAll(/(?:\s-c|--concurrency)[\s=]*(\d+)/g)].map(([, value]) => Number(value))
  )
  t.true(scripts.length > 0)
  t.deepEqual(
    asked.filter(value => value > MAX_CONCURRENCY),
    []
  )
})
