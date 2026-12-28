'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createModules } = require('../src/modules.cjs');

function project(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rjest-resolve-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function write(name, source) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
    return file;
  }
  function suite(name = 'example.test.js', mapper = {}, options = {}) {
    return createModules({
      config: { root_dir: root, module_name_mapper: mapper },
      entry: path.join(root, name),
      code: '',
      transform: (file) => fs.readFileSync(file, 'utf8'),
      jest: {},
      globals: {},
      ...options,
    });
  }
  return { write, suite };
}

test('typed directory imports respect sibling files, package main and native indexes', (t) => {
  const { write, suite } = project(t);
  const index = write('typed/index.ts', 'module.exports = 1');
  write('typed/index.tsx', 'module.exports = 2');
  write('sibling.ts', 'module.exports = 3');
  write('sibling/index.ts', 'module.exports = 4');
  write('override/index.ts', 'module.exports = 5');
  write('override/package.json', '{"main":"main.js"}');
  write('override/main.js', 'module.exports = 6');
  write('native/index.ts', 'module.exports = 7');
  write('native/index.js', 'module.exports = 8');
  write('sidecar/index.ts', 'module.exports = 8');
  write('sidecar.json', '9');
  const first = suite();
  assert.equal(first.require.resolve('./typed'), index);
  assert.equal(first.require('./typed'), 1);
  assert.equal(first.require('./sibling'), 3);
  assert.equal(first.require('./override'), 6);
  assert.equal(first.require('./native'), 8);
  assert.equal(first.require('./sidecar'), 9);
  write('typed/index.js', 'module.exports = 10');
  first.jest.resetModules();
  assert.equal(first.require('./typed'), 10);
  assert.equal(suite().require('./typed'), 10);
});

test('warm package paths preserve mock precedence, aliases and nested dependencies', (t) => {
  const { write, suite } = project(t);
  write('node_modules/item/index.js', 'module.exports = "root"');
  write('nested/node_modules/item/index.js', 'module.exports = "nested"');
  write('replacement.ts', 'module.exports = "alias"');
  assert.equal(suite().require('item'), 'root');
  const second = suite();
  second.jest.mock('item', () => 'mock');
  assert.equal(second.require('item'), 'mock');
  assert.equal(second.jest.requireActual('item'), 'root');
  assert.equal(suite('nested/other.test.js').require('item'), 'nested');
  assert.equal(suite('alias.test.js', { '^item$': './replacement' }).require('item'), 'alias');
  assert.equal(suite().require('item'), 'root');
});

test('warm local modules get fresh exports and see equal-length edits', (t) => {
  const { write, suite } = project(t);
  const file = write('shared/index.ts', 'module.exports = { value: 1 }');
  const original = fs.statSync(file);
  suite().require('./shared').value = 9;
  assert.equal(suite().require('./shared').value, 1);
  write('shared/index.ts', 'module.exports = { value: 2 }');
  fs.utimesSync(file, original.atime, original.mtime);
  assert.equal(suite().require('./shared').value, 2);
});

test('mapper misses are scoped to ordered rules and mapped paths stay live', (t) => {
  const { write, suite } = project(t);
  write('input.ts', 'module.exports = 1');
  write('one.ts', 'module.exports = 2');
  write('two.ts', 'module.exports = 3');
  const other = { '^unused$': './one' };
  const exact = { '^\\./input$': ['./missing', './one'] };
  const broad = { '^\\./(.*)$': './two' };
  assert.equal(suite(undefined, other).require('./input'), 1);
  assert.equal(suite(undefined, { ...exact, ...broad }).require('./input'), 2);
  assert.equal(suite(undefined, { ...broad, ...exact }).require('./input'), 3);
  assert.equal(suite(undefined, exact).require('./input'), 2);
  write('missing.ts', 'module.exports = 4');
  assert.equal(suite(undefined, exact).require('./input'), 4);
  assert.equal(suite(undefined, other).require('./input'), 1);
});

test('a lossy UTF-8 conversion cannot hide a change from the transformer', (t) => {
  const { write, suite } = project(t);
  const file = write('value.ts', 'module.exports = "\uFFFD"');
  assert.equal(suite().require('./value'), '\uFFFD');
  fs.writeFileSync(file, Buffer.concat([
    Buffer.from('module.exports = "'), Buffer.from([0xff]), Buffer.from('"'),
  ]));
  const next = createModules({
    config: { root_dir: path.dirname(file) },
    entry: path.join(path.dirname(file), 'next.test.js'),
    code: '',
    jest: {},
    globals: {},
    transform: () => { throw new Error('invalid source'); },
  });
  assert.throws(() => next.require('./value'), /invalid source/);
});

