/* eslint-disable */

const { mkdtemp, realpath, rm } = require('node:fs/promises')
const { existsSync } = require('node:fs')
const { tmpdir } = require('node:os')
const path = require('node:path')
const test = require('ava')

const isolatedFunction = require('..')()

const [nodeMajor] = process.version.slice(1).split('.').map(Number)
const canDisableWasmTrapHandler = process.allowedNodeEnvironmentFlags.has(
  '--disable-wasm-trap-handler'
)

test('throw an error if snippet is not a function or string', t => {
  t.throws(
    () => {
      isolatedFunction(NaN)
    },
    { message: 'Expected a function' }
  )
})

test('throw code errors by default', async t => {
  const fn = isolatedFunction(() => {
    throw new TypeError('oops')
  })

  await t.throwsAsync(fn(), { message: 'oops' })
})

test('pass `throwError: false`', async t => {
  {
    const fn = isolatedFunction(
      () => {
        throw new TypeError('oops')
      },
      { throwError: false }
    )

    const result = await fn()

    t.is(result.isFulfilled, false)
    t.is(result.value.message, 'oops')
    t.is(result.value.name, 'TypeError')
    t.true(result.value instanceof TypeError)
    t.is(typeof result.profiling, 'object')
  }
  {
    const fn = isolatedFunction(
      () => {
        throw 'oops'
      },
      { throwError: false }
    )

    const result = await fn()

    t.is(result.isFulfilled, false)
    t.is(result.value.message, 'Non-error value: oops')
    t.is(result.value.name, 'NonError')
    t.is(typeof result.profiling, 'object')
  }
})

test('handle timeout', async t => {
  const fn = isolatedFunction(
    () => {
      let i = 0
      while (true) {
        i += 1
      }
    },
    { timeout: 100 }
  )

  const error = await t.throwsAsync(fn())

  t.is(error.message, 'Execution timed out')
  t.is(typeof error.profiling.phases.total, 'number')
})

test('handle CPU time limit', async t => {
  const fn = isolatedFunction(
    () => {
      while (true) {
        Math.random()
      }
    },
    { timeout: 5000 }
  )

  const error = await t.throwsAsync(fn())

  t.true(['Execution timed out', 'CPU time limit exceeded'].includes(error.message))
  t.is(typeof error.profiling.phases.total, 'number')
})

test('handle OOM', async t => {
  const fn = isolatedFunction(
    () => {
      const storage = []
      const twoMegabytes = 1024 * 1024 * 2
      while (true) {
        const array = new Uint8Array(twoMegabytes)
        for (let ii = 0; ii < twoMegabytes; ii += 4096) {
          array[ii] = 1 // we have to put something in the array to flush to real memory
        }
        storage.push(array)
      }
    },
    { memory: 1 }
  )

  const error = await t.throwsAsync(fn())

  t.is(error.message, 'Out of memory')
  t.is(typeof error.profiling.phases.total, 'number')
})

/* `memory: 1` is the only limit small enough that V8 traps instead of aborting.
   Every production-sized limit exhausts the heap through the normal OOM path,
   which exits with SIGABRT. Growing the heap (not off-heap buffers) is what the
   limit actually bounds, so this is the shape of a real customer OOM. */
test('handle OOM at a production-sized limit', async t => {
  const fn = isolatedFunction(
    () => {
      const storage = []
      while (true) storage.push('x'.repeat(1024))
    },
    { memory: 16 }
  )

  const error = await t.throwsAsync(fn())

  t.is(error.name, 'MemoryError')
  t.is(error.message, 'Out of memory')
  t.is(typeof error.profiling.phases.total, 'number')
})

test('a small wasm memory allocates under the memory limit', async t => {
  const fn = isolatedFunction(() => new WebAssembly.Memory({ initial: 1 }).buffer.byteLength, {
    memory: 64
  })

  const result = await fn()

  t.is(result.value, 65536)
})

test('the wasm trap handler is disabled only under the linux memory ceiling', async t => {
  const fn = isolatedFunction(
    () => process.env.NODE_OPTIONS.includes('--disable-wasm-trap-handler'),
    { memory: 64 }
  )

  const { value } = await fn()

  t.is(value, process.platform === 'linux' && canDisableWasmTrapHandler)
})

/* A 1-page Wasm.Memory still allocates when the ceiling is missing, so that
   test does not lock the limit. Read the rlimits the child actually received. */
