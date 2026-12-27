#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { createRequire } = require('node:module');
const { spawnSync } = require('node:child_process');
const pkg = require('./package.json');
const args = process.argv.slice(2);
const win = process.platform === 'win32';
const target = process.platform + '-' + process.arch;
const folder = path.join(__dirname, 'bin', target);
const binary = name => path.join(folder, name + (win ? '.exe' : ''));
const project = createRequire(path.resolve('package.json'));
const id = createHash('sha256').update(JSON.stringify([
  os.userInfo().username, fs.realpathSync.native('.'), __dirname, pkg.version,
])).digest('hex').slice(0, 20);
const env = { ...process.env, RJEST_FALLBACK: '0' };
env.PATH = path.dirname(process.execPath) + path.delimiter + env.PATH;
// A persistent Windows daemon can inherit the caller's redirected handles.
// Closing it before returning lets buffered command runners observe EOF.
const captured = win && (!process.stdout.isTTY || !process.stderr.isTTY);
const temporary = !env.RJEST_SOCKET &&
  (captured || args.includes('--ci') || /^(1|true)$/i.test(env.CI || '')) &&
  !args.some(arg => arg.startsWith('--daemon-') || ['--help','--version','--doctor'].includes(arg));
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
