const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

test('standalone toThrow checks regex literals from the test VM', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rjest-throw-'));
  const worker = require.resolve('../src/worker.js');
  t.after(() => {
    fs.rmdirSync(dir);
  });

  const request = {
    type: 'run',
    path: path.join(dir, 'status.test.js'),
    code: `
      const fail = () => { throw new Error('HTTP 500'); };
      test('matching', () => expect(fail).toThrow(/http 500/i));
      test('different', () => expect(fail).toThrow(/HTTP 404/));
      test('thrown string', () => expect(() => { throw 'HTTP 500'; }).toThrow(/500/));
    `,
    config: {},
  };
  const child = spawnSync(process.execPath, [worker], {
    windowsHide: true,
    env: { ...process.env, NODE_PATH: '' },
    input: JSON.stringify(request) + '\n',
    encoding: 'utf8',
  });
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout);
  assert.equal(result.type, 'result');
  assert.deepEqual(result.tests.map(t => t.status), ['passed', 'failed', 'passed']);
  assert.equal(result.passed, false);
  assert.match(result.tests[1].error.message, /HTTP 404/);
});
