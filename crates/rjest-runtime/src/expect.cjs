'use strict';

const { inspect, types } = require('node:util');

const show = (value) => inspect(value, { depth: 8, breakLength: Infinity });
const tag = (value) => Object.prototype.toString.call(value);
const enumerable = (object, key) => Object.prototype.propertyIsEnumerable.call(object, key);
const isObject = (value) => value !== null && typeof value === 'object';
const isAsymmetric = (value) => typeof value?.asymmetricMatch === 'function';
const isPromise = (value) => typeof value?.then === 'function';

function check(ok, message) {
  if (!ok) throw new TypeError(message);
}

function keys(object) {
  const result = Object.keys(object);
  for (const key of Object.getOwnPropertySymbols(object)) {
    if (enumerable(object, key)) result.push(key);
  }
  return result;
}

// Try native lookups first. For structural keys, pair entries one-to-one.
// If two asymmetric matchers overlap, a previous pairing may need to move.
function equalEntries(a, b, same) {
  if (a.size !== b.size) return false;
  const map = types.isMap(a);
  const valuesMatch = (x, y) => !map || same(a.get(x), b.get(y));
  const matched = new Map();
  const pending = [];
  for (const x of a.keys()) {
    if (b.has(x) && valuesMatch(x, x)) matched.set(x, x);
    else pending.push(x);
  }
  function pair(x, seen) {
    for (const y of b.keys()) {
      if (seen.has(y) || !same(x, y) || !valuesMatch(x, y)) continue;
      seen.add(y);
      if (!matched.has(y) || pair(matched.get(y), seen)) {
        matched.set(y, x);
        return true;
      }
    }
    return false;
  }
  if (!pending.length) return true;
  // Equal collections built from the same sequence often have distinct
  // object keys. Try the next unpaired key before scanning from the start.
  // The general matcher can still move a pairing when matchers overlap.
  const candidates = b.keys();
  for (const x of pending) {
    let next;
    do { next = candidates.next(); } while (!next.done && matched.has(next.value));
    if (!next.done && same(x, next.value) && valuesMatch(x, next.value)) {
      matched.set(next.value, x);
    } else if (!pair(x, new Set())) {
      return false;
    }
  }
  return true;
}