;(process.platform === 'linux' ? test : test.skip)(
  'linux memory ceiling and soft cpu limit are the limits the child runs under',
  async t => {
    const memory = 64
    const fn = isolatedFunction(() => require('fs').readFileSync('/proc/self/limits', 'utf8'), {
      memory,
      timeout: 30000,
      allow: { permissions: ['fs-read=/proc'] }
    })

    const { value } = await fn()
    const limit = (text, name) => {
      const line = text.split('\n').find(entry => entry.trim().startsWith(name))
      const [, soft, hard] = line.trim().split(/\s{2,}/)
      return { soft, hard }
    }

    t.deepEqual(limit(value, 'Max address space'), {
      soft: String((4096 + 1024 + memory) * 1024 * 1024),
      hard: String((4096 + 1024 + memory) * 1024 * 1024)
    })
    // `ulimit -S` leaves the hard limit at whatever the parent inherited.
    const parentHard = limit(
      require('fs').readFileSync('/proc/self/limits', 'utf8'),
      'Max cpu time'
    ).hard
    t.deepEqual(limit(value, 'Max cpu time'), { soft: '30', hard: parentHard })
  }
)

/* A parent hard limit below the ceiling cannot be raised. Node must still start. */
;(process.platform === 'linux' ? test : test.skip)(
  'a tighter inherited address-space limit still runs the isolate',
  async t => {
    const { spawnSync } = require('node:child_process')
    const path = require('node:path')
    const kb = (4096 + 1024 + 64) * 1024
    const tighter = kb - 128 * 1024
    const root = path.join(__dirname, '..')
    const code = `
      const isolatedFunction = require(${JSON.stringify(path.join(root, 'src/index.js'))})()
      isolatedFunction(() => {
        const text = require('fs').readFileSync('/proc/self/limits', 'utf8')
        const line = text.split('\\n').find(entry => entry.trim().startsWith('Max address space'))
        return Number(line.trim().split(/\\s{2,}/)[1])
      }, { memory: 64, allow: { permissions: ['fs-read=/proc'] } })().then(async result => {
        process.stdout.write(String(result.value))
        await isolatedFunction.teardown()
      }).catch(error => {
        console.error(error)
        process.exit(1)
      })
    `
    const encoded = Buffer.from(code).toString('base64')
    const result = spawnSync(
      'sh',
      [
        '-c',
        `ulimit -v ${tighter} && exec node -e "eval(Buffer.from('${encoded}','base64').toString())"`
      ],
      { encoding: 'utf8', timeout: 30000 }
    )

    t.is(result.status, 0, result.stderr)
    t.is(Number(result.stdout), tighter * 1024)
  }
)

/* A memory limit must not start requiring sh. Hide the shell and keep node. */
;(process.platform === 'linux' ? test.serial : test.skip)(
  'a memory limit runs when sh is not on PATH',
  async t => {
    const fs = require('fs')
    const os = require('os')
    const path = require('path')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'isolated-no-sh-'))
    fs.symlinkSync(process.execPath, path.join(dir, 'node'))
    const previous = process.env.PATH
    process.env.PATH = dir
    try {
      const fn = isolatedFunction(
        () => {
          const text = require('fs').readFileSync('/proc/self/limits', 'utf8')
          const line = text.split('\n').find(entry => entry.trim().startsWith('Max address space'))
          return line.trim().split(/\s{2,}/)[1]
        },
        { memory: 64, allow: { permissions: ['fs-read=/proc'] } }
      )
      const parent = require('fs')
        .readFileSync('/proc/self/limits', 'utf8')
        .split('\n')
        .find(entry => entry.trim().startsWith('Max address space'))
        .trim()
        .split(/\s{2,}/)[1]

      t.is((await fn()).value, parent)
    } finally {
      process.env.PATH = previous
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
)

test('a kill the host did not issue is reported as out of memory', async t => {
  const fn = isolatedFunction(
    () => {
      process.kill(process.pid, 'SIGKILL')
    },
    { memory: 16 }
  )

  const error = await t.throwsAsync(fn())

  t.is(error.name, 'MemoryError')
  t.is(error.message, 'Out of memory')
  t.is(typeof error.profiling.phases.total, 'number')
})

test('an abort that is not OOM is not reported as MemoryError', async t => {
  const fn = isolatedFunction(() => process.abort(), { memory: 16 })

  const error = await t.throwsAsync(fn())

  t.not(error.name, 'MemoryError')
})

