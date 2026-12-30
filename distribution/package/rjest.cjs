#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { createRequire } = require('node:module');
const { spawnSync } = require('node:child_process');
const pkg = require('./package.json');

// A persistent agent can import this entry point without executing the CLI.
// Only the pipes stay open. Each request still runs the selected tests.
if (require.main !== module) {
  exports.openSession = openSession;
  return;
}

function openSession({ cwd = process.cwd(), config, lazyImports = false, fileCache,
  parallelTests = false, maxWorkers } = {}) {
  const { spawn } = require('node:child_process');
  const { createInterface } = require('node:readline');
  if (typeof lazyImports !== 'boolean' || (fileCache !== undefined && typeof fileCache !== 'boolean'))
    throw new TypeError('lazyImports and fileCache must be booleans');
  if (typeof parallelTests !== 'boolean') throw new TypeError('parallelTests must be a boolean');
  if (maxWorkers !== undefined && (!parallelTests || !Number.isInteger(maxWorkers) || maxWorkers < 1 || maxWorkers > 16))
    throw new TypeError('maxWorkers requires parallelTests and a worker count from 1 to 16');
  const argv = [__filename, '--session', parallelTests ? '--parallelTests' : '--runInBand'];
  if (maxWorkers !== undefined) argv.push('--maxWorkers', String(maxWorkers));
  if (lazyImports) argv.push('--lazyImports');
  if (config) argv.push('--config', config);
  const child = spawn(process.execPath, argv, {
    cwd, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
    env: fileCache === undefined ? process.env : {
      ...process.env, RJEST_EXPERIMENTAL_FILE_CACHE: fileCache ? '1' : '0',
    },
  });
  const replies = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = [];
  let closed = false;
  function fail(error) {
    closed = true;
    for (const item of pending.splice(0)) item.reject(error);
    child.stdin.destroy();
  }
  child.on('error', fail);
  child.stdin.on('error', fail);
  child.stdout.on('error', fail);
  replies.on('line', line => {
    const item = pending.shift();
    if (!item) return fail(new Error('Unexpected rjest session response'));
    try { item.resolve(JSON.parse(line)); }
    catch (error) { item.reject(error); fail(error); }
  });
  const exit = new Promise(resolve => child.once('close', code => {
    fail(new Error('rjest session exited before replying'));
    resolve(code ?? 1);
  }));
  function submit(paths, testNamePattern, findRelatedTests) {
    return new Promise((resolve, reject) => {
      if (closed) throw new Error('rjest session is closed');
      const line = JSON.stringify({
        paths: Array.isArray(paths) ? paths : [paths], testNamePattern, findRelatedTests,
      });
      pending.push({ resolve, reject });
      child.stdin.write(line + '\n');
    });
  }
  return {
    run: (paths, pattern) => submit(paths, pattern, false),
    related: (paths, pattern) => submit(paths, pattern, true),
    close() {
      if (!closed) child.stdin.end();
      closed = true;
      return exit;
    },
  };
}

const args = process.argv.slice(2);
const win = process.platform === 'win32';
const target = process.platform + '-' + process.arch;
const folder = path.join(__dirname, 'bin', target);
const binary = name => path.join(folder, name + (win ? '.exe' : ''));
const project = createRequire(path.resolve('package.json'));
// Workers and config loaders inherit their environment from jestd. Don't
// reuse a daemon with a stale test environment, e.g. a different DB URL.
// Ignore per-command shell and package-manager bookkeeping.
const localBin = path.resolve('node_modules/.bin');
const context = Object.keys(process.env)
  .filter(key => !/^(?:_|SHLVL|OLDPWD|PROMPT|CODEX_TOOL_CALL_ID|PNPM_SCRIPT_SRC_DIR|PNPM_PACKAGE_NAME|npm_lifecycle_.*|npm_package_.*|npm_command|npm_config_(?:argv|node_gyp))$/i.test(key))
  .sort().map(key => {
    const value = process.env[key];
    if (key.toUpperCase() !== 'PATH') return [key, value];
    // pnpm exec may prepend ./node_modules/.bin where pnpm run uses an
    // absolute path. Preserve the order and identity of other PATH entries.
    const dirs = [];
    for (const dir of value.split(path.delimiter)) {
      if (path.basename(dir) === 'node-gyp-bin') continue;
      if (path.basename(dir) === '.bin' && path.resolve(dir) === localBin) {
        if (dirs.at(-1) !== localBin) dirs.push(localBin);
      } else dirs.push(dir);
    }
    return ['PATH', dirs];
  });