// Match cycles only when both sides point to the same
// ancestor. Keep the chain local to this path so siblings may share objects.
function compare(a, b, testers, mode, ancestors) {
  const aMatcher = isAsymmetric(a);
  const bMatcher = isAsymmetric(b);
  if (aMatcher !== bMatcher) return aMatcher ? a.asymmetricMatch(b) : b.asymmetricMatch(a);
  for (const tester of testers) {
    const result = tester.call({ equals }, a, b, testers);
    if (result !== undefined) return result;
  }
  if (Object.is(a, b)) return true;
  if (!isObject(a) || !isObject(b)) return false;

  const subset = mode === 'subset' && tag(b) === '[object Object]' && !b[Symbol.iterator];
  if (!subset) {
    if (tag(a) !== tag(b)) return false;
    if (mode === 'strict' && a.constructor !== b.constructor && !Array.isArray(a)) return false;
    if (types.isNativeError(a)) return types.isNativeError(b) && a.message === b.message;
    if (types.isDate(a)) return types.isDate(b) && a.getTime() === b.getTime();
    if (types.isRegExp(a)) return types.isRegExp(b) && a.source === b.source && a.flags === b.flags;
    if (types.isBoxedPrimitive(a)) return Object.is(a.valueOf(), b.valueOf());
    if (tag(a) === '[object URL]') return a.href === b.href;
    if (types.isTypedArray(a)) {
      return types.isTypedArray(b) && Buffer.isBuffer(a) === Buffer.isBuffer(b) &&
        a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
    }
    if (types.isAnyArrayBuffer(a) || types.isDataView(a)) {
      const bytes = (v) => types.isDataView(v)
        ? Buffer.from(v.buffer, v.byteOffset, v.byteLength) : Buffer.from(v);
      return bytes(a).equals(bytes(b));
    }
    if (types.isWeakMap(a) || types.isWeakSet(a) || types.isPromise(a)) return false;
  }

  for (let pair = ancestors; pair; pair = pair.parent) {
    if (pair.a === a || pair.b === b) return pair.a === a && pair.b === b;
  }
  const pair = { a, b, parent: ancestors };
  const same = (x, y) => compare(x, y, testers, mode, pair);
  if (subset) {
    return keys(b).every((key) => key in a && same(a[key], b[key]));
  }
  if (Array.isArray(a)) {
    if (mode !== 'loose' && a.length !== b.length) return false;
  } else if (types.isMap(a) || types.isSet(a)) {
    if (!equalEntries(a, b, same)) return false;
  } else if (typeof a[Symbol.iterator] === 'function' && typeof b[Symbol.iterator] === 'function') {
    const rest = b[Symbol.iterator]();
    for (const item of a) {
      const next = rest.next();
      if (next.done || !same(item, next.value)) return false;
    }
    if (!rest.next().done) return false;
  }

  // The key lists already establish enumerability. Most arrays and records
  // have identical key order, so compare that prefix without probing again.
  const left = keys(a);
  const right = keys(b);
  let i = 0;
  for (; i < left.length && i < right.length && left[i] === right[i]; ++i) {
    const key = left[i];
    if (!same(a[key], b[key])) return false;
  }
  // In loose equality missing entries, including array holes, read as undefined.
  for (let j = i; j < left.length; ++j) {
    const key = left[j];
    if (enumerable(b, key)) {
      if (!same(a[key], b[key])) return false;
    } else if (mode === 'strict' || !same(a[key], undefined)) return false;
  }
  for (let j = i; j < right.length; ++j) {
    const key = right[j];
    if (!enumerable(a, key) && (mode === 'strict' || !same(undefined, b[key]))) return false;
  }
  return true;
}

function equals(a, b, testers = [], strict = false) {
  return compare(a, b, testers, strict ? 'strict' : 'loose');
}

function closeTo(value, expected, precision = 2) {
  check(typeof expected === 'number' && typeof precision === 'number',
    'Expected value and precision must be numbers');
  return typeof value === 'number' && (value === expected ||
    Math.abs(value - expected) < Math.pow(10, -precision) / 2);
}

function asymmetric(name, sample, inverse, match) {
  return {
    $$typeof: Symbol.for('jest.asymmetricMatcher'),
    sample,
    inverse,
    asymmetricMatch: (actual) => Boolean(match(actual)) !== inverse,
    toString: () => (inverse ? 'not.' : '') + name,
    toAsymmetricMatcher() {
      if (name === 'Anything') return name;
      if (name === 'Any') return 'Any<' + sample.name + '>';
      return this.toString() + '<' + show(sample) + '>';
    },
    [inspect.custom]() { return this.toAsymmetricMatcher(); },
  };
}