const failure = ({ isFulfilled, value }) => ({
  isFulfilled,
  value: { name: value.name, message: value.message }
})

test('a throw in a timer while the run is pending is the failed result', async t => {
  const fn = isolatedFunction(
    () =>
      new Promise(() => {
        console.log('before')
        setTimeout(() => {
          throw new Error('boom later')
        }, 10)
      }),
    { throwError: false }
  )

  const result = await fn()

  t.deepEqual(failure(result), {
    isFulfilled: false,
    value: { name: 'Error', message: 'boom later' }
  })
  t.true(result.value instanceof Error)
  t.deepEqual(result.logging, { log: [['before']] })
  t.true(result.profiling.phases.run >= 9, String(result.profiling.phases.run))
})

test('an unawaited rejection while the run is pending is the failed result', async t => {
  const fn = isolatedFunction(
    async () => {
      Promise.reject(new TypeError('nobody awaits'))
      await new Promise(resolve => setTimeout(resolve, 100))
      return 'late'
    },
    { throwError: false }
  )

  t.deepEqual(failure(await fn()), {
    isFulfilled: false,
    value: { name: 'TypeError', message: 'nobody awaits' }
  })
})

test('a crash while the run is pending rejects with its error by default', async t => {
  const fn = isolatedFunction(
    () =>
      new Promise(() => {
        setTimeout(() => {
          throw new RangeError('boom later')
        }, 10)
      })
  )

  const error = await t.throwsAsync(fn())

  t.is(error.name, 'RangeError')
  t.is(error.message, 'boom later')
})

test('a crash while a host call is open is the failed result', async t => {
  const fn = isolatedFunction(
    async () => {
      setTimeout(() => {
        throw new Error('boom later')
      }, 10)
      return globalThis.__isolated_host('wait', [])
    },
    { throwError: false, host: { wait: () => new Promise(() => {}) }, timeout: 10000 }
  )

  t.deepEqual(failure(await fn()), {
    isFulfilled: false,
    value: { name: 'Error', message: 'boom later' }
  })
})

test('a crash after the result rejects with the stack in the message', async t => {
  const fn = isolatedFunction(secret => {
    setTimeout(() => {
      throw new Error('boom later')
    }, 10)
    return secret
  })

  const error = await t.throwsAsync(fn('secret-argument'))

  t.is(error.name, 'ChildProcessError')
  t.true(error.stderr.startsWith('Error: boom later\n'), error.stderr)
  t.true(error.message.endsWith(error.stderr), error.message)
  t.false(error.message.includes('secret-argument'), error.message)
})

test('a nonzero exit keeps stderr in the message', async t => {
  const fn = isolatedFunction(() => {
    process.stderr.write('about to exit\n')
    process.exit(1)
  })

  const error = await t.throwsAsync(fn())

  t.is(error.name, 'ChildProcessError')
  t.is(error.exitCode, 1)
  t.is(error.stderr, 'about to exit')
  t.true(error.message.endsWith('about to exit'), error.message)
})

test('a snippet that handles its own crashes keeps running', async t => {
  {
    const fn = isolatedFunction(() => {
      process.on('uncaughtException', () => {})
      setTimeout(() => {
        throw new Error('ignored')
      }, 10)
      return new Promise(resolve => setTimeout(() => resolve('survived'), 50))
    })

    t.is((await fn()).value, 'survived')
  }
  {
    const fn = isolatedFunction(async () => {
      process.on('uncaughtException', () => {})
      Promise.reject(new Error('ignored'))
      await new Promise(resolve => setTimeout(resolve, 50))
      return 'survived'
    })

    t.is((await fn()).value, 'survived')
  }
  {
    const fn = isolatedFunction(async () => {
      process.on('unhandledRejection', () => {})
      Promise.reject(new Error('ignored'))
      await new Promise(resolve => setTimeout(resolve, 50))
      return 'survived'
    })

    t.is((await fn()).value, 'survived')
  }
})

test('a snippet listener receives an unawaited rejection from Node', async t => {
  const fn = isolatedFunction(
    () =>
      new Promise(resolve => {
        process.on('uncaughtException', (error, origin) => resolve([error.message, origin]))
        Promise.reject(new Error('seen'))
      }),
    { timeout: 10000 }
  )

  t.deepEqual((await fn()).value, ['seen', 'unhandledRejection'])
})

