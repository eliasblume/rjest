const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

test('a warm worker uses the new code of an edited TypeScript module', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rjest-transform-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const worker = require.resolve('../src/worker.js');
  const module = path.join(dir, 'answer.ts');
  // Both versions start with the same lines; only line 5 differs.
  const source = (value) =>
    `// The answer to everything\n\nmodule.exports = {\n  name: 'answer',\n  value: ${value},\n};\n`;
  // Split a multibyte response across reads, followed by another queued run.
  const largeReply = source(1) + `module.exports.label = "${'✓'.repeat(50000)}";\n`;
  fs.writeFileSync(module, source(1));

  // The first test file edits the module, the second one requires it again in the same worker.
  const run = (name, code) =>
    JSON.stringify({ type: 'run', path: path.join(dir, name), code, config: {} }) + '\n';
  const child = spawnSync(process.execPath, [worker], {
    // The test inputs are valid JS. Supply the two compiler responses in order.
    windowsHide: true,
    env: { ...process.env, NODE_PATH: '', PATH: '' },
    input:
      run(
        'first.test.js',
        `test('old', () => {
          expect(require('./answer').value).toBe(1);
          expect(require('./answer').label).toBe('✓'.repeat(50000));
          require('fs').writeFileSync(${JSON.stringify(module)}, ${JSON.stringify(source(2))});
        });`
      ) + JSON.stringify({code: largeReply}) + '\n' +
      run('second.test.js', `test('new', () => expect(require('./answer').value).toBe(2));`) +
      JSON.stringify({code: source(2)}) + '\n',
    encoding: 'utf8',
  });
  assert.equal(child.status, 0, child.stderr);
  const replies = child.stdout.trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(replies.map((r) => r.type), ['transform', 'result', 'transform', 'result']);
  const results = replies.filter((r) => r.type === 'result');
  for (const result of results) {
    assert.ok(Number.isSafeInteger(result.rss_bytes) && result.rss_bytes > 0);
  }
  assert.deepEqual(
    results.map((result) => result.tests.map((t) => [t.name, t.status, t.error?.message])),
    [[['old', 'passed', undefined]], [['new', 'passed', undefined]]]
  );
});
