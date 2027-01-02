'use strict'

const { deserializeError, serializeError } = require('serialize-error')
const timeSpan = require('@kikobeats/time-span')()
const { flattie } = require('flattie')
const { Readable } = require('node:stream')
const {
  accessSync,
  constants: { X_OK },
  existsSync,
  statSync
} = require('node:fs')
const { rm } = require('fs/promises')
const path = require('node:path')
const $ = require('tinyspawn')

const {
  SLOT,
  UNSPLICEABLE,
  createShells,
  keyOf,
  needsFullBuild,
  fillSource,
  fillShell
} = require('./compile/shells')
const { METHOD: SSRF_METHOD, assertCanCheck, start: startDialCheck } = require('./egress')
const { needsHost, preludeFor } = require('./host-paths')
const { attach: attachHost } = require('./host')
const createGuardedInstaller = require('./compile/guarded-installer')
const compile = require('./compile')
const { debug } = require('./debug')

const createError = ({ name, message, ...props }) => {
  const error = new Error(message)
  error.name = name
  Object.assign(error, props)
  return error
}

/* V8 aborts (SIGABRT) on heap exhaustion for any realistic --max-old-space-size,
   and only traps (SIGTRAP) when the limit is too small to boot the heap. Gate the
   abort on V8's message so an unrelated abort is not reported as a memory error. */
const isOutOfMemory = ({ signalCode, stderr }) =>
  signalCode === 'SIGTRAP' || (signalCode === 'SIGABRT' && /out of memory/i.test(stderr ?? ''))

// A frame of a native stack trace ends with the file it comes from, such as
// the node binary.
const NATIVE_FRAME_FILE = /^( *\d+: 0x[0-9a-f]+.*) \[[^\]\n]*\]$/gm

const withStderr = error => {
  if (error.stderr) {
    error.stderr = error.stderr.replace(NATIVE_FRAME_FILE, '$1')
    error.message += error.stderr
  }
  throw error
}

const [nodeMajor] = process.version.slice(1).split('.').map(Number)

const PERMISSION_FLAG = nodeMajor >= 24 ? '--permission' : '--experimental-permission'

const DISABLE_UNCHECKED_SQLITE_FLAG = '--no-experimental-sqlite'
const canDisableSqlite = process.allowedNodeEnvironmentFlags.has(DISABLE_UNCHECKED_SQLITE_FLAG)

const DISABLE_WASM_TRAP_HANDLER = '--disable-wasm-trap-handler'
const canDisableWasmTrapHandler = process.allowedNodeEnvironmentFlags.has(DISABLE_WASM_TRAP_HANDLER)

const roundMs = entries =>
  Object.fromEntries(entries.map(([key, value]) => [key, Math.round(value)]))

const flags = ({ memory, permissions }) => {
  const flags = ['--disable-warning=ExperimentalWarning', PERMISSION_FLAG]
  if (canDisableSqlite) flags.push(DISABLE_UNCHECKED_SQLITE_FLAG)
  if (memory) flags.push(`--max-old-space-size=${memory}`)
  if (process.platform === 'linux' && memory && canDisableWasmTrapHandler) {
    flags.push(DISABLE_WASM_TRAP_HANDLER)
  }
  if (permissions.includes('ffi')) flags.push('--experimental-ffi')
  permissions.forEach(resource => flags.push(`--allow-${resource}`))
  return flags.join(' ')
}

// Node on Linux maps a 4GB virtual range for Wasm linear memory. Official
// builds leave pointer compression off, and a ceiling of only the slack killed
// Node 24.21 on a 1-page Wasm.Memory and on process.abort(). The slack is
// off-heap room (Buffer, WebAssembly), which --max-old-space-size ignores.
// virtualKb runs only on Linux, so the reserve is unconditional here.
const RESERVE_MB = 4096
const ADDRESS_SLACK_MB = 1024

const virtualKb = memory => (RESERVE_MB + ADDRESS_SLACK_MB + memory) * 1024

// ulimit is a shell builtin. Without sh, a memory limit still runs: the heap
// cap is --max-old-space-size, and the virtual-memory ceiling is skipped.
const hasShell = () =>
  (process.env.PATH ?? '')
    .split(path.delimiter)
    .some(dir => dir && existsSync(path.join(dir, 'sh')))

// Node's own default when PATH is absent. The shell's default also searches `.`.
const DEFAULT_PATH = '/usr/bin:/bin'

const isExecutableFile = file => {
  try {
    if (!statSync(file).isFile()) return false
    accessSync(file, X_OK)
    return true
  } catch {
    return false
  }
}

// `exec` and the shell a shebang starts both take a word that starts with `-`
// as an option. A `./` path, or the absolute file PATH would run, is the same
// command. An unset PATH is left for Node to search; an empty entry is the
// current directory.
const commandFor = execPath => {
  if (!execPath.startsWith('-')) return execPath
  if (execPath.includes('/')) return `./${execPath}`
  if (process.env.PATH === undefined) return execPath
  for (const dir of process.env.PATH.split(path.delimiter)) {
    const candidate = path.join(dir, execPath)
    if (!isExecutableFile(candidate)) continue
    return path.resolve(candidate)
  }
  return execPath
}

