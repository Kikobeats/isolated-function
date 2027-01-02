import os from 'node:os'

import isCi from './node_modules/ava/lib/is-ci.js'

const MAX_CONCURRENCY = 4
const AVA_CI_CONCURRENCY = 2
const avaDefaultConcurrency = isCi ? AVA_CI_CONCURRENCY : Math.max(1, os.cpus().length)

export default {
  concurrency: Math.min(MAX_CONCURRENCY, avaDefaultConcurrency),
  workerThreads: false
}
