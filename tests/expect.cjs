'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const createExpect = require('../crates/rjest-runtime/src/expect.cjs');

test('matcher validation is independent of spies on built-in collections', () => {
  const expect = createExpect();
  const has = Set.prototype.has;
  try {
    Set.prototype.has = () => true;
    expect(3).toBe(3);
    Set.prototype.has = () => false;
    assert.throws(() => expect(null).toBeNull(1), /takes no arguments/);
  } finally {
    Set.prototype.has = has;
  }
});

test('identity, truthiness and numeric matchers avoid coercion', () => {
  const expect = createExpect();
  expect(NaN).toBe(NaN);
  expect(-0).not.toBe(0);
  expect(null).toBeNull();
  expect(null).toBeDefined();
  expect().toBeUndefined();
  expect([]).toBeTruthy();
  expect('').toBeFalsy();
  expect(NaN).toBeNaN();
  expect('NaN').not.toBeNaN();
  expect(2n).toBeGreaterThan(1);
  expect(2n).toBeGreaterThanOrEqual(2n);
  expect(0).toBeLessThan(1n);
  expect(0).toBeLessThanOrEqual(0);
  expect(0.1 + 0.2).toBeCloseTo(0.3, 10);
  expect(0).not.toBeCloseTo(0.005);
  expect(Infinity).toBeCloseTo(Infinity);
  expect(-Infinity).not.toBeCloseTo(Infinity);
  expect(NaN).not.toBeCloseTo(NaN);
  expect(new TypeError()).toBeInstanceOf(Error);
  assert.throws(() => expect({}).toBe({}), /toBe/);
  assert.throws(() => expect(1).not.toBe(1), /not.toBe/);
});

test('loose and strict equality distinguish absent properties, holes and classes', () => {
  const expect = createExpect();
  const sym = Symbol();
  class Box { constructor(x) { this.x = x; } }
  for (const [a, b] of [
    [{ x: undefined }, {}], [{ [sym]: undefined }, {}],
    [[], [undefined]], [[, 2], [undefined, 2]], [new Array(3), []],
    [new Box(1), { x: 1 }],
  ]) {
    expect(a).toEqual(b);
    expect(b).toEqual(a);
    expect(a).not.toStrictEqual(b);
    expect(b).not.toStrictEqual(a);
  }
  expect(new Box(1)).toStrictEqual(new Box(1));
  expect({ [sym]: 1 }).not.toEqual({});
  expect({ a: 1, b: 2 }).toStrictEqual({ b: 2, a: 1 });
  expect(Object.defineProperty({}, 'hidden', { value: 1 })).toStrictEqual({});
  expect({ a: -0 }).not.toEqual({ a: 0 });
  expect({ a: NaN }).toEqual({ a: NaN });
});

test('cycles pair by ancestor and shared siblings are compared independently', () => {
  const expect = createExpect();
  const a = { x: 1 }, b = { x: 1 }, c = { x: 1, self: a };
  a.self = a;
  b.self = b;
  expect(a).toStrictEqual(b);
  expect(b).not.toEqual(c);
  expect(c).not.toEqual(b);
  expect([a, a]).toStrictEqual([a, b]);
  const subset = {};
  subset.self = subset;
  expect(a).toMatchObject(subset);
  expect(c).not.toMatchObject(subset);
  assert.throws(() => expect(a).toEqual({}), /Circular/);
});

test('unordered collections compare structural keys and use each entry once', () => {
  const expect = createExpect();
  const a = new Map([[{ id: 1 }, new Set([1, 2])], [2, undefined]]);
  const b = new Map([[2, undefined], [{ id: 1 }, new Set([2, 1])]]);
  a.set(a, a);
  b.set(b, b);
  expect(a).toStrictEqual(b);
  b.delete(2);
  b.set(3, undefined);
  expect(a).not.toEqual(b);
  expect(new Set([{ a: 1 }, { a: 1 }])).not.toEqual(new Set([{ a: 1 }, { a: 2 }]));
  expect(new Set([1, 2])).toEqual(new Set([expect.any(Number), 1]));
  expect(new Map([[{}, 2], [{}, 1]])).toEqual(new Map([[{}, 1], [{}, 2]]));
  expect(new Set([1])).not.toEqual(new Set(['1']));
});