test('switching import modes reuses compatible functions and checks both after edits', (t) => {
  const { write, suite } = project(t);
  write('shared.ts', 'export const value = 1');
  const calls = [];
  function run(lazyImports, value) {
    const current = suite(undefined, {}, {
      lazyImports,
      transform: () => {
        calls.push(lazyImports);
        return 'module.exports = ' + JSON.stringify({ lazyImports, value });
      },
    });
    assert.deepEqual(current.require('./shared'), { lazyImports, value });
  }
  for (const mode of [false, true, false, true]) run(mode, 1);
  assert.deepEqual(calls, [false, true]);
  write('shared.ts', 'export const value = 2');
  for (const mode of [true, false, true, false]) run(mode, 2);
  assert.deepEqual(calls, [false, true, true, false]);
});

test('isolated graphs use eager code even if the outer cache is deferred', async (t) => {
  const { write, suite } = project(t);
  const file = write('value.ts', 'export const value = 1');
  const modes = [];
  const current = suite(undefined, {}, {
    lazyImports: true,
    transform(name, source, eager) {
      assert.equal(name, file);
      modes.push(Boolean(eager));
      return 'module.exports = ' + Boolean(eager);
    },
  });
  assert.equal(current.require('./value'), false);
  current.jest.isolateModules(() => assert.equal(current.require('./value'), true));
  await current.jest.isolateModulesAsync(async () => {
    await Promise.resolve();
    assert.equal(current.require('./value'), true);
  });
  assert.equal(current.require('./value'), false);
  current.jest.resetModules();
  assert.equal(current.require('./value'), true);
  assert.deepEqual(modes, [false, true]);
});

test('bound star imports keep live getters and load remaining exports on demand', (t) => {
  const { write, suite } = project(t);
  write('state.ts', 'module.exports = []');
  write('a.ts', "require('./state').push('a'); exports.name = 'a'; exports.default = 42");
  write('b.ts', "require('./state').push('b'); exports.name = 'b'; exports.count = 2");
  write('index.ts', "require.__rjestStar(module, ['./a', './b'])");
  const { require: load } = suite(undefined, {}, { lazyImports: true });
  const state = load('./state');
  const values = load.__rjestImport('./index');
  assert.equal(values.__esModule, true);
  assert.deepEqual(state, []);
  assert.equal(values.name, 'a');
  assert.deepEqual(state, ['a']);
  load('./a').name = 'updated';
  assert.equal(values.name, 'updated');
  assert.equal('count' in values, true);
  assert.equal(values.count, 2);
  assert.deepEqual(state, ['a', 'b']);
  assert.equal(values.name, 'updated');
  assert.deepEqual(Object.keys(values), ['name', 'count']);
  assert.equal(values.default, undefined);
  assert.equal(Object.getOwnPropertyDescriptor(values, 'name').configurable, true);
  assert.equal(load('./index'), values);
});

test('enumeration, explicit requires and mocks complete a deferred namespace', (t) => {
  const { write, suite } = project(t);
  write('first.ts', "exports.a = 1");
  write('last.ts', "throw new Error('not mocked')");
  write('barrel.ts', "require.__rjestStar(module, ['./first', './last'])");
  for (const complete of [
    (values, load) => load('./barrel'),
    (values, load, jest) => jest.requireActual('./barrel'),
    values => Object.keys(values),
    values => Object.freeze(values),
    values => Object.getOwnPropertyDescriptor(values, 'b'),
  ]) {
    let calls = 0;
    const { require: load, jest } = suite(undefined, {}, { lazyImports: true });
    jest.mock('./last', () => { calls++; return { b: 2 }; });
    const values = load.__rjestImport('./barrel');
    assert.equal(values.a, 1);
    assert.equal(calls, 0);
    complete(values, load, jest);
    assert.equal(calls, 1);
    assert.equal(values.b, 2);
  }
  const current = suite(undefined, {}, { lazyImports: true });
  assert.throws(() => current.require('./barrel'), /not mocked/);
});

test('star cycles do not recursively initialize a module or hide later names', (t) => {
  const { write, suite } = project(t);
  write('a.ts', "require.__rjestStar(module, ['./b', './one'])");
  write('b.ts', "require.__rjestStar(module, ['./a', './two'])");
  write('one.ts', 'exports.one = 1');
  write('two.ts', 'exports.two = 2');
  const { require: load } = suite(undefined, {}, { lazyImports: true });
  const values = load.__rjestImport('./a');
  assert.deepEqual({ ...values }, { two: 2, one: 1 });
});