test('a snippet capture callback receives an unawaited rejection', async t => {
  const fn = isolatedFunction(
    () =>
      new Promise(resolve => {
        process.setUncaughtExceptionCaptureCallback(error => resolve(error.message))
        Promise.reject(new Error('seen'))
      }),
    { timeout: 10000 }
  )

  t.is((await fn()).value, 'seen')
})

test('a snippet listener that removes itself still handles its crash', async t => {
  const fn = isolatedFunction(
    () =>
      new Promise(resolve => {
        process.prependOnceListener('uncaughtException', () =>
          setTimeout(() => resolve('survived'), 20)
        )
        setTimeout(() => {
          throw new Error('ignored')
        }, 10)
      }),
    { timeout: 10000 }
  )

  t.is((await fn()).value, 'survived')
})

test('an unhandledRejection listener leaves a throw to be reported', async t => {
  const fn = isolatedFunction(
    () =>
      new Promise(() => {
        process.on('unhandledRejection', () => {})
        setTimeout(() => {
          throw new Error('boom later')
        }, 10)
      }),
    { throwError: false, timeout: 10000 }
  )

  t.deepEqual(failure(await fn()), {
    isFulfilled: false,
    value: { name: 'Error', message: 'boom later' }
  })
})

test('an unawaited rejection without an Error keeps its reason', async t => {
  const fn = isolatedFunction(
    () =>
      new Promise(() => {
        Promise.reject('the reason') // eslint-disable-line prefer-promise-reject-errors
      }),
    { throwError: false, timeout: 10000 }
  )

  const { isFulfilled, value } = await fn()

  t.false(isFulfilled)
  t.is(value.code, 'ERR_UNHANDLED_REJECTION')
  t.true(value.message.includes('the reason'), value.message)
})

test('the first crash is reported when another follows before it is flushed', async t => {
  const fn = isolatedFunction(
    () =>
      new Promise(() => {
        console.log('x'.repeat(5e6))
        for (const name of ['first', 'second']) {
          setTimeout(() => {
            throw new Error(name)
          }, 10)
        }
      }),
    { throwError: false, timeout: 10000 }
  )

  t.deepEqual(failure(await fn()), {
    isFulfilled: false,
    value: { name: 'Error', message: 'first' }
  })
})

const UNSERIALIZABLE = {
  'a returned value': () => 1n,
  'a logged value': () => {
    console.log(1n)
  },
  'a property of a thrown error': () => {
    throw Object.assign(new Error('boom'), { count: 1n })
  },
  'a property of a crash error': () =>
    new Promise(() => {
      setTimeout(() => {
        throw Object.assign(new Error('boom later'), { count: 1n })
      }, 10)
    })
}

for (const [name, snippet] of Object.entries(UNSERIALIZABLE)) {
  test(`${name} that JSON cannot carry is a failed result`, async t => {
    const fn = isolatedFunction(snippet, { throwError: false, timeout: 10000 })

    const { isFulfilled, value } = await fn()

    t.false(isFulfilled)
    t.is(value.name, 'TypeError')
    t.regex(value.message, /BigInt/)
  })
}

test('an error is reported without the logs JSON cannot carry', async t => {
  const awaited = () => {
    console.log(1n)
    throw new Error('boom')
  }
  const unawaited = () =>
    new Promise(() => {
      console.log(1n)
      setTimeout(() => {
        throw new Error('boom')
      }, 10)
    })

  for (const snippet of [awaited, unawaited]) {
    const fn = isolatedFunction(snippet, { throwError: false, timeout: 10000 })
    const result = await fn()
    t.deepEqual(failure(result), {
      isFulfilled: false,
      value: { name: 'Error', message: 'boom' }
    })
    t.deepEqual(result.logging, {})
    t.true(result.profiling.phases.run > 0)
  }
})

test('a crash after the snippet removes its listener is reported', async t => {
  const removed = () =>
    new Promise(() => {
      const ignore = () => {}
      process.on('uncaughtException', ignore)
      process.off('uncaughtException', ignore)
      setTimeout(() => {
        throw new Error('boom later')
      }, 10)
    })
  const consumed = () =>
    new Promise(() => {
      process.once('uncaughtException', () => {})
      for (const name of ['ignored', 'boom later']) {
        setTimeout(() => {
          throw new Error(name)
        }, 10)
      }
    })

  for (const snippet of [removed, consumed]) {
    const fn = isolatedFunction(snippet, { throwError: false, timeout: 10000 })
    t.deepEqual(failure(await fn()), {
      isFulfilled: false,
      value: { name: 'Error', message: 'boom later' }
    })
  }
})

