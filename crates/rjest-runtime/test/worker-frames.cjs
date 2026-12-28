'use strict';
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');

test('raw stdout stays outside framed worker replies across suites', () => {
  const request = (name, code) => JSON.stringify({
    type: 'run', path: path.join(__dirname, name + '.test.js'), code,
  }) + '\n';
  const input = request('noisy', String.raw`
    const fs = require('node:fs');
    fs.writeSync(1, '[12:34:56] log\n{"type":"result"}\npartial');
    test('actual', () => {});
  `) + request('clean', "test('following', () => {});");
  const child = spawnSync(process.execPath, [require.resolve('../src/worker.js'), '--rjest-framed'], {
    input, encoding: 'utf8', windowsHide: true, timeout: 10000,
  });
  assert.equal(child.status, 0, child.stderr);
  const replies = child.stdout.split('\x1erjest:').slice(1).map(s => JSON.parse(s.split('\n')[0]));
  assert.deepEqual(replies.map(r => [r.passed, r.tests[0].name]), [[true, 'actual'], [true, 'following']]);
});