test('preloaded code is lazy, respects mocks and is rechecked on require', (t) => {
  const { write, suite } = project(t);
  const contents = 'export const value = 1';
  const file = write('value.ts', contents);
  const unused = write('unused.ts', 'throw Error()');
  const seen = [];
  const misses = [];
  const opts = {
    preload: [
      [file, contents, 'module.exports = { value: 1 }'],
      [unused, 'throw Error()', 'throw Error()'],
    ],
    onDependency: (id) => seen.push(id),
    transform(id) {
      misses.push(id);
      return fs.readFileSync(id, 'utf8');
    },
  };
  const first = suite(undefined, {}, opts);
  first.jest.mock('./value', () => 'mock');
  assert.equal(first.require('./value'), 'mock');
  assert.deepEqual(seen, []);
  first.jest.requireActual('./value').value = 7;
  assert.deepEqual(seen, [file]);
  assert.equal(suite(undefined, {}, opts).require('./value').value, 1);
  assert.deepEqual(misses, []);
  const next = suite(undefined, {}, opts);
  write('value.ts', 'module.exports = { value: 2 }');
  assert.equal(next.require('./value').value, 2);
  assert.deepEqual(misses, [file]);
});

function enableFileCache(t) {
  const prev = process.env.RJEST_EXPERIMENTAL_FILE_CACHE;
  process.env.RJEST_EXPERIMENTAL_FILE_CACHE = '1';
  t.after(() => {
    if (prev === undefined) delete process.env.RJEST_EXPERIMENTAL_FILE_CACHE;
    else process.env.RJEST_EXPERIMENTAL_FILE_CACHE = prev;
  });
}

test('stable metadata skips reads until a status change or reset', (t) => {
  enableFileCache(t);
  const { write } = project(t);
  const file = write('value.ts', 'module.exports = { n: 1 }');
  // Load a private copy with a controlled file clock, without waiting for a
  // real timestamp to age or depending on the host filesystem's resolution.
  const id = require.resolve('../src/modules.cjs');
  const saved = require.cache[id];
  const { statSync, readFileSync, readdirSync } = fs;
  const dir = path.dirname(file);
  let directoryTime = 1n;
  let listings = 0;
  let ctimeNs = 1n;
  let reads = 0;
  let create;
  try {
    fs.statSync = (name, opts) => {
      if (opts?.bigint && name === file) {
        return { dev: 1n, ino: 2n, size: 25n, ctimeNs, mtimeNs: 1n, isFile: () => true };
      }
      if (opts?.bigint && name === dir) {
        if (!directoryTime) throw new Error('stat unavailable');
        return { dev: 1n, ino: 3n, size: 8n, ctimeNs: directoryTime, mtimeNs: 1n, isDirectory: () => true };
      }
      return statSync(name, opts);
    };
    fs.readdirSync = (name, ...args) => {
      if (name === dir) listings++;
      return readdirSync(name, ...args);
    };
    fs.readFileSync = (name, ...args) => {
      if (name === file) reads++;
      return readFileSync(name, ...args);
    };
    delete require.cache[id];
    create = require(id).createModules;
  } finally {
    require.cache[id] = saved;
    fs.readdirSync = readdirSync;
    fs.readFileSync = readFileSync;
    fs.statSync = statSync;
  }
  const suite = () => create({
    config: { root_dir: path.dirname(file) },
    entry: path.join(path.dirname(file), 'example.test.js'),
    code: '', jest: {}, globals: {},
    transform: (name) => readFileSync(name, 'utf8'),
  });
  suite().require('./value').n = 9;
  assert.equal(suite().require('./value').n, 1);
  assert.equal(reads, 1);
  write('value.ts', 'module.exports = { n: 2 }');
  ctimeNs++;
  const last = suite();
  assert.equal(last.require('./value').n, 2);
  assert.equal(reads, 2);
  assert.equal(listings, 1);
  last.jest.resetModules();
  assert.equal(last.require('./value').n, 2);
  assert.equal(reads, 3);
  assert.equal(listings, 2);
  const js = write('value.js', 'module.exports = { n: 3 }');
  directoryTime++;
  assert.equal(suite().require('./value').n, 3);
  assert.equal(listings, 3);
  fs.unlinkSync(js);
  directoryTime++;
  assert.equal(suite().require('./value').n, 2);
  assert.equal(listings, 4);
  directoryTime = 0n;
  assert.equal(suite().require('./value').n, 2);
  assert.equal(listings, 5);
});

test('the file cache notices edits, atomic replacement and removal', (t) => {
  enableFileCache(t);
  const { write, suite } = project(t);
  const file = write('local.ts', 'module.exports = 1');
  const date = new Date(1600000000000);
  fs.utimesSync(file, date, date);
  assert.equal(suite().require('./local'), 1);
  write('local.ts', 'module.exports = 2');
  fs.utimesSync(file, date, date);
  assert.equal(suite().require('./local'), 2);
  const replacement = write('replacement.ts', 'module.exports = 3');
  fs.utimesSync(replacement, date, date);
  fs.renameSync(replacement, file);
  const last = suite();
  assert.equal(last.require('./local'), 3);
  fs.unlinkSync(file);
  last.jest.resetModules();
  assert.throws(() => last.require('./local'), { code: 'MODULE_NOT_FOUND' });
});