test('removing one of two snippet listeners leaves the other in charge', async t => {
  const fn = isolatedFunction(
    () =>
      new Promise(resolve => {
        const ignore = () => {}
        process.on('uncaughtException', error => setTimeout(() => resolve(error.message), 20))
        process.on('uncaughtException', ignore)
        process.off('uncaughtException', ignore)
        setTimeout(() => {
          throw new Error('seen')
        }, 10)
      }),
    { timeout: 10000 }
  )

  t.is((await fn()).value, 'seen')
})

test('removing a listener of another event attaches nothing to it', async t => {
  const custom = isolatedFunction(() => {
    process.once('custom', () => {})
    process.emit('custom', 'first')
    process.emit('custom', 'second')
    return 'survived'
  })
  const rejection = isolatedFunction(
    () =>
      new Promise(resolve => {
        const ignore = () => {}
        process.on('unhandledRejection', ignore)
        process.off('unhandledRejection', ignore)
        process.on('uncaughtException', (error, origin) => resolve([error.message, origin]))
        Promise.reject(new Error('seen'))
      }),
    { timeout: 10000 }
  )

  t.is((await custom()).value, 'survived')
  t.deepEqual((await rejection()).value, ['seen', 'unhandledRejection'])
})

test('removing every listener leaves the crash to Node', async t => {
  const fn = isolatedFunction(
    () =>
      new Promise(() => {
        process.removeAllListeners('uncaughtException')
        setTimeout(() => {
          throw new Error('boom later')
        }, 10)
      }),
    { timeout: 10000 }
  )

  const error = await t.throwsAsync(fn())

  t.is(error.name, 'ChildProcessError')
  t.true(error.stderr.includes('Error: boom later'), error.stderr)
})

test('a snippet listener that throws does not leak the arguments', async t => {
  const fn = isolatedFunction(
    () =>
      new Promise(() => {
        process.on('uncaughtException', () => {
          throw new Error('from the listener')
        })
        setTimeout(() => {
          throw new Error('boom later')
        }, 10)
      }),
    { timeout: 10000 }
  )

  const error = await t.throwsAsync(fn('secret-argument'))

  t.true(error.message.includes('from the listener'), error.message)
  t.false(error.message.includes('secret-argument'), error.message)
})

test('an error with a throwing getter is reported awaited or not', async t => {
  const awaited = () => {
    throw Object.defineProperty(new Error('boom'), 'bad', {
      enumerable: true,
      get () {
        throw new Error('from the getter')
      }
    })
  }
  const unawaited = () =>
    new Promise(() => {
      setTimeout(() => {
        throw Object.defineProperty(new Error('boom'), 'bad', {
          enumerable: true,
          get () {
            throw new Error('from the getter')
          }
        })
      }, 10)
    })

  for (const snippet of [awaited, unawaited]) {
    const fn = isolatedFunction(snippet, { throwError: false, timeout: 10000 })
    t.deepEqual(failure(await fn()), {
      isFulfilled: false,
      value: { name: 'Error', message: 'from the getter' }
    })
  }
})

test('a thrown value without a stack after the result is printed', async t => {
  const fn = isolatedFunction(() => {
    setTimeout(() => {
      throw Object.assign(Object.create(null), { status: 500 })
    }, 10)
  })

  const error = await t.throwsAsync(fn())

  t.is(error.exitCode, 1)
  t.true(error.stderr.includes('status: 500'), error.stderr)
})

test('a null thrown after the result is printed', async t => {
  const fn = isolatedFunction(() => {
    setTimeout(() => {
      throw null // eslint-disable-line no-throw-literal
    }, 10)
  })

  const error = await t.throwsAsync(fn())

  t.is(error.exitCode, 1)
  t.is(error.stderr, 'null')
})

test('a crash after the result prints the stack without the error properties', async t => {
  const fn = isolatedFunction(() => {
    setTimeout(() => {
      throw Object.assign(new Error('boom later'), { token: 'secret-property' })
    }, 10)
  })

  const error = await t.throwsAsync(fn())

  t.true(error.stderr.startsWith('Error: boom later\n'), error.stderr)
  t.false(error.message.includes('secret-property'), error.message)
})