test('built-in values compare by content, including objects from another realm', () => {
  const expect = createExpect();
  const foreign = vm.runInNewContext('({ d: new Date(42), e: new Error("x"), r: /ok/gi, m: new Map([[1, 2]]) })');
  expect(foreign).toEqual({ d: new Date(42), e: new Error('x'), r: /ok/gi, m: new Map([[1, 2]]) });
  expect(new Date(1)).not.toEqual(new Date(2));
  expect(/a/i).not.toEqual(/a/);
  expect(new Error('x')).not.toEqual(new Error('y'));
  expect(Object(1)).not.toEqual(Object(2));
  expect(new Uint8Array([0])).not.toEqual(new Uint8Array([1]));
  expect(new Uint8Array([0]).buffer).not.toStrictEqual(new Uint8Array([1]).buffer);
  expect(new URL('https://example.test/a')).not.toEqual(new URL('https://example.test/b'));
  expect(new URLSearchParams('a=1')).not.toEqual(new URLSearchParams('a=2'));
});

test('subset matches recurse into arrays, require existing fields and accept inherited fields', () => {
  const expect = createExpect();
  const received = Object.assign(Object.create({ id: 1 }), { a: [{ b: 2, c: 3 }], v: undefined });
  expect(received).toMatchObject({ id: expect.any(Number), a: [{ b: 2 }], v: undefined });
  expect(received).not.toMatchObject({ missing: undefined });
  expect(received).not.toMatchObject({ a: [] });
  expect(received).not.toMatchObject({ a: [{ b: 1 }] });
  expect(received).not.toEqual(expect.objectContaining({ a: [{ b: 2 }] }));
  expect(new Error('oops')).toMatchObject({ message: 'oops' });
});

test('nested and negated asymmetric matchers work in both directions', () => {
  const expect = createExpect();
  const sample = expect.objectContaining({
    ids: expect.arrayContaining([expect.any(Number), expect.anything()]),
    label: expect.stringMatching('^hi'),
    info: expect.not.objectContaining({ bad: true }),
    extra: expect.not.arrayContaining(['oh']),
    value: expect.closeTo(0.3),
  });
  const value = { ids: [1, null], label: 'hi!', info: {}, extra: [], value: 0.1 + 0.2 };
  expect(value).toEqual(sample);
  expect(sample).toEqual(value);
  expect(null).not.toEqual(expect.anything());
  expect([1, 2]).toEqual(expect.arrayOf(expect.any(Number)));
  expect([1, '2']).toEqual(expect.not.arrayOf(expect.any(Number)));
  expect('value').toEqual(expect.stringContaining('alu'));
  expect('value').toEqual(expect.not.stringContaining('VAL'));
  expect('value').toEqual(expect.not.stringMatching(/^[0-9]/));
  expect(Symbol()).toEqual(expect.any(Symbol));
  expect(0n).toEqual(expect.any(BigInt));
  expect(false).toEqual(expect.any(Boolean));
  expect(() => {}).toEqual(expect.any(Function));
  expect([]).toEqual(expect.any(Array));
  expect(new Date()).toEqual(expect.any(Date));
  assert.equal(expect.any(String).toAsymmetricMatcher(), 'Any<String>');
  assert.equal(expect.anything().toAsymmetricMatcher(), 'Anything');
});

test('containment, length, paths and reusable regular expressions', () => {
  const expect = createExpect();
  const key = Symbol();
  const value = [{ 'a.b': [undefined], [key]: 42 }];
  expect(value).toHaveLength(1);
  expect(value).toHaveProperty('[0]', expect.objectContaining({ [key]: 42 }));
  expect(value).toHaveProperty([0, 'a.b', 0], undefined);
  expect(value).toHaveProperty([0, key], 42);
  expect(value).not.toHaveProperty([0, 'a.b', 1], undefined);
  expect({ a: [[{ b: 'ok' }]] }).toHaveProperty('a[0][0].b', 'ok');
  expect({ '': 1 }).toHaveProperty('', 1);
  expect('abc').toContain('ab');
  expect(new Set([1])).toContain(1);
  expect([NaN]).not.toContain(NaN);
  expect([NaN]).toContainEqual(NaN);
  expect([{ n: 1 }]).not.toContain({ n: 1 });
  expect(new Set([{ n: 1 }])).toContainEqual({ n: expect.any(Number) });
  expect('abc').not.toMatch('a.c');
  const regex = /ab/g;
  const matcher = expect.stringMatching(regex);
  for (let i = 0; i < 2; i++) {
    expect('abc').toMatch(regex);
    expect('abc').toEqual(matcher);
  }
  assert.equal(regex.lastIndex, 0);
});

