'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const createSnapshots = require('../crates/rjest-runtime/src/snapshots.cjs');
const createExpect = require('../crates/rjest-runtime/src/expect.cjs');

const header = '// Jest Snapshot v1, https://jestjs.io/docs/snapshot-testing\n\n';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rjest-snapshots-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'test.snap');
  function open(updateSnapshot = false) {
    const snapshots = createSnapshots({ snapshotPath: file, testPath: __filename, updateSnapshot });
    const expect = createExpect();
    const errors = [];
    expect.setState({ currentTestName: 'suite test', suppressedErrors: errors });
    expect.extend(snapshots.matchers);
    return { ...snapshots, expect, errors };
  }
  return { file, open, read: () => fs.readFileSync(file, 'utf8') };
}

test('reads all seven Jest snapshots checked into basic-ts', (t) => {
  const { file, open } = fixture(t);
  const original = fs.readFileSync(path.join(__dirname,
    'fixtures/basic-ts/src/__snapshots__/snapshot.test.ts.snap'), 'utf8');
  fs.writeFileSync(file, original);
  const { expect, errors, finish } = open();
  function check(name, ...values) {
    expect.setState({
      currentTestName: 'Snapshots should match ' + name,
      legacyTestName: 'Snapshots > should match ' + name,
    });
    for (const value of values) expect(value).toMatchSnapshot();
  }
  check('a simple object snapshot', { name: 'test', value: 42, nested: { a: 1, b: 2 } });
  check('a string snapshot', 'Hello, World!');
  check('an array snapshot', [1, 2, 3, 'four', { five: 5 }]);
  check('multiple snapshots in same test', 'first', 'second', { third: 3 });
  check('object with nested arrays', { items: [1, 2, 3], config: { enabled: true } });
  assert.deepEqual(errors, []);
  assert.deepEqual(finish(), { matched: 7, added: 0, updated: 0, unmatched: 0 });
});

test('legacy keys must match too and migrate only when updates are requested', (t) => {
  const { file, open, read } = fixture(t);
  const old = 'exports[`suite > test 1`] = `blue`;\n';
  const current = 'exports[`suite test 1`] = `"red"`;\n';
  const check = (value, update) => {
    const { expect, finish, errors } = open(update);
    expect.setState({ legacyTestName: 'suite > test' });
    expect(value).toMatchSnapshot();
    return { counts: finish(), errors };
  };
  fs.writeFileSync(file, header + old);
  assert.equal(check('blue', false).counts.matched, 1);
  fs.writeFileSync(file, header + old + '\n' + current);
  assert.equal(check('red', false).counts.unmatched, 1);
  assert.equal(check('blue', false).errors.length, 1);
  assert.equal(read(), header + old + '\n' + current);
  assert.deepEqual(check('red', true).counts, { matched: 0, added: 0, updated: 1, unmatched: 0 });
  assert.equal(read(), header + current);
});

test('writes only on explicit update and preserves literal keys and template characters', (t) => {
  const { file, open, read } = fixture(t);
  const title = 'suite ` \\\\share ${key}';
  const value = 'label = `hello`;\\path ${text}\r\n"quoted"';
  function run(update, received) {
    const { expect, errors, finish } = open(update);
    expect.setState({ currentTestName: title });
    expect(received).toMatchSnapshot('hint');
    return { ...finish(), errors };
  }
  assert.equal(run(false, value).unmatched, 1);
  assert.equal(fs.existsSync(file), false);
  assert.equal(run(true, value).added, 1);
  const saved = read();
  assert.equal(saved, header + 'exports[`suite \\` \\\\\\\\share \\${key}: hint 1`] = `\n' +
    '"label = \\`hello\\`;\\\\path \\${text}\n"quoted""\n`;\n');
  assert.equal(run(false, value).matched, 1);
  const failed = run(false, 'label = `hello\\');
  assert.equal(failed.unmatched, 1);
  assert.match(failed.errors[0].message, /Snapshot mismatch/);
  assert.equal(read(), saved);
  assert.equal(run(true, 'new').updated, 1);
  assert.equal(run(false, 'new').matched, 1);
});

test('inline snapshots de-indent only surrounding source indentation and defer every failure', (t) => {
  const { file, open } = fixture(t);
  const { expect, errors, finish } = open(true);
  expect([undefined, null, -0, NaN, 5n]).toMatchInlineSnapshot(`
    [
      undefined,
      null,
      -0,
      NaN,
      5n,
    ]
  `);
  expect('first\nsecond').toMatchInlineSnapshot('\n"first\nsecond"\n');
  expect('a').toMatchInlineSnapshot('a');
  expect('a').toMatchInlineSnapshot(' "a" ');
  expect('a').toMatchInlineSnapshot();
  expect('').toMatchInlineSnapshot('""');
  assert.throws(() => expect(4).not.toMatchSnapshot(), /\.not/);
  assert.throws(() => expect(4).toMatchInlineSnapshot(4), /string/);
  assert.equal(errors.length, 3);
  assert.match(errors[2].message, /Missing inline snapshot/);
  assert.deepEqual(finish(), { matched: 3, added: 0, updated: 0, unmatched: 3 });
  assert.equal(fs.existsSync(file), false);
});

