'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const createMocker = require('../crates/rjest-runtime/src/mocks.cjs');

test('spies restore virtual methods through a proxy setter', () => {
  const mocks = createMocker(globalThis);
  const original = () => 'original';
  let method = original;
  const proxy = new Proxy({}, {
    getOwnPropertyDescriptor: () => ({ configurable: true, writable: true }),
    get: () => method,
    set(target, name, value) { method = value; return true; },
  });
  const spy = mocks.spyOn(proxy, 'read').mockReturnValueOnce('once');
  assert.equal(proxy.read(), 'once');
  assert.equal(proxy.read(), 'original');
  spy.mockRestore();
  assert.equal(proxy.read, original);
  mocks.spyOn(proxy, 'read').mockReturnValue('temporary');
  mocks.restoreAllMocks();
  assert.equal(proxy.read, original);
});

test('one-time implementations and values share a queue, including promise results', async () => {
  class LocalPromise extends Promise {}
  const { fn } = createMocker({ Promise: LocalPromise });
  const error = new Error('rejected');
  const mock = fn((a, b) => a + b)
    .mockReturnValueOnce(1)
    .mockImplementationOnce((a) => a * 2)
    .mockResolvedValueOnce('ok')
    .mockRejectedValueOnce(error)
    .mockReturnValueOnce(undefined);
  assert.equal(mock.length, 2);
  assert.equal(mock(), 1);
  assert.equal(mock(3), 6);
  const resolved = mock();
  assert.ok(resolved instanceof LocalPromise);
  assert.equal(await resolved, 'ok');
  const rejected = mock();
  await assert.rejects(rejected, error);
  assert.deepEqual(mock.mock.results[3], { type: 'return', value: rejected });
  assert.equal(mock(), undefined);
  assert.equal(mock(1, 2), 3);
  assert.equal(mock.mockReturnValue(4)(), 4);
  assert.equal(await mock.mockResolvedValue(5)(), 5);
  await assert.rejects(mock.mockRejectedValue(error)(), error);
});

test('calls reserve results in invocation order, including recursion and throws', () => {
  const { fn } = createMocker(globalThis);
  const error = new Error('nested');
  const other = fn();
  const mock = fn((depth) => {
    assert.deepEqual(mock.mock.results.at(-1), { type: 'incomplete', value: undefined });
    if (!depth) throw error;
    other();
    assert.throws(() => mock(0), error);
    return depth;
  });
  assert.equal(mock.mock.lastCall, undefined);
  assert.equal(mock(1), 1);
  assert.deepEqual(mock.mock.calls, [[1], [0]]);
  assert.equal(mock.mock.lastCall, mock.mock.calls[1]);
  assert.deepEqual(mock.mock.invocationCallOrder, [1, 3]);
  assert.deepEqual(other.mock.invocationCallOrder, [2]);
  assert.deepEqual(mock.mock.results, [
    { type: 'return', value: 1 },
    { type: 'throw', value: error },
  ]);
  const old = mock.mock;
  mock.mockImplementation(() => mock.mockClear())();
  assert.equal(old.results[2].value, mock);
  assert.deepEqual(mock.mock.results, []);
});

test('mock identity, names, contexts, constructor instances and reset', () => {
  const m = createMocker(globalThis);
  const impl = function (value) { this.value = value; };
  const mock = m.fn(impl).mockName('Box');
  assert.equal(mock._isMockFunction, true);
  assert.equal(m.isMockFunction(mock), true);
  assert.equal(m.isMockFunction(null), false);
  assert.equal(m.isMockFunction(impl), false);
  assert.equal(m.mocked(mock), mock);
  assert.equal(mock.getMockName(), 'Box');
  assert.equal(mock.getMockImplementation(), impl);
  const box = new mock(3);
  assert.equal(box.value, 3);
  const receiver = {};
  assert.equal(mock.mockReturnThis().call(receiver), receiver);
  assert.equal(mock(), undefined);
  assert.deepEqual(mock.mock.contexts, [box, receiver, undefined]);
  assert.deepEqual(mock.mock.instances, [box, receiver, undefined]);
  const old = mock.mock;
  assert.equal(mock.mockReturnValueOnce(42).mockClear(), mock);
  assert.notEqual(mock.mock, old);
  assert.equal(mock.mock.lastCall, undefined);
  assert.equal(mock(), 42);
  assert.equal(mock.mockReturnValueOnce(1).mockReset(), mock);
  assert.equal(mock.getMockName(), 'jest.fn()');
  assert.equal(mock.getMockImplementation(), undefined);
  assert.equal(mock.call(receiver), undefined);
  mock.mockReturnValue(4).mockRestore();
  assert.equal(mock(), undefined);
});

