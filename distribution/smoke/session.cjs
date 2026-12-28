'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { openSession } = require('@eliasblume/rjest/rjest.cjs');

async function check() {
  process.env.RJEST_IDLE_TIMEOUT_SECS = '5';
  fs.writeFileSync('state.ts', 'export const seen: string[] = [];');
  fs.writeFileSync('register.ts', "import { seen } from './state'; seen.push('register');");
  fs.writeFileSync('deferred.ts', "import { seen } from './state'; seen.push('import'); export const n = 1;");
  fs.writeFileSync('subject.ts', [
    "import './register';",
    "import { seen } from './state';",
    "import { n } from './deferred';",
    "export const order = seen.join(',');",
    'export function read() { return n; }',
  ].join('\n'));
  fs.writeFileSync('agent.test.ts', [
    "import { order, read } from './subject';",
    'test(order, () => expect(read()).toBe(1));',
    "test('second', () => {",
    "  expect(process.env.RJEST_EXPERIMENTAL_FILE_CACHE).toBe('1');",
    "  expect(read()).toBe(1);",
    "});",
  ].join('\n'));
  const previous = process.env.RJEST_EXPERIMENTAL_FILE_CACHE;
  assert.throws(() => openSession({ lazyImports: 'false' }), TypeError);
  assert.throws(() => openSession({ fileCache: '0' }), TypeError);
  const normal = openSession({ fileCache: true });
  const lazy = openSession({ lazyImports: true, fileCache: true });
  try {
    const first = await normal.run('agent.test.ts');
    assert.equal(first.num_passed_tests, 2);
    assert.equal(first.test_results[0].tests[0].name, 'register,import');
    const [fast, again] = await Promise.all([
      lazy.run('agent.test.ts'),
      normal.run('agent.test.ts'),
    ]);
    assert.equal(fast.num_passed_tests, 2);
    assert.equal(fast.test_results[0].tests[0].name, 'register');
    assert.equal(again.test_results[0].tests[0].name, 'register,import');
    const before = fs.statSync('deferred.ts');
    const source = fs.readFileSync('deferred.ts', 'utf8');
    fs.writeFileSync('deferred.ts', source.replace('= 1', '= 2'));
    fs.utimesSync('deferred.ts', before.atime, before.mtime);
    const broken = await lazy.related('deferred.ts');
    assert.equal(broken.num_failed_tests, 2);
    assert.equal(broken.test_results.length, 1);
    fs.writeFileSync('deferred.ts', source);
    const [bad, fixed] = await Promise.all([lazy.run([]), lazy.run(['agent.test.ts'], 'second')]);
    assert.equal(bad.success, false);
    assert.equal(fixed.num_passed_tests, 1);
    assert.equal(fixed.success, true);
    const related = await normal.related(['state.ts', 'deferred.ts'], 'second');
    assert.equal(related.num_passed_tests, 1);
    assert.equal(related.test_results.length, 1);
    assert.equal(process.env.RJEST_EXPERIMENTAL_FILE_CACHE, previous);
  } finally {
    const statuses = await Promise.all([normal.close(), lazy.close()]);
    for (const file of ['agent.test.ts', 'subject.ts', 'deferred.ts', 'register.ts', 'state.ts'])
      fs.unlinkSync(file);
    assert.deepEqual(statuses, [0, 1]);
  }
  await assert.rejects(normal.run('agent.test.ts'), /closed/);
}

check().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