test('an answer after a reported crash is ignored while the crash is flushed', async t => {
  const fn = isolatedFunction(
    () =>
      new Promise(resolve => {
        console.log('x'.repeat(5e6))
        setTimeout(() => {
          resolve('late')
          throw new Error('boom later')
        }, 10)
      }),
    { throwError: false, timeout: 10000 }
  )

  t.deepEqual(failure(await fn()), {
    isFulfilled: false,
    value: { name: 'Error', message: 'boom later' }
  })
})

test('an error whose getter throws another JSON cannot carry is a failed result', async t => {
  const awaited = () => {
    throw Object.defineProperty(new Error('boom'), 'bad', {
      enumerable: true,
      get () {
        throw Object.assign(new Error('from the getter'), { count: 1n })
      }
    })
  }
  const unawaited = () =>
    new Promise(() => {
      setTimeout(() => {
        throw Object.defineProperty(new Error('boom'), 'bad', {
          enumerable: true,
          get () {
            throw Object.assign(new Error('from the getter'), { count: 1n })
          }
        })
      }, 10)
    })

  for (const snippet of [awaited, unawaited]) {
    const fn = isolatedFunction(snippet, { throwError: false, timeout: 10000 })
    t.deepEqual(failure(await fn()), {
      isFulfilled: false,
      value: { name: 'TypeError', message: 'The error cannot be converted to JSON' }
    })
  }
})

test('a crash raised while the answer is serialized is the only response', async t => {
  const fn = isolatedFunction(
    () => ({
      toJSON () {
        process.emit('uncaughtException', new Error('from toJSON'))
        return 'late'
      }
    }),
    { throwError: false, timeout: 10000 }
  )

  t.deepEqual(failure(await fn()), {
    isFulfilled: false,
    value: { name: 'Error', message: 'from toJSON' }
  })
})

test('an answer after a reported crash is not serialized', async t => {
  const fn = isolatedFunction(
    () =>
      new Promise(resolve => {
        console.log('x'.repeat(5e6))
        setTimeout(() => {
          resolve({
            toJSON () {
              for (;;);
            }
          })
          throw new Error('boom later')
        }, 10)
      }),
    { throwError: false, timeout: 5000 }
  )

  t.is((await fn()).value.message, 'boom later')
})

test('the stack of a crash after the result is read once', async t => {
  const fn = isolatedFunction(() => {
    setTimeout(() => {
      let reads = 0
      throw Object.defineProperty(new Error('boom later'), 'stack', {
        get () {
          if (++reads > 1) throw new Error('read twice')
          return 'the stack'
        }
      })
    }, 10)
  })

  const error = await t.throwsAsync(fn())

  t.is(error.exitCode, 1)
  t.is(error.stderr, 'the stack')
})

test('a reported crash starts no further host call', async t => {
  let calls = 0
  const fn = isolatedFunction(
    () =>
      new Promise(() => {
        console.log('x'.repeat(5e6))
        setTimeout(() => {
          throw new Error('boom later')
        }, 10)
        setTimeout(() => globalThis.__isolated_host('late', []), 10)
      }),
    { throwError: false, host: { late: () => ++calls }, timeout: 10000 }
  )

  t.is((await fn()).value.message, 'boom later')
  t.is(calls, 0)
})

test('replacing disconnect cannot stop a crash from being reported', async t => {
  let calls = 0
  const throwing = () =>
    new Promise(() => {
      process.disconnect = () => {
        throw new Error('from disconnect')
      }
      setTimeout(() => {
        throw new Error('boom later')
      }, 10)
    })
  const ignoring = () =>
    new Promise(() => {
      process.disconnect = () => {}
      console.log('x'.repeat(5e6))
      setTimeout(() => {
        throw new Error('boom later')
      }, 10)
      setTimeout(() => globalThis.__isolated_host('late', []), 10)
    })

  for (const snippet of [throwing, ignoring]) {
    const fn = isolatedFunction(snippet, {
      throwError: false,
      host: { late: () => ++calls },
      timeout: 10000
    })
    t.is((await fn()).value.message, 'boom later')
  }
  t.is(calls, 0)
})

