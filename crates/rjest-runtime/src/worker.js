'use strict';
const fs = require('node:fs');
const { performance } = require('node:perf_hooks');
const residentBytes = process.memoryUsage.rss;
const { setImmediate: nextTurn } = require('node:timers/promises');
const { createModules } = require('./modules.cjs');
const createSuite = require('./suite.cjs');
const createAssertions = require('./assertions.cjs');

// Redirect JS logs. Native libraries and inherited child processes can still
// write directly to fd 1, so mark protocol records for the daemon. Standalone
// clients keep the original newline-delimited JSON protocol.
const replyPrefix = process.argv[2] === '--rjest-framed' ? '\x1erjest:' : '';
if (replyPrefix) process.argv.splice(2, 1);
process.stdout.write = process.stderr.write.bind(process.stderr);
process.env.NODE_ENV ??= 'test';
process.env.JEST_WORKER_ID ??= '1';

// The daemon starts a worker with one fixed environment. Enumerating Node's
// native process.env performs a system lookup for every key. Take that
// snapshot once and give each suite its own ordinary copy.
const initialEnvironment = { ...process.env };
const initialNames = process.platform === 'win32'
  ? Object.keys(initialEnvironment).map(key => [key.toUpperCase(), key])
  : undefined;

// Spreading process.env loses Windows' case-insensitive lookup. Preserve the
// actual spelling for enumeration and child processes without mutating the
// worker's environment when a suite sets or deletes an alias.
function suiteEnvironment() {
  const copy = { ...initialEnvironment };
  if (!initialNames) return copy;
  const names = new Map(initialNames);
  const resolve = key => typeof key === 'string' ? names.get(key.toUpperCase()) ?? key : key;
  return new Proxy(copy, {
    get: (target, key) => Reflect.get(target, resolve(key)),
    has: (target, key) => Reflect.has(target, resolve(key)),
    set(target, key, value) {
      const name = resolve(key);
      if (!Reflect.set(target, name, value)) return false;
      if (typeof name === 'string') names.set(name.toUpperCase(), name);
      return true;
    },
    deleteProperty(target, key) {
      if (!Reflect.deleteProperty(target, resolve(key))) return false;
      if (typeof key === 'string') names.delete(key.toUpperCase());
      return true;
    },
  });
}

// Accessing a Node stream can switch a Unix pipe into nonblocking mode.
// Retry only the interrupted operation. Abandoning a partial transform
// would leave its reply in the pipe for the next suite.
const waitBuffer = new Int32Array(new SharedArrayBuffer(4));
function pipeIO(operation) {
  let delay = 1;
  for (;;) {
    try {
      return operation();
    } catch (error) {
      if (error.code === 'EINTR') continue;
      if (error.code !== 'EAGAIN' && error.code !== 'EWOULDBLOCK') throw error;
      Atomics.wait(waitBuffer, 0, 0, delay);
      delay = Math.min(delay * 2, 32);
    }
  }
}

function send(value) {
  // JS table labels can contain lone UTF-16 surrogates. Rust strings require
  // Unicode scalar values, so show the offending code unit as an escape.
  const json = JSON.stringify(value, (_, field) => {
    if (typeof field !== 'string') return field;
    return field.replace(/[\uD800-\uDFFF]/gu, (unit) => '\\u' + unit.charCodeAt(0).toString(16));
  });
  const data = Buffer.from(replyPrefix + json + '\n');
  for (let offset = 0; offset < data.length;)
    offset += pipeIO(() => fs.writeSync(1, data, offset, data.length - offset));
}
// Direct clients may queue several frames. Keep the unconsumed bytes even
// when a transform request is nested inside the current test file.
const readBuffer = Buffer.allocUnsafe(65536);
let buffered = Buffer.alloc(0);
function receive() {
  const chunks = [];
  for (;;) {
    const end = buffered.indexOf(10);
    if (end !== -1) {
      const frame = buffered.subarray(0, end);
      buffered = buffered.subarray(end + 1);
      const data = chunks.length ? Buffer.concat([...chunks, frame]) : frame;
      return JSON.parse(data.toString());
    }
    if (buffered.length) chunks.push(buffered);
    // Most replies fit in one read. A partial frame can still reference the
    // shared buffer, so give continuation reads their own storage.
    const buf = chunks.length ? Buffer.allocUnsafe(readBuffer.length) : readBuffer;
    const n = pipeIO(() => fs.readSync(0, buf, 0, buf.length, null));
    if (!n) {
      if (chunks.length) throw Error('Incomplete worker frame');
      return null;
    }
    buffered = buf.subarray(0, n);
  }
}
function transform(path, source, eager, cache) {
  send({ type: 'transform', path, source, eager });
  const response = receive();
  if (typeof response?.code !== 'string')
    throw new Error(response?.error ?? 'Missing compiled module ' + path);
  if (cache && response.revalidate) cache.dependent = true;
  return response.code;
}