function addAsymmetrics(expect, same) {
  expect.anything = () => asymmetric('Anything', undefined, false, (value) => value != null);
  expect.any = (type) => {
    check(typeof type === 'function', 'expect.any requires a constructor');
    return asymmetric('Any', type, false, (value) => {
      if (type === Array) return Array.isArray(value);
      if (type === Object) return typeof value === 'object';
      if (type === Function) return typeof value === 'function';
      if (type === Number) return typeof value === 'number' || types.isNumberObject(value);
      if (type === String) return typeof value === 'string' || types.isStringObject(value);
      if (type === Boolean) return typeof value === 'boolean' || types.isBooleanObject(value);
      if (type === Symbol) return typeof value === 'symbol' || types.isSymbolObject(value);
      if (type === BigInt) return typeof value === 'bigint' || types.isBigIntObject(value);
      return value instanceof type;
    });
  };
  for (const target of [expect, expect.not]) {
    const inverse = target === expect.not;
    target.objectContaining = (sample) => {
      check(isObject(sample), 'objectContaining requires an object');
      return asymmetric('ObjectContaining', sample, inverse, (value) =>
        isObject(value) && keys(sample).every((k) => k in value && same(value[k], sample[k])));
    };
    target.arrayContaining = (sample) => {
      check(Array.isArray(sample), 'arrayContaining requires an array');
      return asymmetric('ArrayContaining', sample, inverse, (value) =>
        sample.length === 0 || (Array.isArray(value) &&
          sample.every((expected) => value.some((item) => same(item, expected)))));
    };
    target.arrayOf = (sample) => asymmetric('ArrayOf', sample, inverse, (value) =>
      Array.isArray(value) && value.every((item) => same(item, sample)));
    target.stringContaining = (sample) => {
      check(typeof sample === 'string', 'stringContaining requires a string');
      return asymmetric('StringContaining', sample, inverse, (value) =>
        typeof value === 'string' && value.includes(sample));
    };
    target.stringMatching = (sample) => {
      check(typeof sample === 'string' || types.isRegExp(sample),
        'stringMatching requires a string or regular expression');
      const regex = new RegExp(sample);
      return asymmetric('StringMatching', sample, inverse, (value) => {
        regex.lastIndex = 0;
        return typeof value === 'string' && regex.test(value);
      });
    };
    target.closeTo = (expected, precision = 2) => {
      check(typeof expected === 'number' && typeof precision === 'number',
        'closeTo requires a number and optional numeric precision');
      return asymmetric('NumberCloseTo', expected, inverse,
        (value) => closeTo(value, expected, precision));
    };
  }
}

function count(n, minimum = 0) {
  check(Number.isSafeInteger(n) && n >= minimum, minimum
    ? 'Expected n must be a positive integer' : 'Expected a non-negative integer');
  return n;
}

function numeric(op) {
  const valid = (value) => typeof value === 'number' || typeof value === 'bigint';
  return (value, expected) => {
    check(valid(value) && valid(expected), 'Received and expected values must be numbers or bigints');
    return op(value, expected);
  };
}

function propertyPath(path) {
  if (Array.isArray(path)) {
    check(path.length && path.every((key) => ['string', 'number', 'symbol'].includes(typeof key)),
      'Expected path must be a non-empty array of property keys');
    return path;
  }
  check(typeof path === 'string', 'Expected path must be a string or an array');
  const parts = path.replace(/\[(\d+)\]/g, '.$1').split('.');
  if (/^\[\d+\]/.test(path)) parts.shift();
  return parts;
}

function toThrow(value, expected) {
  const regex = types.isRegExp(expected);
  check(expected === undefined || typeof expected === 'string' || typeof expected === 'function' ||
    regex || isAsymmetric(expected) || (isObject(expected) && typeof expected.message === 'string'),
    'toThrow expects a message, regular expression, error, class or asymmetric matcher');
  let error;
  if (this.promise && (types.isNativeError(value) || value instanceof Error)) {
    error = value;
  } else if (typeof value === 'function') {
    try {
      value();
      return false;
    } catch (thrown) {
      error = thrown;
    }
  } else {
    check(this.promise, 'Received value must be a function for toThrow');
    return false;
  }
  this.thrown = error;
  if (expected === undefined) return true;
  if (typeof expected === 'function') return error instanceof expected;
  if (isAsymmetric(expected)) return expected.asymmetricMatch(error);
  const message = typeof error?.message === 'string' ? error.message : String(error);
  if (typeof expected === 'string') return message.includes(expected);
  if (regex) return new RegExp(expected).test(message);
  return message === expected.message && this.equals(error?.cause, expected.cause) &&
    (!types.isNativeError(expected) || expected.constructor === Error ||
      error instanceof expected.constructor);
}

function mockData(fn, key) {
  check(fn?._isMockFunction === true && Array.isArray(fn.mock?.[key]),
    'Received value must be a mock function or spy');
  return fn.mock[key];
}