test('temporary implementations isolate pending calls and unwind on failure', async () => {
  const mock = createMocker(globalThis).fn(() => 'default').mockReturnValueOnce('queued');
  await mock.withImplementation(() => 'outer', async () => {
    await Promise.resolve();
    assert.equal(mock(), 'outer');
    mock.withImplementation(() => 'inner', () => assert.equal(mock(), 'inner'));
    assert.equal(mock(), 'outer');
    mock.mockReturnValueOnce('unused');
  });
  assert.equal(mock(), 'queued');
  assert.throws(() => mock.withImplementation(() => 1, () => { throw new Error('sync'); }), /sync/);
  await assert.rejects(mock.withImplementation(() => 2, async () => { throw new Error('async'); }), /async/);
  assert.equal(mock(), 'default');
});

test('spies call through with the actual receiver and restore inherited and live methods', () => {
  const m = createMocker(globalThis);
  const parent = { read() { return this.value; } };
  const child = Object.create(parent);
  const spy = m.spyOn(child, 'read');
  assert.equal(m.spyOn(child, 'read'), spy);
  assert.equal(child.read.call({ value: 7 }), 7);
  assert.equal(spy.mockReturnValueOnce(8)(), 8);
  spy.mockRestore();
  assert.equal(spy.mock.calls.length, 0);
  assert.equal(Object.hasOwn(child, 'read'), false);
  assert.equal(child.read, parent.read);
  const live = { get run() { return parent.read; } };
  const saved = Object.getOwnPropertyDescriptor(live, 'run');
  m.spyOn(live, 'run').mockReturnValue('mocked');
  assert.equal(live.run(), 'mocked');
  m.restoreAllMocks();
  assert.deepEqual(Object.getOwnPropertyDescriptor(live, 'run'), saved);
});

test('getter and setter spies restore independently, including inherited accessors', () => {
  const m = createMocker(globalThis);
  const parent = {
    get count() { return this.value; },
    set count(next) { this.value = next; },
  };
  const child = Object.create(parent);
  const get = m.spyOn(child, 'count', 'get');
  const set = m.spyOn(child, 'count', 'set');
  child.count = 4;
  assert.equal(child.count, 4);
  assert.equal(get.mock.contexts[0], child);
  assert.deepEqual(set.mock.calls, [[4]]);
  get.mockReturnValue(9);
  assert.equal(child.count, 9);
  get.mockRestore();
  assert.equal(child.count, 4);
  const next = m.spyOn(child, 'count', 'get').mockReturnValue(8);
  get.mockRestore();
  assert.equal(child.count, 8);
  if (Symbol.dispose) next[Symbol.dispose]();
  else next.mockRestore();
  child.count = 6;
  assert.deepEqual(set.mock.lastCall, [6]);
  m.restoreAllMocks();
  assert.equal(Object.hasOwn(child, 'count'), false);
  assert.equal(child.count, 6);
});

test('property replacements reuse handles and restore original values and ownership', () => {
  const m = createMocker(globalThis);
  const key = Symbol('value');
  const object = Object.create({ inherited: 2 });
  Object.defineProperty(object, key, { configurable: true, writable: true, value: 1 });
  const saved = Object.getOwnPropertyDescriptor(object, key);
  const handle = m.replaceProperty(object, key, 3);
  assert.equal(handle.replaceValue(4), handle);
  assert.equal(object[key], 4);
  assert.equal(m.replaceProperty(object, key, 5), handle);
  assert.equal(object[key], 5);
  handle.restore();
  assert.deepEqual(Object.getOwnPropertyDescriptor(object, key), saved);
  m.replaceProperty(object, 'inherited', 8);
  assert.equal(object.inherited, 8);
  m.restoreAllMocks();
  assert.equal(Object.hasOwn(object, 'inherited'), false);
});

