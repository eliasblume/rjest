'use strict';
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');

test('first use of AbortSignal under a fake clock leaves later native deadlines working', () => {
  // A fresh -e process keeps Node's lazy abort controller module cold.
  const child = spawnSync(process.execPath, ['-e', `
    const timers = require('./src/timers.cjs')(globalThis, require);
    timers.useFakeTimers();
    void AbortSignal.timeout;
    timers.dispose();

    const deadline = AbortSignal.timeout(5);
    const guard = setTimeout(() => {
      throw new Error('native deadline never fired after restoring timers');
    }, 1000);
    deadline.addEventListener('abort', () => {
      clearTimeout(guard);
      process.stdout.write('aborted');
    }, { once: true });
  `], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, NODE_OPTIONS: '', NODE_TEST_CONTEXT: undefined },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5000,
  });
  assert.equal(child.status, 0, child.stderr || child.error?.message);
  assert.equal(child.stdout, 'aborted');
});
