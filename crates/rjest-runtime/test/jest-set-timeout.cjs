const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

test('jest.setTimeout sets the default timeout for the file', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rjest-timeout-'));
  const worker = require.resolve('../src/worker.js');
  t.after(() => { fs.rmdirSync(dir); });
  const request = {
    type: 'run',
    path: path.join(dir, 'timeout.test.js'),
    code: `
      jest.setTimeout(50);
      test('times out', async () => {
        await new Promise((resolve) => setTimeout(resolve, 200));
      });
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
  assert.equal(result.tests[0].status, 'failed');
  assert.match(result.tests[0].error.message, /timeout/i);
});