const calls = (fn) => mockData(fn, 'calls');
const results = (fn) => mockData(fn, 'results');
const returned = (result) => result?.type === 'return';
const sameCall = (call, args, same) => call?.length === args.length && same(call, args);
const sameReturn = (result, expected, same) => returned(result) && same(result.value, expected);

const matchers = {
  toBe: Object.is,
  toEqual(a, b) { return this.equals(a, b); },
  toStrictEqual(a, b) { return this.equals(a, b, this.customTesters, true); },
  toMatchObject(value, expected) {
    check(isObject(value) && isObject(expected), 'toMatchObject requires non-null objects');
    return compare(value, expected, this.customTesters, 'subset');
  },
  toBeTruthy: Boolean,
  toBeFalsy: (value) => !value,
  toBeNull: (value) => value === null,
  toBeUndefined: (value) => value === undefined,
  toBeDefined: (value) => value !== undefined,
  toBeNaN: Number.isNaN,
  toBeInstanceOf(value, type) {
    check(typeof type === 'function', 'Expected value must be a constructor');
    return value instanceof type;
  },
  toBeGreaterThan: numeric((a, b) => a > b),
  toBeGreaterThanOrEqual: numeric((a, b) => a >= b),
  toBeLessThan: numeric((a, b) => a < b),
  toBeLessThanOrEqual: numeric((a, b) => a <= b),
  toBeCloseTo(value, expected, precision) {
    check(typeof value === 'number', 'Received value must be a number');
    return closeTo(value, expected, precision);
  },
  toMatch(value, pattern) {
    check(typeof value === 'string', 'Received value must be a string');
    if (typeof pattern === 'string') return value.includes(pattern);
    check(types.isRegExp(pattern), 'Expected a string or regular expression');
    return new RegExp(pattern).test(value);
  },
  toHaveLength(value, length) {
    check(typeof value?.length === 'number', 'Received value must have a numeric length');
    return value.length === count(length);
  },
  toHaveProperty(value, path, ...expected) {
    check(value != null, 'Received value must not be null or undefined');
    for (const part of propertyPath(path)) {
      if (value == null || !(part in Object(value))) return false;
      value = value[part];
    }
    return !expected.length || this.equals(value, expected[0]);
  },
  toContain(value, expected) {
    if (typeof value === 'string') {
      check(typeof expected === 'string', 'Expected a string for string containment');
      return value.includes(expected);
    }
    check(typeof value?.[Symbol.iterator] === 'function', 'Received value must be iterable');
    for (const item of value) if (item === expected) return true;
    return false;
  },
  toContainEqual(value, expected) {
    check(typeof value?.[Symbol.iterator] === 'function', 'Received value must be iterable');
    for (const item of value) if (this.equals(item, expected)) return true;
    return false;
  },
  toThrow,
  toHaveBeenCalled: (fn) => calls(fn).length > 0,
  toHaveBeenCalledTimes: (fn, n) => calls(fn).length === count(n),
  toHaveBeenCalledWith(fn, ...args) {
    return calls(fn).some((call) => sameCall(call, args, this.equals));
  },
  toHaveBeenLastCalledWith(fn, ...args) {
    return sameCall(calls(fn).at(-1), args, this.equals);
  },
  toHaveBeenNthCalledWith(fn, n, ...args) {
    return sameCall(calls(fn)[count(n, 1) - 1], args, this.equals);
  },
  toHaveReturned: (fn) => results(fn).some(returned),
  toHaveReturnedTimes: (fn, n) => results(fn).filter(returned).length === count(n),
  toHaveReturnedWith(fn, expected) {
    return results(fn).some((result) => sameReturn(result, expected, this.equals));
  },
  toHaveLastReturnedWith(fn, expected) {
    return sameReturn(results(fn).at(-1), expected, this.equals);
  },
  toHaveNthReturnedWith(fn, n, expected) {
    return sameReturn(results(fn)[count(n, 1) - 1], expected, this.equals);
  },
};