const canRun = command => {
  if (command.includes('/')) return isExecutableFile(command)
  // An unset PATH is Node's default search. A normal name is still started
  // through the shell so the cpu limit applies; a name that starts with `-`
  // would be an option to `exec`, so it is spawned directly.
  if (process.env.PATH === undefined) return !command.startsWith('-')
  return process.env.PATH.split(path.delimiter).some(dir =>
    isExecutableFile(path.join(dir, command))
  )
}

const HOST_NEUTRAL_DIR = '/'

const absoluteEntries = searchPath =>
  searchPath
    .split(path.delimiter)
    .map(dir => (path.isAbsolute(dir) ? dir : path.resolve(dir)))
    .join(path.delimiter)

// The child finds its executable on absolute entries, which can name the
// directory of the host, and then gets back the ones the host wrote. They are
// told apart by their position from the end: a wrapper adds to the front.
const relativeEntries = searchPath =>
  searchPath
    .split(path.delimiter)
    .flatMap((dir, index, { length }) => (path.isAbsolute(dir) ? [] : [[length - index, dir]]))

// Node names the working directory in its errors, so code that cannot use the
// one of the host does not start in it. What the host gave relative to its own
// directory has to be resolved before leaving it.
const leaveHostDir = ({ env, command }) => ({
  cwd: HOST_NEUTRAL_DIR,
  env: { ...env, PATH: absoluteEntries(env.PATH) },
  command: command === path.basename(command) ? command : path.resolve(command)
})

const spawn = ({ env: hostEnv, timeout, hasHost, memory, execPath, permissions }) => {
  const placed = { env: hostEnv, command: commandFor(execPath) }
  const { cwd, env, command } = needsHost(permissions) ? placed : leaveHostDir(placed)
  const spawnOpts = { cwd, env, timeout, killSignal: 'SIGKILL' }
  if (hasHost) spawnOpts.stdio = ['pipe', 'pipe', 'pipe', 'ipc']
  const limits = []
  if (process.platform === 'linux' && memory && hasShell()) {
    const kb = virtualKb(memory)
    // A hard limit below the ceiling cannot be raised. Keep it and still start node.
    limits.push(
      `hard=$(ulimit -H -v); if [ "$hard" = unlimited ] || [ "$hard" -gt ${kb} ]; then ulimit -v ${kb}; fi`
    )
  }
  // Soft limit only. An equal hard limit makes Linux send SIGKILL, which is
  // indistinguishable from the OOM killer.
  if (Number.isFinite(timeout)) limits.push(`ulimit -S -t ${Math.ceil(timeout / 1000)}`)
  // A missing file must surface as the spawn error. Through `sh`, exec's
  // failure is only an exit status, and a wrapper can exit with that status too.
  if (limits.length === 0 || !canRun(command)) return $(command, ['-'], spawnOpts)
  return $('sh', ['-c', `${limits.join(' && ')} && exec "$0" "$@"`, command, '-'], spawnOpts)
}