const id = createHash('sha256').update(JSON.stringify([
  os.userInfo().username, fs.realpathSync.native('.'), __dirname, pkg.version,
  fs.realpathSync.native(process.execPath), process.version, context,
])).digest('hex').slice(0, 20);
const env = { ...process.env, RJEST_FALLBACK: '0' };
env.PATH = path.dirname(process.execPath) + path.delimiter + env.PATH;
const ci = args.includes('--ci') || !/^(0|false|)$/i.test(env.CI || '');
const temporary = !env.RJEST_SOCKET && ci &&
  !args.some(arg => arg.startsWith('--daemon-') || ['--help','--version','--doctor'].includes(arg));
if (!temporary && !env.RJEST_SOCKET) env.RJEST_IDLE_TIMEOUT_SECS ||= '300';
// Only the package's own local daemon should outlive a failed package script.
// Explicit sockets and CI processes keep their caller's lifetime policy.
if (win) {
  delete env.RJEST_LOCAL_DAEMON;
  if (!ci && !env.RJEST_SOCKET) env.RJEST_LOCAL_DAEMON = '1';
}
const key = 'rjest-' + id + (temporary ? '-' + process.pid : '');
env.RJEST_SOCKET ||= win ? '\\\\.\\pipe\\' + key : path.join(os.tmpdir(), key + '.sock');
const scratch = temporary && !env.RJEST_CACHE_DIR ? fs.mkdtempSync(path.join(os.tmpdir(), 'rjest-cache-')) : null;
env.RJEST_CACHE_DIR ||= scratch || path.join(os.tmpdir(), key);
const run = (exe, argv, stdio = 'inherit') => {
  const result = spawnSync(exe, argv, { stdio, env, windowsHide: true });
  if (result.error) throw result.error;
  return result.status ?? 1;
};

function main() {
  if (args.length === 1 && (args[0] === '--version' || args[0] === '-V')) {
    console.log(pkg.version);
    return 0;
  }
  if (args.includes('--fallback-to-jest') || /^(true|1|yes)$/i.test(process.env.RJEST_FALLBACK || '')) {
    if (args.includes('--parallelTests')) throw Error('Parallel tests require the native runner.');
    if (args.includes('--session')) throw Error('Sessions require the native runner.');
    if (args.includes('--lazyImports')) throw Error('Lazy imports require the native runner.');
    let fallback;
    try {
      fallback = project.resolve('jest/bin/jest');
    } catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND') throw error;
      throw Error('Explicit fallback needs a local Jest install. Run pnpm add -D jest to enable it.');
    }
    return run(process.execPath, [fallback, ...args.filter(a => a !== '--fallback-to-jest')]);
  }
  if (process.platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime)
    throw Error('Linux builds require glibc. Use a glibc runner or --fallback-to-jest.');
  for (const name of ['jest','jestd']) {
    const file = binary(name);
    if (!fs.existsSync(file)) throw Error('Missing binary for ' + target + '. Check the installed package.');
    if (!win) {
      try { fs.accessSync(file, fs.constants.X_OK); } catch { fs.chmodSync(file, 0o755); }
    }
  }
  if (args.includes('--doctor')) {
    for (const dep of Object.keys(pkg.dependencies)) require.resolve(dep);
    for (const file of ['load-config.js','worker.js','assertions.cjs','expect.cjs','mocks.cjs','timers.cjs','snapshots.cjs','suite.cjs','each.cjs','modules.cjs','coverage.cjs'])
      fs.accessSync(path.join(__dirname, 'crates/rjest-runtime/src', file));
    if (run(binary('jest'), ['--version'], 'ignore')) throw Error('Unable to run the native CLI');
    console.log(JSON.stringify({version: pkg.version, target, node: process.version, worker: 'worker.js', native: true}));
    return 0;
  }
  try {
    return run(binary('jest'), args);
  } finally {
    if (temporary) run(binary('jest'), ['--daemon-stop'], 'ignore');
  }
}
try {
  process.exitCode = main();
} catch (error) {
  console.error('rjest:', error.message);
  process.exitCode = 1;
} finally {
  if (scratch) {
    try { fs.rmSync(scratch, {recursive:true, force:true, maxRetries:3}); }
    catch { console.error('rjest: unable to remove temporary cache'); }
  }
}