const noArgs = new Set([
  'toBeTruthy', 'toBeFalsy', 'toBeNull', 'toBeUndefined', 'toBeDefined',
  'toBeNaN', 'toHaveBeenCalled', 'toHaveReturned',
]);
// A test can spy on Set.prototype.has. Matcher validation must not call that spy.
const takesNoArgs = noArgs.has.bind(noArgs);

function validateResult(result) {
  check(typeof result?.pass === 'boolean' &&
    (result.message === undefined || typeof result.message === 'string' ||
      typeof result.message === 'function'),
    'A matcher must return an object with a boolean pass and optional message');
  return result.pass;
}

function failure(name, received, args, isNot, promise, ctx) {
  const prefix = 'expect(received).' + (promise ? promise + '.' : '') + (isNot ? 'not.' : '');
  const expected = args.map(show).join(', ');
  const hint = prefix + name + '(' + expected + ')\n\n';
  if (name === 'toEqual' && !isNot) return 'Expected ' + expected + ' but got ' + show(received);
  if (name === 'toThrow') {
    return hint + ('thrown' in ctx ? 'Received: ' + show(ctx.thrown) : 'Received function did not throw');
  }
  if (received?._isMockFunction && /Called|Returned/.test(name)) {
    const key = name.includes('Returned') ? 'results' : 'calls';
    return hint + 'Received ' + key + ': ' + show(received.mock[key]);
  }
  return hint + 'Received: ' + show(received);
}