test('a crash after the result that cannot be printed still rejects', async t => {
  const fn = isolatedFunction(() => {
    setTimeout(() => {
      throw Object.defineProperty(new Error('boom later'), 'stack', {
        get () {
          throw new Error('from the getter')
        }
      })
    }, 10)
  })

  const error = await t.throwsAsync(fn())

  t.is(error.exitCode, 1)
  t.is(error.stderr, 'The error cannot be printed')
})

test('no queued callback runs after a crash', async t => {
  const dir = await mkdtemp(path.join(await realpath(tmpdir()), 'crash-'))
  const file = path.join(dir, 'late')
  const crash = (file, answers) => {
    console.log('x'.repeat(5e6))
    setTimeout(() => {
      throw new Error('boom later')
    }, 10)
    setTimeout(() => require('fs').writeFileSync(file, 'late'), 10)
    return answers ? 'answer' : new Promise(() => {})
  }

  const fn = isolatedFunction(crash, {
    allow: { permissions: [`fs-write=${dir}`] },
    throwError: false,
    timeout: 10000
  })

  t.is((await fn(file, false)).value.message, 'boom later')
  t.false(existsSync(file))
  await t.throwsAsync(fn(file, true), { name: 'ChildProcessError' })
  t.false(existsSync(file))
  await rm(dir, { recursive: true })
})

test('a large stack of a crash after the result is written whole', async t => {
  const fn = isolatedFunction(() => {
    process.stderr.write('')
    setTimeout(() => {
      throw Object.assign(new Error('boom later'), { stack: 'x'.repeat(5e6) })
    }, 10)
  })

  const error = await t.throwsAsync(fn())

  t.is(error.exitCode, 1)
  t.is(error.stderr.length, 5e6)
})

test('a crash that cannot be written rejects without waiting for the timeout', async t => {
  const fn = isolatedFunction(
    () =>
      new Promise(() => {
        require('fs').closeSync(1)
        setTimeout(() => {
          throw new Error('boom later')
        }, 10)
      }),
    { timeout: 5000 }
  )

  const error = await t.throwsAsync(fn(), { name: 'ChildProcessError' })

  t.true(error.message.includes('EBADF'), error.message)
})

test('a crash raised while another is reported does not replace it', async t => {
  const pending = () =>
    new Promise(() => {
      setTimeout(() => {
        throw Object.defineProperty(new Error('first'), 'bad', {
          enumerable: true,
          get () {
            process.emit('uncaughtException', new Error('second'))
            return 'read'
          }
        })
      }, 10)
    })
  const answered = () => {
    setTimeout(() => {
      throw Object.defineProperty(new Error('first'), 'stack', {
        get () {
          process.emit('uncaughtException', new Error('second'))
          return 'first stack'
        }
      })
    }, 10)
  }

  const result = await isolatedFunction(pending, { throwError: false, timeout: 5000 })()
  const error = await t.throwsAsync(isolatedFunction(answered, { timeout: 5000 })())

  t.is(result.value.message, 'first')
  t.is(error.exitCode, 1)
  t.is(error.stderr, 'first stack')
})

test('a crash whose report fails still ends the process', async t => {
  const emitted = () =>
    new Promise(() => {
      require('fs').closeSync(1)
      setInterval(() => {}, 1000)
      try {
        process.emit('uncaughtException', new Error('boom'))
      } catch {}
    })
  const answered = () => {
    require('fs').closeSync(2)
    setInterval(() => {}, 1000)
    setTimeout(() => {
      throw new Error('boom later')
    }, 10)
  }

  for (const snippet of [emitted, answered]) {
    const error = await t.throwsAsync(isolatedFunction(snippet, { timeout: 5000 })())
    t.is(error.name, 'ChildProcessError')
    t.is(error.exitCode, 1)
  }
})

test('a crash in an exit listener does not replace the reported one', async t => {
  const fn = isolatedFunction(
    () =>
      new Promise(() => {
        process.on('exit', () => {
          throw new Error('from exit')
        })
        setTimeout(() => {
          throw new Error('boom later')
        }, 10)
      }),
    { throwError: false, timeout: 10000 }
  )

  t.is((await fn()).value.message, 'boom later')
})

test('serializing a crash starts no host call', async t => {
  let calls = 0
  const fn = isolatedFunction(
    () =>
      new Promise(() => {
        setTimeout(() => {
          throw Object.defineProperty(new Error('boom later'), 'late', {
            enumerable: true,
            get () {
              globalThis.__isolated_host('late', [])
              return 'read'
            }
          })
        }, 10)
      }),
    { throwError: false, host: { late: () => ++calls }, timeout: 5000 }
  )

  const { value } = await fn()

  t.is(value.message, 'boom later')
  t.is(value.late, 'read')
  t.is(calls, 0)
})