module.exports = ({ tmpdir, nodePaths, esbuild, installSsrf } = {}) => {
  const installer = installSsrf === undefined ? undefined : createGuardedInstaller(installSsrf)
  const shells = createShells()

  /**
   * Builds `snippet` once with SLOT still in it, then fills the slot per call.
   * Anything that would make the cached build wrong for this call falls back
   * to a normal build of the filled snippet: slot code esbuild has to see
   * (see `needsFullBuild`), options that cannot be keyed, or a build in which
   * SLOT did not survive exactly once.
   */
  const compileSlot = async (snippet, slot, compileOpts) => {
    const elapsed = timeSpan()
    const full = () => compile(fillSource(snippet, slot), compileOpts)

    if (needsFullBuild(slot, compileOpts.esbuild)) return full()

    const key = keyOf(snippet, compileOpts)
    if (key === undefined) return full()

    const shell = await shells.get(key, () => compile(snippet, compileOpts))
    if (shell === UNSPLICEABLE) return full()

    const install = shell.compiled?.phases.install ?? 0
    return {
      content: fillShell(shell.content, slot),
      phases: { install, build: elapsed() - install }
    }
  }

  const isolatedFunction = (
    snippet,
    {
      timeout,
      memory,
      throwError = true,
      allow = {},
      esbuild: callEsbuild,
      slot,
      host,
      ssrf,
      hosts,
      execPath = 'node',
      tmpdir: callTmpdir
    } = {}
  ) => {
    if (!['function', 'string'].includes(typeof snippet)) throw new TypeError('Expected a function')
    if (typeof execPath !== 'string' || execPath.length === 0) {
      throw new TypeError('Expected `execPath` to be a non-empty string')
    }
    if (callTmpdir !== undefined && (typeof callTmpdir !== 'string' || callTmpdir.length === 0)) {
      throw new TypeError('Expected `tmpdir` to be a non-empty string')
    }
    if (hosts !== undefined) {
      if (
        !Array.isArray(hosts) ||
        hosts.some(
          entry =>
            !entry ||
            typeof entry.host !== 'string' ||
            entry.host.length === 0 ||
            typeof entry.port !== 'string' ||
            !/^\d+$/.test(entry.port)
        )
      ) {
        throw new TypeError('Expected `hosts` to be { host, port } pairs')
      }
      if (typeof ssrf !== 'function') {
        throw new TypeError('Expected `ssrf` when `hosts` is set')
      }
    }
    if (slot !== undefined) {
      if (typeof slot !== 'string') throw new TypeError('Expected `slot` to be a string')
      if (typeof snippet !== 'string' || snippet.split(SLOT).length !== 2) {
        throw new TypeError(`Expected the snippet to contain \`${SLOT}\` exactly once`)
      }
    }
    const { permissions = [] } = allow
    const hostMethods = host === undefined ? undefined : Object.keys(host)
    assertCanCheck(ssrf, { permissions, hostMethods })
    const checksDials = typeof ssrf === 'function'
    const hasHost = hostMethods !== undefined || checksDials
    if (hostMethods?.length === 0) throw new TypeError('Expected `host` to expose a method')
    const compileOpts = {
      tmpdir: callTmpdir ?? tmpdir,
      allow,
      nodePaths,
      esbuild: callEsbuild ?? esbuild,
      hostMethods,
      installer
    }
    const compilePromise =
      slot === undefined ? compile(snippet, compileOpts) : compileSlot(snippet, slot, compileOpts)

    return async (...args) => {
      let total
      try {
        total = timeSpan()
        const compiled = await compilePromise
        const dial = checksDials ? startDialCheck(ssrf, hosts) : undefined
        const ipcHost = dial ? { ...host, [SSRF_METHOD]: dial.answer } : host
        const PATH = process.env.PATH === undefined ? DEFAULT_PATH : process.env.PATH
        const prelude = `${preludeFor(permissions, relativeEntries(PATH))}${
          dial ? dial.prelude : ''
        }globalThis.__isolated_args=${JSON.stringify(JSON.stringify(args))};\n`

        const spawnElapsed = timeSpan()
        const subprocess = spawn({
          env: {
            PATH,
            NODE_OPTIONS: flags({ memory, permissions })
          },
          timeout,
          hasHost,
          memory,
          execPath,
          permissions
        })
        if (hasHost) attachHost(subprocess, ipcHost, { memory })
        subprocess.stdin?.on('error', () => {})
        Readable.from([prelude, compiled.content]).pipe(subprocess.stdin)
        const { stdout } = await subprocess.catch(withStderr)
        const spawnMs = spawnElapsed()
        const { isFulfilled, value, profiling, logging } = JSON.parse(stdout)
        const { run, accounted = 0, phases: programPhases, ...rest } = profiling
        const result = {
          ...rest,
          size: Buffer.byteLength(compiled.content),
          phases: {
            ...programPhases,
            ...compiled.phases,
            // `spawn` is what the host saw minus everything the child did, so
            // it needs the whole run; `run` reports only what no span claimed.
            spawn: spawnMs - run,
            run: Math.max(0, run - accounted),
            total: total()
          }
        }
        debug(
          'node',
          flattie({
            ...result,
            cpu: Math.round(result.cpu),
            phases: roundMs(Object.entries(result.phases))
          })
        )

        const reportedValue = isFulfilled ? value : deserializeError(value)
        if (!isFulfilled && throwError) throw reportedValue
        const reported = { isFulfilled, value: reportedValue, profiling: result, logging }
        if (dial?.blocked()) reported.outgoing = true
        return reported
      } catch (error) {
        debug.error(serializeError(error))
        const profiling = { phases: { total: total() } }

        if (isOutOfMemory(error) || (error.signalCode === 'SIGKILL' && !error.killed)) {
          throw createError({
            name: 'MemoryError',
            message: 'Out of memory',
            profiling
          })
        }

        if (error.signalCode === 'SIGKILL') {
          throw createError({
            name: 'TimeoutError',
            message: 'Execution timed out',
            profiling
          })
        }

        if (error.signalCode === 'SIGXCPU') {
          throw createError({
            name: 'CpuTimeError',
            message: 'CPU time limit exceeded',
            profiling
          })
        }

        if (error.code === 'ERR_ACCESS_DENIED') {
          const permission = error.permission
            ? error.permission
            : error.message.includes('getaddrinfo')
              ? 'network'
              : undefined

          throw createError({
            name: 'PermissionError',
            message: `Access to '${permission}' has been restricted`,
            profiling
          })
        }

        throw error
      }
    }
  }

  isolatedFunction.teardown = async () => {
    shells.clear()
    await installer?.close()
    const { DEFAULT_TMPDIR } = compile
    const dir = tmpdir || DEFAULT_TMPDIR
    await rm(dir, { recursive: true, force: true })
  }

  isolatedFunction.SLOT = SLOT
  isolatedFunction.shells = shells

  return isolatedFunction
}

module.exports.SLOT = SLOT
