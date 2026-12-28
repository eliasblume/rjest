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
  function suite(name = 'example.test.js', mapper = {}) {
    return createModules({
      config: { root_dir: root, module_name_mapper: mapper },
      entry: path.join(root, name),
      code: '',
      transform: (file) => fs.readFileSync(file, 'utf8'),
      jest: {},
      globals: {},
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
