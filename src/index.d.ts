/**
 * Profiling information about the isolated function execution
 */
export interface Phases {
  /** Time installing npm dependencies in milliseconds (0 when none were needed) */
  install: number
  /** Time bundling in milliseconds. With `slot`, the time to fill a cached shell */
  build: number
  /** Process creation + Node.js boot + template setup in milliseconds */
  spawn: number
  /**
   * Time inside the program that no span was open for, in milliseconds. It is
   * the execution minus the union of the intervals `__isolated_time` covered,
   * so overlapping spans are counted once between them and a nested one is not
   * counted again. Named durations can therefore overlap each other, and
   * summing every reported phase may exceed `total`.
   */
  run: number
  /** End-to-end wall-clock time in milliseconds */
  total: number
  /**
   * Spans the program named for itself with `__isolated_time`, which wraps
   * elapsed time and reduces `run`. A name matching a phase above is ignored,
   * so a program cannot displace one.
   */
  [name: string]: number
}

/** A field is absent when the process could not read it */
export interface Memory {
  /** Resident set size of the whole isolate process, in bytes */
  total?: number
  /** Resident memory attributable to the function (total minus the pre-execution baseline), in bytes */
  used?: number
  /** V8 heap in use, in bytes. This is the only figure bounded by the `memory` limit */
  heap?: number
  /** Off-heap memory (Buffer, ArrayBuffer, TypedArray), in bytes. Not bounded by the `memory` limit */
  external?: number
}

export interface Profiling {
  /** CPU time (user + system) in milliseconds, or 0 when the process could not read it */
  cpu: number
  /** Memory usage breakdown, in bytes */
  memory: Memory
  /** Bundled code size in bytes */
  size: number
  /** Execution phase durations in milliseconds */
  phases: Phases
}

/**
 * Logging information captured from the isolated function
 */
export interface Logging {
  log?: unknown[][]
  info?: unknown[][]
  debug?: unknown[][]
  warn?: unknown[][]
  error?: unknown[][]
}

/**
 * Successful execution result
 */
export interface SuccessResult<T = unknown> {
  isFulfilled: true
  value: T
  profiling: Profiling
  logging: Logging
  /** Set when a dial was refused because it was outside `hosts`. */
  outgoing?: boolean
}

/**
 * Failed execution result
 */
export interface FailureResult {
  isFulfilled: false
  value: Error
  profiling: Profiling
  logging: Logging
  /** Set when a dial was refused because it was outside `hosts`. */
  outgoing?: boolean
}

export type ExecutionResult<T = unknown> = SuccessResult<T> | FailureResult

export interface AllowOptions {
  /**
   * Permissions to grant to the isolated function.
   * Available: addons, child-process, fs-read, fs-write, inspector, net, wasi, worker
   */
  permissions?: string[]
  /**
   * Whitelist of package names allowed to be installed.
   * Prevents arbitrary package installation from untrusted code.
   */
  dependencies?: string[]
}

/**
 * Options for creating an isolated-function instance
 */
export interface CreateOptions {
  /** Directory for installing code dependencies. Reused across invocations. */
  tmpdir?: string
  /** Additional directories for resolving dependencies. Dependencies found here with a matching version skip package install. */
  nodePaths?: string[]
  /**
   * Called on the host with each address a dependency install is about to
   * dial: the registry, tarball URLs, the URLs nested dependencies name, and
   * redirects. Return true to allow it. Any other result, or a throw, refuses
   * the connection. The function is synchronous. A name is refused when any
   * address it resolves to is refused. Omit it and installs connect without a
   * check. Connections the code opens follow the `ssrf` option of the call.
   */
  installSsrf?: (address: string, port: number) => boolean
}

/**
 * The call the snippet makes to reach a `host` method, available inside the
 * isolate as `globalThis.__isolated_host`. It exists only there, so it is
 * exported as a type rather than declared on the global scope: a declaration
 * would also typecheck a call from the process that never has it.
 *
 * ```ts
 * const { __isolated_host: host } = globalThis as unknown as { __isolated_host: HostCall }
 * ```
 */
export type HostCall = (method: string, args?: unknown[]) => Promise<unknown>

/**
 * Options for creating an isolated function
 */