test('invalid targets fail without changing properties or leaving failed patches behind', () => {
  const m = createMocker(globalThis);
  const object = { run() {}, value: 1, get read() { return 1; }, set write(v) {} };
  Object.defineProperty(object, 'fixed', { get: () => 1 });
  Object.defineProperty(object, 'readonly', { value: () => 1, configurable: true });
  const saved = Object.getOwnPropertyDescriptors(object);
  assert.throws(() => m.spyOn(null, 'run'), /primitive/);
  assert.throws(() => m.spyOn(object), /property name/);
  assert.throws(() => m.spyOn(object, 'missing'), /does not exist/);
  assert.throws(() => m.spyOn(object, 'value'), /not a function/);
  assert.throws(() => m.spyOn(object, 'read', 'set'), /access type set/);
  assert.throws(() => m.spyOn(object, 'fixed', 'get'), /configurable/);
  assert.throws(() => m.spyOn(object, 'readonly'), TypeError);
  assert.throws(() => m.replaceProperty(object, 'missing', 0), /does not exist/);
  assert.throws(() => m.replaceProperty(object, 'fixed', 0), /configurable/);
  assert.throws(() => m.replaceProperty(object, 'read', 0), /getter/);
  assert.throws(() => m.replaceProperty(object, 'write', 0), /setter/);
  assert.throws(() => m.replaceProperty(object, 'run', 0), /function/);
  m.restoreAllMocks();
  assert.deepEqual(Object.getOwnPropertyDescriptors(object), saved);
});

test('bulk operations are scoped and distinguish call state, behavior and restoration', () => {
  const m = createMocker(globalThis);
  const other = createMocker(globalThis).fn(() => 10);
  const object = { run: () => 1, enabled: false };
  const plain = m.fn(() => 2);
  const spy = m.spyOn(object, 'run').mockReturnValue(3);
  m.replaceProperty(object, 'enabled', true);
  other();
  plain();
  object.run();
  m.clearAllMocks();
  assert.equal(plain.mock.calls.length, 0);
  assert.equal(spy.mock.calls.length, 0);
  assert.equal(plain(), 2);
  assert.equal(object.run(), 3);
  m.resetAllMocks();
  assert.equal(spy.mock.calls.length, 0);
  assert.equal(plain(), undefined);
  assert.equal(object.run(), undefined);
  assert.equal(object.enabled, true);
  plain.mockReturnValue(4);
  m.restoreAllMocks();
  assert.equal(object.run(), 1);
  assert.equal(object.enabled, false);
  assert.equal(plain(), 4);
  assert.equal(other.mock.calls.length, 1);
  assert.equal(other(), 10);
});

test('automatic mocks preserve cycles, aliases and exports without invoking ordinary getters', () => {
  const m = createMocker(globalThis);
  const source = {
    task: async function task(x) { return x; },
    nested: { value: 5, items: [1, 2], get fail() { throw new Error('unexpected getter'); } },
  };
  source.self = source;
  source.alias = source.nested;
  source.nested.parent = source;
  Object.setPrototypeOf(source.nested, { fail() {} });
  const copy = m.mockExports({ __esModule: true, get default() { return source; } });
  const mock = copy.default;
  assert.equal(copy.__esModule, true);
  assert.notEqual(mock, source);
  assert.equal(mock.self, mock);
  assert.equal(mock.nested.parent, mock);
  assert.equal(mock.alias, mock.nested);
  assert.equal(mock.nested.value, 5);
  assert.equal(Object.hasOwn(mock.nested, 'fail'), false);
  assert.deepEqual(mock.nested.items, []);
  assert.equal(mock.task.name, 'task');
  assert.equal(mock.task.length, 0);
  assert.equal(mock.task(), undefined);
  assert.equal(m.isMockFunction(mock.task), true);
});

test('automatic class mocks skip constructors and separate instance methods', () => {
  const m = createMocker(globalThis);
  class Parent {
    inherited() { return 1; }
  }
  class Service extends Parent {
    constructor() { throw new Error('real constructor'); }
    static create() { return new Service(); }
    read() { throw new Error('real method'); }
  }
  Service.self = Service;
  const Mock = m.mockExports(Service);
  assert.equal(Mock.name, 'Service');
  assert.equal(Mock.self, Mock);
  assert.equal(Mock.create(), undefined);
  assert.equal(Mock.prototype.constructor, Mock);
  const first = new Mock('a');
  const second = new Mock('b');
  assert.ok(first instanceof Mock);
  assert.deepEqual(Mock.mock.instances, [first, second]);
  assert.equal(first.inherited(), undefined);
  assert.notEqual(first.read, second.read);
  Mock.prototype.read.mockReturnValue(7);
  first.read.mockReturnValueOnce(1);
  assert.equal(first.read(), 1);
  assert.equal(second.read.mock.calls.length, 0);
  assert.equal(second.read(), 7);
  assert.equal(Mock.prototype.read.mock.contexts[0], second);
});