test('replacing disconnect cannot break a successful run', async t => {
  const throwing = () => {
    process.disconnect = () => {
      throw new Error('from disconnect')
    }
    return 'answer'
  }
  const ignoring = () => {
    process.disconnect = () => {}
    return 'answer'
  }

  for (const snippet of [throwing, ignoring]) {
    const fn = isolatedFunction(snippet, {
      allow: { permissions: nodeMajor >= 25 ? ['net'] : [] },
      ssrf: () => true,
      timeout: 5000
    })
    t.is((await fn()).value, 'answer')
  }
})

test('a reported crash ends a process that still has work', async t => {
  const fn = isolatedFunction(
    () =>
      new Promise(() => {
        setInterval(() => {}, 1000)
        setTimeout(() => {
          throw new Error('boom later')
        }, 10)
      }),
    { throwError: false, timeout: 10000 }
  )

  t.is((await fn()).value.message, 'boom later')
})

test('a crash inside the template does not carry the arguments', async t => {
  const fn = isolatedFunction(
    () =>
      new Promise(() => {
        process.removeAllListeners('uncaughtException')
        globalThis.__isolated_time('span')
      }),
    { timeout: 10000 }
  )

  const error = await t.throwsAsync(fn('secret-argument'))

  t.is(error.name, 'ChildProcessError')
  t.true(error.message.includes('is not a function'), error.message)
  t.false(error.message.includes('secret-argument'), error.message)
})

test('a spawn failure without stderr keeps its message', async t => {
  const fn = isolatedFunction(() => 1, { execPath: '/nonexistent/node' })

  const error = await t.throwsAsync(fn())

  t.is(error.code, 'ENOENT')
  t.is(error.message, 'spawn /nonexistent/node ENOENT')
})

test('handle filesystem permissions', async t => {
  {
    const fn = isolatedFunction(() => {
      const fs = require('fs')
      fs.readFileSync('/etc/passwd', 'utf8')
    })

    const error = await t.throwsAsync(fn())

    t.is(error.message, "Access to 'FileSystemRead' has been restricted")
  }
  {
    const fn = isolatedFunction(() => {
      const fs = require('fs')
      fs.writeFileSync('/etc/passwd', 'foo')
    })

    const error = await t.throwsAsync(fn())

    t.is(error.message, "Access to 'FileSystemWrite' has been restricted")
  }
})

test('handle child process', async t => {
  const fn = isolatedFunction(() => {
    const { execSync } = require('child_process')
    return execSync('echo hello').toString()
  })

  const error = await t.throwsAsync(fn())

  t.is(error.message, "Access to 'ChildProcess' has been restricted")
})

test('handle worker threads', async t => {
  const fn = isolatedFunction(() => {
    const { Worker } = require('worker_threads')
    new Worker('', { eval: true })
  })

  const error = await t.throwsAsync(fn())

  t.is(error.message, "Access to 'WorkerThreads' has been restricted")
})

test('handle untrusted dependencies', async t => {
  const fn = isolatedFunction(
    () => {
      const malicious = require('malicious-package')
      return malicious()
    },
    { allow: { dependencies: ['lodash', 'axios'] } }
  )

  const error = await t.throwsAsync(fn())

  t.is(error.name, 'DependencyUnallowedError')
  t.is(error.message, "Dependency 'malicious-package' is not in the allowed list")
  t.is(error.dependency, 'malicious-package')
})
;(nodeMajor >= 25 ? test : test.skip)('handle network access', async t => {
  {
    const fn = isolatedFunction(async () => {
      function doFetch (url) {
        return new Promise((resolve, reject) => {
          const req = require('node:http').get(url, res => {
            let data = ''

            res.on('data', chunk => {
              data += chunk
            })

            res.on('end', () => {
              resolve({
                statusCode: res.statusCode,
                headers: res.headers,
                body: data
              })
            })
          })

          req.on('error', reject)
        })
      }

      const { statusCode } = await doFetch('http://example.com')
      return statusCode
    })

    const error = await t.throwsAsync(fn())
    t.is(error.message, "Access to 'network' has been restricted")
  }
})