module.exports = function createExpect() {
  const state = {
    assertionCalls: 0,
    numPassingAsserts: 0,
    expectedAssertionsNumber: null,
    isExpectingAssertions: false,
    suppressedErrors: [],
  };
  const customTesters = [];
  const same = (a, b, testers = customTesters, strict) => equals(a, b, testers, strict);
  const utils = { stringify: show, printExpected: show, printReceived: show };
  const context = (isNot, promise) => ({
    ...state, isNot, promise, equals: same, customTesters, utils,
  });

  // One prototype per suite. Only allocate the matcher and modifiers that
  // are actually used, including when a matcher is destructured.
  const prototype = Object.create(null);
  const received = Symbol('received');
  const negated = Symbol('negated');
  const settlement = Symbol('settlement');
  function chain(value, isNot, promise) {
    const obj = Object.create(prototype);
    obj[received] = value;
    obj[negated] = isNot;
    obj[settlement] = promise;
    return obj;
  }
  for (const modifier of ['not', 'resolves', 'rejects']) {
    Object.defineProperty(prototype, modifier, {
      get() {
        if (this[negated] || (this[settlement] && modifier !== 'not')) return undefined;
        return chain(this[received], modifier === 'not', modifier === 'not' ? this[settlement] : modifier);
      },
    });
  }

  function run(name, matcher, custom, actual, args, isNot, promise) {
    // Successful built-ins only need the equality helpers. Extensions also
    // receive a copy of the current test state, including the shared error list.
    const ctx = custom ? context(isNot, promise) : { equals: same, customTesters, promise };
    let suppress = false;
    if (custom) ctx.dontThrow = () => { suppress = true; };
    else if (args.length && takesNoArgs(name)) throw new TypeError(name + ' takes no arguments');

    function finish(result) {
      const pass = custom ? validateResult(result) : Boolean(result);
      state.assertionCalls++;
      if (pass !== isNot) {
        state.numPassingAsserts++;
        return;
      }
      const message = custom && (typeof result.message === 'function'
        ? result.message() : result.message);
      const error = new Error(message || failure(name, actual, args, isNot, promise, ctx));
      error.matcherResult = {
        name, actual, expected: args[0], ...(custom ? result : {}), pass, message: error.message,
      };
      if (suppress) state.suppressedErrors.push(error);
      else throw error;
    }

    const result = matcher.call(ctx, actual, ...args);
    return custom && isPromise(result) ? Promise.resolve(result).then(finish) : finish(result);
  }

  function register(name, matcher, custom) {
    Object.defineProperty(prototype, name, {
      configurable: true,
      get() {
        const value = this[received];
        const isNot = this[negated];
        const promise = this[settlement];
        if (!promise) return (...args) => run(name, matcher, custom, value, args, isNot, '');
        return (...args) => {
          const input = typeof value === 'function' ? value() : value;
          check(isPromise(input), 'Received value must be a promise or a function returning a promise');
          const settled = (actual) => run(name, matcher, custom, actual, args, isNot, promise);
          const wrong = (other) => {
            const outcome = promise === 'resolves'
              ? 'rejected instead of resolved' : 'resolved instead of rejected';
            throw new Error('expect(received).' + promise + '.' + name +
              '()\nReceived promise ' + outcome + '\nReceived: ' + show(other));
          };
          return promise === 'resolves'
            ? Promise.resolve(input).then(settled, wrong)
            : Promise.resolve(input).then(wrong, settled);
        };
      },
    });
  }

  function expect(actual) {
    check(arguments.length <= 1, 'expect takes at most one argument');
    return chain(actual, false, '');
  }
  expect.not = {};
  expect.getState = () => state;
  expect.setState = (patch) => { Object.assign(state, patch); };
  expect.assertions = (n) => { state.expectedAssertionsNumber = count(n); };
  expect.hasAssertions = (...args) => {
    check(args.length === 0, 'hasAssertions takes no arguments');
    state.isExpectingAssertions = true;
  };
  expect.extractExpectedAssertionsErrors = () => {
    const { assertionCalls, expectedAssertionsNumber: n, isExpectingAssertions } = state;
    const errors = [];
    if (n !== null && n !== assertionCalls) {
      const error = new Error('expect.assertions(' + n + ')\nExpected ' + n +
        ' assertion' + (n === 1 ? '' : 's') + ' to be called but received ' + assertionCalls);
      errors.push({ actual: String(assertionCalls), expected: String(n), error });
    }
    if (isExpectingAssertions && assertionCalls === 0) {
      const error = new Error('expect.hasAssertions()\nExpected at least one assertion to be called but received none');
      errors.push({ actual: 'none', expected: 'at least one', error });
    }
    state.assertionCalls = state.numPassingAsserts = 0;
    state.expectedAssertionsNumber = null;
    state.isExpectingAssertions = false;
    return errors;
  };
  expect.addEqualityTesters = (testers) => {
    check(Array.isArray(testers) && testers.every((fn) => typeof fn === 'function'),
      'addEqualityTesters requires an array of functions');
    customTesters.push(...testers);
  };
  expect.extend = (extensions) => {
    check(isObject(extensions), 'expect.extend requires a matcher map');
    for (const [name, matcher] of Object.entries(extensions)) {
      check(typeof matcher === 'function', 'Matcher ' + name + ' must be a function');
      register(name, matcher, true);
      for (const target of [expect, expect.not]) {
        const inverse = target === expect.not;
        target[name] = (...args) => asymmetric(name, args, inverse, (value) =>
          validateResult(matcher.call(context(inverse, ''), value, ...args)));
      }
    }
  };

  for (const [name, matcher] of Object.entries(matchers)) register(name, matcher, false);
  // Keep the call/return aliases supported by the original worker.
  for (const [alias, name] of Object.entries({
    toBeCalled: 'toHaveBeenCalled',
    toBeCalledTimes: 'toHaveBeenCalledTimes',
    toBeCalledWith: 'toHaveBeenCalledWith',
    lastCalledWith: 'toHaveBeenLastCalledWith',
    nthCalledWith: 'toHaveBeenNthCalledWith',
    toReturn: 'toHaveReturned',
    toReturnTimes: 'toHaveReturnedTimes',
    toReturnWith: 'toHaveReturnedWith',
    lastReturnedWith: 'toHaveLastReturnedWith',
    nthReturnedWith: 'toHaveNthReturnedWith',
  })) Object.defineProperty(prototype, alias, Object.getOwnPropertyDescriptor(prototype, name));
  addAsymmetrics(expect, same);
  return expect;
};
