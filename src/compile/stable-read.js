'use strict'

const { existsSync, statSync } = require('fs')
const { setTimeout } = require('timers/promises')
const path = require('path')

const STATE_REMOVED_WHILE_LINKING = path.join('node_modules', '.upm.json')
const LINKING_LOCK = path.join('node_modules', '.upm.linking')

const LINKING = 'linking'
const UNLINKED = 'unlinked'

const MAX_ATTEMPTS = 400
const RETRY_DELAY_MS = 25

const treeState = dir => {
  const stats = statSync(path.join(dir, STATE_REMOVED_WHILE_LINKING), { throwIfNoEntry: false })
  if (stats) return `${stats.ino}:${stats.mtimeMs}`
  return existsSync(path.join(dir, LINKING_LOCK)) ? LINKING : UNLINKED
}

module.exports = async (dir, read) => {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const before = treeState(dir)
    if (before !== LINKING) {
      const [{ status, value, reason }] = await Promise.allSettled([read()])
      if (before === treeState(dir)) {
        if (status === 'rejected') throw reason
        return value
      }
    }
    await setTimeout(RETRY_DELAY_MS)
  }
  throw new Error('The install directory kept changing while it was read')
}