test('hints have independent counters, inline checks advance numbering and keys sort naturally', (t) => {
  const { open, read } = fixture(t);
  const { expect, finish } = open(true);
  expect('ok').toMatchInlineSnapshot('"ok"');
  expect(42).toMatchSnapshot('z');
  expect(21).toMatchSnapshot('a');
  for (let n = 2; n <= 10; n++) expect(n).toMatchSnapshot();
  assert.equal(finish().added, 11);
  const keys = [...read().matchAll(/exports\[`suite test([^`]+)`\]/g)].map((match) => match[1]);
  assert.deepEqual(keys, [' 2', ' 3', ' 4', ' 5', ' 6', ' 7', ' 8', ' 9', ' 10', ': a 1', ': z 1']);
});

test('obsolete entries prevent writes except for skipped and todo tests, including hints', (t) => {
  const { file, open, read } = fixture(t);
  const source = header + 'exports[`suite test: detail 1`] = `1`;\n\nexports[`later 1`] = `2`;\n';
  fs.writeFileSync(file, source);
  const { expect, finish } = open(true);
  expect.setState({ currentTestName: 'new test' });
  expect(3).toMatchSnapshot();
  assert.throws(() => finish([{ name: 'suite', status: 'skipped' }]), /Obsolete snapshots: suite test: detail 1, later 1/);
  assert.throws(() => finish([
    { name: 'suite test', status: 'skipped' },
    { name: 'suite test: detail', status: 'passed' },
    { name: 'later', status: 'todo' },
  ]), /Obsolete snapshots: suite test: detail 1/);
  assert.equal(read(), source);
  assert.equal(finish([{ name: 'suite test', status: 'skipped' }, { name: 'later', status: 'todo' }]).added, 1);
  assert.ok(read().includes('exports[`suite test: detail 1`] = `1`;'));
});

test('replacing a stored snapshot with an inline check leaves the stored key obsolete', (t) => {
  const { file, open } = fixture(t);
  fs.writeFileSync(file, header + 'exports[`suite test 1`] = `1`;\n');
  const { expect, finish } = open();
  expect(1).toMatchInlineSnapshot('1');
  assert.throws(finish, /Obsolete snapshots: suite test 1/);
});

test('invalid headers, executable input, duplicate keys and broken escapes are rejected without writes', (t) => {
  const { file, open, read } = fixture(t);
  const entry = 'exports[`test 1`] = `"ok"`;\n';
  const marker = file + '.executed';
  const expression = 'require("node:fs").writeFileSync(' + JSON.stringify(marker) + ', "bad")';
  for (const source of [
    entry, header.replace('v1', 'v2') + entry, header + entry + entry,
    header + entry + expression, header + 'exports[`test 1`] = `${' + expression + '}`;',
    header + 'exports[`test 1`] = `\\q`;', header + 'exports[`test 1`] = `unterminated',
  ]) {
    fs.writeFileSync(file, source);
    assert.throws(() => open(true), /snapshot/i);
    assert.equal(fs.existsSync(marker), false);
    assert.equal(read(), source);
  }
});

test('custom serializers are newest first, support both APIs and stay file-local', (t) => {
  const { open } = fixture(t);
  const { expect, addSerializer, errors, finish } = open();
  addSerializer({ test: (v) => !!v?.tag, print: (v, print) => 'tag ' + print(v.tag) });
  addSerializer({
    test: (v) => v?.tag === 'outer',
    serialize: (v, config, indent, depth, refs, printer) =>
      'outer ' + printer(v.item, config, indent, depth, refs),
  });
  const item = { tag: 'inner' };
  expect({ tag: 'outer', item }).toMatchInlineSnapshot('outer tag "inner"');
  assert.deepEqual(errors, []);
  assert.equal(finish().matched, 1);
  const other = open();
  other.expect(item).toMatchInlineSnapshot('tag "inner"');
  assert.equal(other.finish().unmatched, 1);
  assert.throws(() => addSerializer({}), /serializer/);
});

test('property matchers must pass before masking and preserve unchecked fields', (t) => {
  const { open } = fixture(t);
  const { expect, errors, finish } = open();
  const properties = { nested: { id: expect.any(Number) } };
  const expected = '\n{\n  "nested": {\n    "id": Any<Number>,\n    "label": "ok",\n  },\n}\n';
  expect({ nested: { id: 2, label: 'ok' } }).toMatchInlineSnapshot(properties, expected);
  expect({ nested: { id: '2', label: 'ok' } }).toMatchInlineSnapshot(properties, expected);
  expect({ nested: { id: 2, label: 'bad' } }).toMatchInlineSnapshot(properties, expected);
  assert.equal(finish().matched, 1);
  assert.match(errors[0].message, /properties/);
  assert.match(errors[1].message, /mismatch/);
});

test('error snapshots support functions, error causes and rejected promises', async (t) => {
  const { open, read } = fixture(t);
  const { expect, errors, finish } = open(true);
  const fail = () => { throw new Error('oops', { cause: new Error('why') }); };
  expect(fail).toThrowErrorMatchingInlineSnapshot('\n"oops\nCause: why"\n');
  await expect(Promise.reject(new Error('no'))).rejects.toThrowErrorMatchingSnapshot('error');
  assert.throws(() => expect(() => {}).toThrowErrorMatchingSnapshot(), /did not throw/);
  assert.deepEqual(errors, []);
  assert.deepEqual(finish(), { matched: 1, added: 1, updated: 0, unmatched: 0 });
  assert.equal(read(), header + 'exports[`suite test: error 1`] = `"no"`;\n');
});