function location(stack, file) {
  for (const frame of String(stack ?? '').split('\n')) {
    const index = frame.indexOf(file);
    if (index < 0) continue;
    const match = frame.slice(index + file.length).match(/^:(\d+)(?::(\d+))?/);
    if (match) return { file, line: Number(match[1]), column: match[2] ? Number(match[2]) : null };
  }
  return null;
}

async function run({ path, code, config = {}, learn, preload, lazy_imports, parallel_worker }) {
  const dependencies = learn ? new Set() : undefined;
  const start = performance.now();
  const env = process.env;
  const cwd = process.cwd();
  const descriptors = new Map();
  // A test may attach a rejection handler after advancing the fake clock.
  // At the suite boundary report promises that are still unhandled.
  const pending = new Map();
  const rejected = (error, promise) => pending.set(promise, error);
  const handled = (promise) => pending.delete(promise);
  process.on('unhandledRejection', rejected);
  process.on('rejectionHandled', handled);
  let assertions, snapshot_summary, coverage;
  let tests = [];
  const suiteErrors = [];
  function failure(error) {
    suiteErrors.push({ message: String(error?.message ?? error), stack: error?.stack });
  }
  try {
    process.env = suiteEnvironment();
    if (parallel_worker != null) process.env.JEST_WORKER_ID = String(parallel_worker + 1);
    config = { root_dir: require('node:path').dirname(path), setup_files: [], setup_files_after_env: [], ...config };
    if (config.ci) process.env.CI = 'true';
    if (config.silent) {
      // Preserve direct process writes, protocol replies and the next suite's console.
      const { Console } = require('node:console');
      const { Writable } = require('node:stream');
      const sink = new Writable({ write(_chunk, _encoding, done) { done(); } });
      descriptors.set('console', Object.getOwnPropertyDescriptor(globalThis, 'console'));
      globalThis.console = new Console(sink, sink);
    }
    if (config.coverage_dir)
      coverage = require('./coverage.cjs').start(config.coverage_dir);
    assertions = createAssertions({
      testPath: path,
      updateSnapshot: config.update_snapshots,
      globalObject: globalThis,
    });
    const { expect, jest } = assertions;
    const suite = createSuite({
      suiteErrors,
      includeTitles: config.json_output,
      partition: parallel_worker == null ? undefined : cases => {
        send({ type: 'cases', cases });
        const indices = receive();
        if (!Array.isArray(indices)) throw new Error('Parallel test registration cancelled');
        return new Set(indices);
      },
      testNamePattern: config.test_name_pattern,
      testTimeout: config.test_timeout,
      beforeTest(name, legacyName) {
        if (config.clear_mocks) jest.clearAllMocks();
        if (config.reset_mocks) jest.resetAllMocks();
        if (config.restore_mocks) jest.restoreAllMocks();
        return assertions.beforeTest(name, legacyName);
      },
      afterTest: assertions.afterTest,
    });
    const globals = { ...suite.globals, expect };
    const entry = createModules({
      config,
      coverage,
      entry: path,
      code,
      preload,
      lazyImports: lazy_imports,
      onDependency: learn ? (file) => {
        if (dependencies.size < learn) dependencies.add(file);
      } : undefined,
      transform,
      globals,
      jest,
      mockExports: assertions.mockExports,
      setTimeout: suite.setTimeout,
    });
    for (const [key, value] of Object.entries({
      ...globals,
      jest: entry.jest,
    })) {
      descriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      Object.defineProperty(globalThis, key, {
        value,
        configurable: true,
        writable: true,
      });
    }
    for (const file of config.setup_files) {
      const setup = entry.require(file);
      if (typeof setup === 'function') await setup();
    }
    for (const file of config.setup_files_after_env) entry.require(file);
    entry.require(path);
    tests = await suite.run();
    snapshot_summary = assertions.finish(tests);
  } catch (error) {
    failure(error);
  } finally {
    await nextTurn();
    process.off('unhandledRejection', rejected);
    process.off('rejectionHandled', handled);
    for (const error of pending.values()) failure(error);
    try {
      assertions?.dispose();
    } catch (error) {
      failure(error);
    }
    try {
      coverage?.finish();
    } catch (error) {
      failure(error);
    }
    process.env = env;
    if (process.cwd() !== cwd) process.chdir(cwd);
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
  for (const test of tests) {
    if (test.error) test.error.location = location(test.error.stack, path);
  }
  return {
    type: 'result',
    dependencies: dependencies && [...dependencies],
    rss_bytes: residentBytes(),
    path,
    tests,
    suite_errors: suiteErrors.length ? suiteErrors : undefined,
    start_time_ms: Math.trunc(performance.timeOrigin + start),
    snapshot_summary,
    passed: !suiteErrors.length && !tests.some((t) => t.status === 'failed'),
    duration_ms: Math.round(performance.now() - start),
  };
}

async function main() {
  for (;;) {
    const request = receive();
    if (!request || request.type === 'shutdown' || request.type === 'exit') return;
    if (request.type === 'warmup') send({ type: 'warmed' });
    else if (request.type === 'ping') send({ type: 'pong' });
    else if (request.type === 'run') send(await run(request));
    else send({ type: 'error', message: 'Unknown worker request' });
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
