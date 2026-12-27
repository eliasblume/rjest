'use strict';

module.exports = function createMocker(globalObject) {
  // Swapping the maps clears even mocks held by user code, without retaining
  // every function and its arguments for the lifetime of the suite.
  let states = new WeakMap();
  let configs = new WeakMap();
  let order = 0;
  const patches = new Map();
  const isMockFunction = (value) => value?._isMockFunction === true;

  function makeMock({ restore, initialize, fallback, name, length } = {}) {
    function config() {
      let current = configs.get(mock);
      if (!current) {
        current = { once: [] };
        configs.set(mock, current);
      }
      return current;
    }

    function mock(...args) {
      const state = mock.mock;
      state.calls.push(args);
      state.contexts.push(this);
      state.instances.push(this);
      state.lastCall = args;
      state.invocationCallOrder.push(++order);
      // Reserve the result before calling user code. The implementation can
      // recurse, inspect the pending result, or clear this mock altogether.
      const result = { type: 'incomplete', value: undefined };
      state.results.push(result);
      try {
        if (new.target && initialize) initialize(this);
        const current = configs.get(mock);
        const impl = current?.once.shift() ?? current?.impl ?? fallback;
        if (impl) result.value = Reflect.apply(impl, this, args);
        result.type = 'return';
        return result.value;
      } catch (error) {
        result.type = 'throw';
        result.value = error;
        throw error;
      }
    }

    Object.defineProperty(mock, 'name', { value: name || 'mockConstructor' });
    if (length) Object.defineProperty(mock, 'length', { value: length });
    mock._isMockFunction = true;
    Object.defineProperty(mock, 'mock', {
      enumerable: true,
      get() {
        let state = states.get(mock);
        if (!state) {
          state = { calls: [], contexts: [], instances: [], invocationCallOrder: [], results: [] };
          states.set(mock, state);
        }
        return state;
      },
      set(state) {
        states.set(mock, state);
      },
    });
    mock.mockClear = () => {
      states.delete(mock);
      return mock;
    };
    mock.mockReset = () => {
      configs.delete(mock);
      return mock.mockClear();
    };
    mock.mockRestore = () => {
      mock.mockReset();
      restore?.();
    };
    if (globalObject.Symbol?.dispose) mock[globalObject.Symbol.dispose] = mock.mockRestore;
    mock.getMockName = () => configs.get(mock)?.name ?? 'jest.fn()';
    mock.mockName = (name) => {
      if (name) config().name = name;
      return mock;
    };
    mock.getMockImplementation = () => configs.get(mock)?.impl;
    mock.mockImplementation = (impl) => {
      config().impl = impl;
      return mock;
    };
    mock.mockImplementationOnce = (impl) => {
      config().once.push(impl);
      return mock;
    };
    mock.mockReturnThis = () =>
      mock.mockImplementation(function () {
        return this;
      });
    mock.mockReturnValue = (value) => mock.mockImplementation(() => value);
    mock.mockReturnValueOnce = (value) => mock.mockImplementationOnce(() => value);
    mock.mockResolvedValue = (value) =>
      mock.mockImplementation(() => globalObject.Promise.resolve(value));
    mock.mockResolvedValueOnce = (value) =>
      mock.mockImplementationOnce(() => globalObject.Promise.resolve(value));
    mock.mockRejectedValue = (error) =>
      mock.mockImplementation(() => globalObject.Promise.reject(error));
    mock.mockRejectedValueOnce = (error) =>
      mock.mockImplementationOnce(() => globalObject.Promise.reject(error));
    mock.withImplementation = (impl, callback) => {
      const current = config();
      const { impl: previous, once } = current;
      current.impl = impl;
      current.once = [];
      function revert() {
        current.impl = previous;
        current.once = once;
      }
      try {
        const result = callback();
        if (typeof result?.then === 'function')
          return globalObject.Promise.resolve(result).then(() => {}).finally(revert);
      } catch (error) {
        revert();
        throw error;
      }
      revert();
    };
    return mock;
  }

  function fn(impl) {
    const mock = makeMock({ length: impl?.length });
    return impl ? mock.mockImplementation(impl) : mock;
  }

  function property(object, key, method) {
    if (object == null || (typeof object !== 'object' && typeof object !== 'function'))
      throw new TypeError(`Cannot use ${method} on a primitive value`);
    if (key == null) throw new Error('No property name supplied');
    for (let owner = object; owner; owner = Object.getPrototypeOf(owner)) {
      const descriptor = Object.getOwnPropertyDescriptor(owner, key);
      if (descriptor) return descriptor;
    }
    throw new Error(`Property \`${String(key)}\` does not exist in the provided object`);
  }

  // Track both halves of an accessor together. Restoring one spy must leave
  // its sibling active, and restoring the last must remove inherited shadows.
  function patch(object, key, descriptor, part, value, originalValue) {
    const fields = patches.get(object) ?? new Map();
    const entry = fields.get(key) ?? {
      own: Object.hasOwn(object, key),
      original: descriptor,
      active: new Map(),
    };
    if (part === 'value') object[key] = value;
    else Object.defineProperty(object, key, { ...descriptor, [part]: value });
    fields.set(key, entry);
    patches.set(object, fields);
    entry.active.set(part, value);
    entry.restore ??= (slot, expected) => {
      if (fields.get(key) !== entry || (slot && entry.active.get(slot) !== expected)) return;
      if (slot && entry.active.size > 1) {
        Object.defineProperty(object, key, { [slot]: entry.original[slot] });
        entry.active.delete(slot);
        return;
      }
      // Proxy-backed objects can synthesize a descriptor with an undefined
      // value. Reverse the original assignment through the same setter trap.
      if (!entry.own) delete object[key];
      else if (part === 'value') object[key] = originalValue;
      else Object.defineProperty(object, key, entry.original);
      fields.delete(key);
      if (!fields.size) patches.delete(object);
    };
    return entry;
  }

  function spyOn(object, key, accessType) {
    const descriptor = property(object, key, 'spyOn');
    if (accessType !== undefined) {
      if (!descriptor.configurable)
        throw new Error(`Property \`${String(key)}\` is not declared configurable`);
      if (!['get', 'set'].includes(accessType) || !descriptor[accessType])
        throw new Error(`Property \`${String(key)}\` does not have access type ${accessType}`);
    }
    const original = accessType ? descriptor[accessType] : object[key];
    if (isMockFunction(original)) return original;
    if (typeof original !== 'function')
      throw new TypeError(`Cannot spy on ${String(key)} because it is not a function. Use jest.replaceProperty instead.`);
    const part = accessType ?? (descriptor.get ? 'get' : 'value');
    const spy = makeMock({
      restore: () => entry.restore(part, replacement),
    }).mockImplementation(original);
    // A live module export is a getter returning the function to be spied on.
    const replacement = !accessType && descriptor.get ? () => spy : spy;
    const entry = patch(object, key, descriptor, part, replacement, original);
    return spy;
  }

  function replaceProperty(object, key, value) {
    const descriptor = property(object, key, 'replaceProperty');
    if (!descriptor.configurable)
      throw new Error(`Property \`${String(key)}\` is not declared configurable`);
    if (descriptor.get || descriptor.set)
      throw new Error(`Cannot replace ${String(key)} because it has a ${descriptor.get ? 'getter' : 'setter'}. Use jest.spyOn instead.`);
    if (typeof descriptor.value === 'function')
      throw new TypeError(`Cannot replace ${String(key)} because it is a function. Use jest.spyOn instead.`);
    const existing = patches.get(object)?.get(key)?.replacement;
    if (existing) return existing.replaceValue(value);
    const entry = patch(object, key, descriptor, 'value', value, object[key]);
    entry.replacement = {
      replaceValue(next) {
        object[key] = next;
        return entry.replacement;
      },
      restore: () => entry.restore(),
    };
    return entry.replacement;
  }

  function mockExports(value) {
    const seen = new WeakMap();
    function copy(source) {
      if (source == null || (typeof source !== 'function' && typeof source !== 'object')) return source;
      if (seen.has(source)) return seen.get(source);
      const callable = typeof source === 'function';
      let target;
      if (callable) {
        target = makeMock({
          name: source.name,
          initialize(instance) {
            // Each instance gets independent method history. Unconfigured
            // methods forward to the shared prototype mock.
            for (const key of Reflect.ownKeys(target.prototype)) {
              const method = target.prototype[key];
              if (key !== 'constructor' && isMockFunction(method))
                instance[key] = makeMock({ name: method.name, fallback: method });
            }
          },
        });
        if (isMockFunction(source)) target.mockImplementation(source.getMockImplementation());
      } else if (Array.isArray(source)) {
        target = [];
      } else if (source instanceof RegExp) {
        target = new RegExp('');
      } else if (source instanceof Map || source instanceof Set || source instanceof WeakMap) {
        return source;
      } else {
        target = {};
      }
      seen.set(source, target);
      if (Array.isArray(source) || source instanceof RegExp) return target;
      // Include inherited/non-enumerable class methods, but never execute an
      // ordinary getter while discovering the module's public shape.
      const visited = new Set();
      const esModule = Object.getOwnPropertyDescriptor(source, '__esModule')?.value;
      for (
        let owner = source;
        owner && owner !== Object.prototype && owner !== Function.prototype;
        owner = Object.getPrototypeOf(owner)
      ) {
        for (const key of Reflect.ownKeys(owner)) {
          if (visited.has(key)) continue;
          visited.add(key);
          if (callable && ['name', 'length', 'caller', 'arguments'].includes(key)) continue;
          if (Object.hasOwn(target, key) && !(callable && key === 'prototype')) continue;
          const descriptor = Object.getOwnPropertyDescriptor(owner, key);
          if (!descriptor || (descriptor.get && !esModule)) continue;
          const member = copy(descriptor.get ? source[key] : descriptor.value);
          if (callable && key === 'prototype') target.prototype = member;
          else Object.defineProperty(target, key, {
            value: member, enumerable: true, configurable: true, writable: true,
          });
        }
      }
      return target;
    }
    return copy(value);
  }

  return {
    fn,
    spyOn,
    isMockFunction,
    mocked: (value) => value,
    replaceProperty,
    clearAllMocks() {
      states = new WeakMap();
    },
    resetAllMocks() {
      states = new WeakMap();
      configs = new WeakMap();
    },
    restoreAllMocks() {
      for (const fields of patches.values())
        for (const entry of fields.values()) entry.restore();
    },
    mockExports,
  };
};
