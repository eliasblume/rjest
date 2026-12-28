'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { openSession } = require('@eliasblume/rjest/rjest.cjs');

async function check() {
  process.env.RJEST_IDLE_TIMEOUT_SECS = '5';
  assert.throws(() => openSession({parallelTests: true, maxWorkers: 0}), /maxWorkers/);
  assert.throws(() => openSession({parallelTests: 1}), /parallelTests/);
  const split = openSession({parallelTests: true, maxWorkers: 2});
  try {
    fs.writeFileSync('split.test.ts', [
      "const fs = require('node:fs');",
      "test.each([1, 2, 3, 4])('case %i', n => {",
      "  fs.appendFileSync('lane-' + process.env.JEST_WORKER_ID, String(n));",
      "  expect(n).toBeGreaterThan(0);",
      "});",
      "test.skip('later', () => {});",
      "test.todo('eventually');",
    ].join('\n'));
    const all = await split.run('split.test.ts');
    assert.equal(all.num_passed_suites, 1, JSON.stringify(all));
    assert.equal(all.num_passed_tests, 4);
    assert.equal(all.num_todo_tests, 1);
    assert.equal(all.num_skipped_tests, 1);
    assert.equal(fs.readFileSync('lane-1', 'utf8'), '13');
    assert.equal(fs.readFileSync('lane-2', 'utf8'), '24');
    assert.equal((await split.run('split.test.ts', '^case 3$')).num_passed_tests, 1);
  } finally {
    const status = await split.close();
    for (const file of ['split.test.ts', 'lane-1', 'lane-2']) fs.rmSync(file, {force:true});
    assert.equal(status, 0);
  }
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
    fs.writeFileSync('events.ts', 'export const seen: string[] = [];');
    fs.writeFileSync('first.ts', "import { seen } from './events'; seen.push('a'); export const a = 1;");
    fs.writeFileSync('last.ts', "import { seen } from './events'; seen.push('b'); export const b = 2;");
    fs.writeFileSync('group.ts', "export * from './first'; export * from './last';");
    fs.writeFileSync('group.test.ts', [
      "import { a } from './group';",
      "import { seen } from './events';",
      'const first = a;',
      "test(seen.join(','), () => {",
      '  expect(first).toBe(1);',
      "  expect(require('./group').b).toBe(2);",
      "  expect(seen).toEqual(['a', 'b']);",
      '});',
    ].join('\n'));
    for (const [session, order] of [[normal, 'a,b'], [lazy, 'a'], [normal, 'a,b']]) {
      const result = await session.run('group.test.ts');
      assert.equal(result.num_passed_tests, 1);
      assert.equal(result.test_results[0].tests[0].name, order);
    }
    fs.writeFileSync('side.test.ts', [
      "import './group';",
      "import { seen } from './events';",
      "test('all effects', () => expect(seen).toEqual(['a', 'b']));",
    ].join('\n'));
    assert.equal((await lazy.run('side.test.ts')).num_passed_tests, 1);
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
    for (const file of [
      'agent.test.ts', 'subject.ts', 'deferred.ts', 'register.ts', 'state.ts',
      'events.ts', 'first.ts', 'last.ts', 'group.ts', 'group.test.ts', 'side.test.ts',
    ]) fs.rmSync(file, { force: true });
    assert.deepEqual(statuses, [0, 1]);
  }
  await assert.rejects(normal.run('agent.test.ts'), /closed/);
}

check().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