export interface IsolatedFunctionOptions {
  /** Execution timeout in milliseconds. Also enforces a CPU time limit via RLIMIT_CPU. */
  timeout?: number
  /** Memory limit in megabytes. Bounds the V8 heap. On Linux, when `sh` is on PATH, also sets a virtual-memory ceiling above that. With `host` or `ssrf`, also bounds what the host keeps for the run. */
  memory?: number
  /** When false, returns the error instead of throwing it */
  throwError?: boolean
  /** Executable that runs in place of `node`, given the same arguments and environment. Use it to start the code through a wrapper, such as one that switches to another user. Defaults to `node` from `PATH`. */
  execPath?: string
  /**
   * Directory this call installs its dependencies into, in place of the
   * instance's `tmpdir`. Each set of packages gets its own subdirectory.
   * Installs of one set into one directory run one at a time, and any other
   * installs run at the same time. Keep it outside the instance's `tmpdir`:
   * `teardown()` removes everything in there.
   */
  tmpdir?: string
  /** Configuration for allowed permissions and dependencies */
  allow?: AllowOptions
  /**
   * Called on the host with each address a TCP or UDP socket is about to use,
   * and with each DNS server the code sets. Return true to allow it. Any other
   * result, or a throw, refuses the connection before the handshake, the
   * datagram before it is sent, or the query. System DNS servers are not
   * checked, and joining a multicast group is always refused. The function is
   * synchronous: an async function is rejected when the isolate is created. A
   * port string Node accepts arrives as that port number. It cannot be combined
   * with the worker or child-process permissions, and `host` cannot expose
   * `__ssrf`. A TCP dial of a name is refused when any address it resolves to
   * is refused; UDP checks the one address it uses.
   * Code granted the addons, ffi or inspector permissions is not held to this
   * check.
   * Omit it and outbound connections stay unrestricted.
   */
  ssrf?: (address: string, port?: number | string) => boolean
  /**
   * Names and addresses the isolate may dial, as `{ host, port }` (`port` is
   * the decimal string, including the scheme default). Any other dial,
   * datagram or DNS server is refused. A listed dial still follows `ssrf`.
   * Requires `ssrf`. Omit it and every dial is left to `ssrf`.
   */
  hosts?: Array<{ host: string, port: string }>
  /**
   * Methods the snippet can call on the host, as `globalThis.__isolated_host(name, args?)`.
   * Each is resolved when the snippet asks for it and never before, so work the
   * snippet does not reach costs nothing. The same method and arguments resolve
   * once per run. What the host keeps counts against `memory`; past it, a new
   * call rejects while a call already answered still answers.
   *
   * The isolate runs untrusted code and can write to the channel descriptor
   * directly, so treat every argument as untrusted input: a message proves that
   * something in the child asked, never that the snippet asked.
   */
  host?: Record<string, (...args: any[]) => unknown>
  /**
   * Code to place where the snippet contains `SLOT`. The snippet is built once
   * and cached, and each call only fills the slot, so calls that differ only in
   * this code skip bundling. Code that requires npm packages or uses
   * `import.meta` falls back to a full build. The snippet must be a string
   * containing `SLOT` exactly once.
   */
  slot?: string
}

/**
 * Isolated function that can be executed with arguments
 */
export type IsolatedFn<T = unknown> = (
  ...args: unknown[]
) => Promise<SuccessResult<T> | FailureResult>

export interface ShellCache {
  /** Number of cached shells, including builds in flight */
  readonly size: number
  /** Bytes held by cached shells */
  readonly bytes: number
  clear(): void
}

export interface IsolatedFunctionInstance {
  <T = unknown>(snippet: Function | string, options?: IsolatedFunctionOptions): IsolatedFn<T>
  /** Removes the shared dependencies directory and clears the shell cache */
  teardown(): Promise<void>
  /** Placeholder identifier for the `slot` option */
  readonly SLOT: string
  /** Cache of built `slot` shells */
  readonly shells: ShellCache
}

/**
 * Creates an isolated-function instance for running untrusted code in separate Node.js processes.
 *
 * @example
 * ```js
 * const isolatedFunction = require('isolated-function')()
 *
 * const sum = isolatedFunction((a, b) => a + b, {
 *   memory: 128,
 *   timeout: 10000
 * })
 *
 * const { value } = await sum(3, 2)
 * await isolatedFunction.teardown()
 * ```
 */
declare function createIsolatedFunction (options?: CreateOptions): IsolatedFunctionInstance

declare namespace createIsolatedFunction {
  /** Placeholder identifier for the `slot` option */
  const SLOT: string
}

export default createIsolatedFunction