test('mock call arity and return positions include thrown and unfinished invocations', () => {
  const expect = createExpect();
  const fn = Object.assign(() => {}, {
    _isMockFunction: true,
    mock: {
      calls: [[1], [{ x: 2 }, undefined], []],
      results: [{ type: 'return', value: { x: 3 } }, { type: 'throw', value: 1 }, { type: 'incomplete' }],
    },
  });
  expect(fn).toHaveBeenCalled();
  expect(fn).toHaveBeenCalledTimes(3);
  expect(fn).toHaveBeenCalledWith({ x: expect.any(Number) }, undefined);
  expect(fn).not.toHaveBeenCalledWith({ x: 2 });
  expect(fn).toHaveBeenLastCalledWith();
  expect(fn).toHaveBeenNthCalledWith(1, 1);
  expect(fn).not.toHaveBeenNthCalledWith(4);
  expect(fn).toHaveReturned();
  expect(fn).toHaveReturnedTimes(1);
  expect(fn).toHaveReturnedWith({ x: 3 });
  expect(fn).toHaveNthReturnedWith(1, expect.objectContaining({ x: 3 }));
  expect(fn).not.toHaveNthReturnedWith(2, 1);
  expect(fn).not.toHaveLastReturnedWith(undefined);
  fn.mock.results[2] = { type: 'return', value: undefined };
  expect(fn).toHaveLastReturnedWith(undefined);
  assert.throws(() => expect(fn).toHaveBeenCalledTimes(4), /Received calls/);
  assert.throws(() => expect(fn).not.toHaveBeenNthCalledWith(0), TypeError);
  assert.throws(() => expect(fn).toHaveNthReturnedWith(-1, 1), TypeError);
});

test('toThrow accepts functions throwing primitives, patterns, errors and classes', () => {
  const expect = createExpect();
  const fail = () => { throw new TypeError('bad input'); };
  expect(fail).toThrow(TypeError);
  expect(fail).not.toThrow(RangeError);
  expect(fail).toThrow(/bad/);
  expect(fail).toThrow('input');
  expect(fail).toThrow(new Error('bad input'));
  expect(fail).toThrow(expect.objectContaining({ message: 'bad input' }));
  expect(() => { throw 'oops'; }).toThrow('oops');
  expect(() => { throw null; }).toThrow();
  expect(() => { throw undefined; }).toThrow();
  expect(() => {}).not.toThrow();
  assert.throws(() => expect(() => {}).toThrow(), /did not throw/);
  assert.throws(() => expect(fail).toThrow('other'), /bad input/);
});

test('promise modifiers handle thenables and factories, and cannot negate wrong settlement', async () => {
  const expect = createExpect();
  await expect(Promise.resolve(2)).resolves.not.toBe(3);
  await expect(() => Promise.resolve({ a: true })).resolves.toMatchObject({ a: true });
  await expect({ then(resolve) { resolve(4); } }).resolves.toBe(4);
  await expect(() => Promise.reject(new TypeError('bad'))).rejects.toThrow(TypeError);
  await expect(Promise.reject(new Error('oops'))).rejects.not.toThrow('bad');
  await expect(Promise.reject('bad')).rejects.toEqual('bad');
  await assert.rejects(expect(Promise.resolve(1)).rejects.not.toBe(2), /resolved instead of rejected/);
  await assert.rejects(expect(Promise.reject(1)).resolves.not.toBe(2), /rejected instead of resolved/);
  await assert.rejects(expect(Promise.resolve(1)).resolves.toBe(2), /resolves.toBe/);
  assert.throws(() => expect(1).resolves.toBe(1), /promise/);
  assert.throws(() => expect(() => 1).rejects.toThrow(), /promise/);
});

