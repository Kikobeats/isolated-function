'use strict'

const { readdirSync, writeFileSync, rmSync } = require('fs')
const { setTimeout } = require('timers/promises')
const path = require('path')
const test = require('ava')

const { RUNNING_DIR, STARTED_DIR, PEAKS_DIR, EXPECTED_PEAK } = process.env

const DEADLINE_MS = 30_000
const LINGER_MS = 1000
const POLL_MS = 20

test('holds its worker until the expected number of workers has started', async t => {
  const own = String(process.pid)
  const deadline = Date.now() + DEADLINE_MS
  writeFileSync(path.join(STARTED_DIR, own), '')
  writeFileSync(path.join(RUNNING_DIR, own), '')
  while (readdirSync(STARTED_DIR).length < Number(EXPECTED_PEAK) && Date.now() < deadline) {
    await setTimeout(POLL_MS)
  }
  await setTimeout(LINGER_MS)
  writeFileSync(path.join(PEAKS_DIR, own), String(readdirSync(RUNNING_DIR).length))
  rmSync(path.join(RUNNING_DIR, own))
  t.pass()
})