test('counts record failures, reset on extraction and keep unrelated state', () => {
  const expect = createExpect();
  expect.setState({ currentTestName: 'suite test' });
  expect.assertions(3);
  expect.hasAssertions();
  expect(1).toBe(1);
  assert.throws(() => expect(1).toBe(2));
  assert.equal(expect.getState().assertionCalls, 2);
  assert.equal(expect.getState().numPassingAsserts, 1);
  const errors = expect.extractExpectedAssertionsErrors();
  assert.equal(errors.length, 1);
  assert.match(errors[0].error.message, /3 assertions/);
  assert.equal(expect.getState().assertionCalls, 0);
  assert.equal(expect.getState().currentTestName, 'suite test');
  assert.deepEqual(expect.extractExpectedAssertionsErrors(), []);
  expect.hasAssertions();
  assert.match(expect.extractExpectedAssertionsErrors()[0].error.message, /at least one assertion/);
  expect.assertions(0);
  assert.deepEqual(expect.extractExpectedAssertionsErrors(), []);
});

test('extensions receive state and modifiers and do not leak across instances', async () => {
  const expect = createExpect();
  const other = createExpect();
  expect.setState({ currentTestName: 'suite test' });
  expect.extend({
    toHaveValue(actual, value) {
      assert.equal(this.currentTestName, 'suite test');
      return { pass: this.equals(actual.value, value), message: () => 'wrong value' };
    },
    async toBeAsync(actual) {
      assert.equal(this.isNot, true);
      assert.equal(this.promise, 'resolves');
      return { pass: actual === 1 };
    },
    toDefer() {
      this.dontThrow();
      return { pass: false, message: () => 'deferred' };
    },
    toRecord() {
      this.suppressedErrors.push(new Error('recorded'));
      return { pass: true };
    },
    toBeInvalid() { return { pass: 1 }; },
  });
  const { toHaveValue } = expect({ value: 3 });
  toHaveValue(expect.any(Number));
  expect({ value: 1 }).not.toHaveValue(2);
  expect([{ value: 3 }]).toEqual([expect.toHaveValue(3)]);
  expect({ value: 3 }).toEqual(expect.not.toHaveValue(4));
  await expect(Promise.resolve(2)).resolves.not.toBeAsync();
  assert.throws(() => expect({}).toHaveValue(1), /wrong value/);
  assert.throws(() => expect(2).toBeInvalid(), /boolean pass/);
  expect(1).toDefer();
  expect(1).toRecord();
  assert.deepEqual(expect.getState().suppressedErrors.map((e) => e.message), ['deferred', 'recorded']);
  assert.equal(other(1).toHaveValue, undefined);
  assert.equal(other.toHaveValue, undefined);
  assert.equal(other.not.toHaveValue, undefined);
  assert.deepEqual(other.getState().suppressedErrors, []);
});

test('custom equality testers apply recursively and only within one suite', () => {
  const expect = createExpect();
  expect.addEqualityTesters([function (a, b) {
    if (typeof a === 'string' && typeof b === 'string') return this.equals(a.length, b.length);
  }]);
  expect([{ a: 'ab' }]).toEqual([{ a: 'xy' }]);
  expect({ a: 'ab' }).toEqual(expect.objectContaining({ a: 'xy' }));
  createExpect()('ab').not.toEqual('xy');
});

test('invalid inputs throw, even when negated', () => {
  const expect = createExpect();
  for (const invalid of [
    () => expect(1, 2), () => expect.any(), () => expect.assertions(-1),
    () => expect.hasAssertions(1), () => expect.arrayContaining({}),
    () => expect.objectContaining(null), () => expect.stringMatching(1),
    () => expect.stringContaining(/x/), () => expect.extend({ invalid: 0 }),
    () => expect(null).not.toHaveLength(2), () => expect([]).not.toHaveLength(0.5),
    () => expect({}).not.toHaveProperty([]), () => expect({}).not.toHaveProperty(2),
    () => expect(null).not.toMatchObject({}), () => expect('').not.toMatch(3),
    () => expect('1').not.toBeGreaterThan(0), () => expect(1).not.toBeLessThan('2'),
    () => expect(1).not.toBeCloseTo('1'), () => expect(1).not.toBeCloseTo(1, '2'),
    () => expect(3).not.toContain(1), () => expect('abc').not.toContain(2),
    () => expect({}).not.toContainEqual(1), () => expect(1).not.toBeInstanceOf({}),
    () => expect(1).not.toThrow(), () => expect(() => {}).not.toThrow(1),
    () => expect(() => {}).not.toHaveBeenCalled(), () => expect({}).not.toHaveReturned(),
    () => expect(1).not.toBeFalsy(2),
  ]) assert.throws(invalid, TypeError, String(invalid));
  assert.equal(expect.getState().assertionCalls, 0);
});
