'use strict';
const { readFileSync, readdirSync, statSync } = require('node:fs');
const path = require('node:path');
const { createRequire, isBuiltin } = require('node:module');
const vm = require('node:vm');

// Jest exposes Node's DOMException across a realm boundary. Preserve that
// instanceof distinction without changing Node's own Error prototype or
// splitting built-in and package errors across separate VM contexts.
const testError = function Error(...args) {
  return Reflect.construct(globalThis.Error, args, new.target ?? Error);
};
Object.setPrototypeOf(testError, Error);
Object.setPrototypeOf(testError.prototype, Error.prototype);
Object.defineProperty(testError, Symbol.hasInstance, {
  value(value) {
    if (this !== testError) return Function.prototype[Symbol.hasInstance].call(this, value);
    return value instanceof Error && !(value instanceof DOMException);
  },
});

// Keep compiled functions, never module exports. Every test file gets its own
// module graph. Default to full source comparisons even on coarse filesystems.
const compiled = new Map();
const maxCompiledModules = 2048;
const now = Date.now;
function fileStamp(file, directory = false) {
  let stat;
  try {
    stat = statSync(file, { bigint: true });
  } catch {
    // A metadata failure is a cache miss. Let the ordinary read decide.
    return undefined;
  }
  // Avoid trusting timestamps that might still share a filesystem clock tick
  // with an edit. Use the real clock even inside a test using fake timers.
  const cutoff = BigInt(now() - 2000) * 1000000n;
  if ((directory ? stat.isDirectory() : stat.isFile()) && stat.ino && stat.ctimeNs > 0n &&
      stat.ctimeNs < cutoff && stat.mtimeNs < cutoff) return stat;
}
function sameFile(a, b) {
  return a && b && a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs;
}
function compile(file, entry, code, transform, trackFiles, prepared, lazy, forceEager) {
  // An ordinary verification run can share a worker with a deferred session.
  // Keep both forms under one size limit. A real path cannot contain NUL.
  const key = lazy ? '\0' + file : file;
  const cached = compiled.get(key);
  const stamp = trackFiles && file !== entry ? fileStamp(file) : undefined;
  if (!cached?.dependent && sameFile(stamp, cached?.stamp)) {
    compiled.delete(key);
    compiled.set(key, cached);
    return cached.fn;
  }
  const contents = file === entry ? code : readFileSync(file, 'utf8');
  compiled.delete(key);
  // Invalid UTF-8 can decode to the same replacement characters as valid
  // source. In that case let the native transformer validate the bytes.
  if (cached && !cached.dependent && cached.contents === contents && !contents.includes('\uFFFD')) {
    cached.stamp = stamp;
    compiled.set(key, cached);
    return cached.fn;
  }
  const hint = !forceEager && prepared?.get(file);
  prepared?.delete(file);
  const record = { contents, stamp: stamp && !contents.includes('\uFFFD') ? stamp : undefined };
  let source = code;
  if (file !== entry) {
    source = hint && hint.contents === contents && !contents.includes('\uFFFD')
      ? hint.code
      : transform(file, undefined, forceEager || undefined, record);
  }
  // Metadata may depend on declarations in other files. Recheck them in
  // Rust before reusing a compiled function in a persistent worker.
  if (record.dependent) record.output = source;
  const fn = cached?.dependent && cached.output === source ? cached.fn : compileSource(source, file);
  record.fn = fn;
  if (compiled.size >= maxCompiledModules) compiled.delete(compiled.keys().next().value);
  compiled.set(key, record);
  return fn;
}

function compileSource(source, file) {
  return vm.compileFunction(
    source,
    ['exports', 'require', 'module', '__filename', '__dirname', 'jest', 'Error'],
    { filename: file },
  );
}

// Keep directories distinct from files so a folder named "a" cannot mask
// a sibling "a.ts". The optional file cache validates directory identity and
// metadata once per suite before reusing a successful listing.
const directoryCache = new Map();
function listing(dir, directories) {
  let names = directories.local.get(dir);
  if (!names) {
    names = new Map();
    try {
      const stamp = directories.track ? fileStamp(dir, true) : undefined;
      const cached = stamp && directoryCache.get(dir);
      if (cached && sameFile(stamp, cached.stamp)) {
        names = cached.names;
      } else {
        for (const item of readdirSync(dir, { withFileTypes: true })) {
          names.set(item.name, item);
        }
        if (stamp && names.size <= 512) {
          if (directoryCache.size >= 256) directoryCache.delete(directoryCache.keys().next().value);
          directoryCache.set(dir, { stamp, names });
        }
      }
    } catch {
      // Fall back to the native resolver, including its error handling.
    }
    directories.local.set(dir, names);
  }
  return names;
}

function hasNativeFile(names, name) {
  const exact = names.get(name);
  return (
    (exact && !exact.isDirectory()) ||
    names.has(name + '.js') ||
    names.has(name + '.json') ||
    names.has(name + '.node')
  );
}

function typedExtension(names, name) {
  for (const ext of ['.ts', '.tsx', '.jsx']) {
    if (names.get(name + ext)?.isFile()) return ext;
  }
}

function resolveFile(req, id, parent, directories) {
  if (isBuiltin(id)) {
    // Some built-ins exist only with the node: prefix.
    const bare = id.replace(/^node:/, '');
    return isBuiltin(bare) ? bare : id;
  }
  // Node's CommonJS resolver throws for extensionless TS imports. Read each
  // directory once per suite instead of allocating an error for every edge.
  if (id.startsWith('.') || path.isAbsolute(id)) {
    const base = path.resolve(path.dirname(parent), id);
    const dir = path.dirname(base);
    const names = listing(dir, directories);
    const name = path.basename(base);
    if (!hasNativeFile(names, name)) {
      const ext = typedExtension(names, name);
      if (ext) return base + ext;
      if (names.get(name)?.isDirectory()) {
        const children = listing(base, directories);
        if (!children.has('package.json') && !hasNativeFile(children, 'index')) {
          const index = typedExtension(children, 'index');
          if (index) return path.join(base, 'index' + index);
        }
      }
    }
  }
  try {
    return req.resolve(id);
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND' || !(id.startsWith('.') || path.isAbsolute(id)))
      throw error;
    const base = path.resolve(path.dirname(parent), id);
    for (const suffix of ['.ts', '.tsx', '.jsx', '/index.ts', '/index.tsx', '/index.jsx']) {
      if (statSync(base + suffix, { throwIfNoEntry: false })?.isFile())
        return path.normalize(base + suffix);
    }
    throw error;
  }
}

function rules(entries) {
  return Object.entries(entries ?? {}).map(([pattern, value]) => [
    new RegExp(pattern),
    Array.isArray(value) ? value : [value],
  ]);
}

// Most requests never match a mapping rule. Reuse those regex results when
// the ordered mapper is unchanged. Always resolve targets against the current
// filesystem and preserve the suite's own mock and alias registries.
let mapping;
function mapperFor(entries) {
  const key = JSON.stringify(entries ?? {});
  if (mapping?.key !== key) {
    mapping = { key, rules: rules(entries), misses: new Set() };
  }
  return mapping;
}

// Only skip an extra require.resolve for dependencies still loaded by Node.
// Node owns the exports and resolves the actual require. Do not retain local
// modules, mock objects or results of failed filesystem lookups.
const packagePaths = new Map();
const packageSegment = path.sep + 'node_modules' + path.sep;
const maxPackagePaths = 4096;

function resolveImport(req, id, filename, directories) {
  if (id.startsWith('.') || path.isAbsolute(id) || isBuiltin(id))
    return resolveFile(req, id, filename, directories);
  const key = path.dirname(filename) + '\0' + id;
  const known = packagePaths.get(key);
  if (known && req.cache[known]?.loaded) return known;
  const file = req.resolve(id);
  if (file.includes(packageSegment)) {
    if (packagePaths.size >= maxPackagePaths) packagePaths.delete(packagePaths.keys().next().value);
    packagePaths.set(key, file);
  }
  return file;
}

// A file consisting solely of local export-star declarations can expose a
// live namespace one dependency at a time. Stop at the first definition.
// Enumeration, mutation and explicit require() must see the whole namespace.
const completeStars = new WeakMap();
function reExport(mod, names) {
  const { exports, require } = mod;
  Object.defineProperty(exports, '__esModule', { value: true });
  let index = 0;
  let loading = false;
  function advance(key) {
    if (loading || index >= names.length || (key !== undefined && Object.hasOwn(exports, key))) return;
    loading = true;
    try {
      while (index < names.length && (key === undefined || !Object.hasOwn(exports, key))) {
        const from = require(names[index]);
        for (const name of Object.keys(from)) {
          if (name !== 'default' && !Object.hasOwn(exports, name)) {
            Object.defineProperty(exports, name, {
              enumerable: true, configurable: true, get: () => from[name],
            });
          }
        }
        index++;
      }
    } finally {
      loading = false;
    }
  }
  completeStars.set(mod, () => advance());
  mod.exports = new Proxy(exports, {
    get(target, key, receiver) {
      advance(key);
      return Reflect.get(target, key, receiver);
    },
    has(target, key) {
      advance(key);
      return Reflect.has(target, key);
    },
    ownKeys(target) {
      advance();
      return Reflect.ownKeys(target);
    },
    getOwnPropertyDescriptor(target, key) {
      advance(key);
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
    defineProperty(target, key, desc) {
      advance();
      return Reflect.defineProperty(target, key, desc);
    },
    deleteProperty(target, key) {
      advance();
      return Reflect.deleteProperty(target, key);
    },
    preventExtensions(target) {
      advance();
      return Reflect.preventExtensions(target);
    },
  });
}

function createModules({
  config, coverage, entry, code, transform, globals, jest, setTimeout, mockExports, preload, onDependency,
  lazyImports = false,
}) {
  // An isolated import must finish initializing its dependencies before
  // the outer registry is restored. Deferred getters could otherwise escape.
  let deferred = lazyImports;
  const prepared = !coverage && preload
    ? new Map(preload.map(([file, contents, code]) => [file, { contents, code }]))
    : undefined;
  const directories = {
    local: new Map(),
    track: !config.no_cache && !coverage && process.env.RJEST_EXPERIMENTAL_FILE_CACHE === '1',
  };
  const mapper = mapperFor(config.module_name_mapper);
  const transforms = rules(config.transform);
  const projectFile = path.join(config.root_dir, 'package.json');
  const project = createRequire(projectFile);
  const aliases = new Map();
  function mapped(id) {
    if (!mapper.rules.length || mapper.misses.has(id)) return null;
    if (aliases.has(id)) return aliases.get(id);
    for (const [pattern, targets] of mapper.rules) {
      const match = pattern.exec(id);
      if (!match) continue;
      for (const target of targets) {
        const name = target.replace(/\$(\d+)/g, (_, index) => match[index] ?? '');
        try {
          const file = resolveFile(project, name, projectFile, directories);
          aliases.set(id, file);
          return file;
        } catch (error) {
          if (error.code !== 'MODULE_NOT_FOUND') throw error;
        }
      }
      throw new Error('Cannot resolve mapped module ' + id + ' using ' + targets.join(', '));
    }
    if (mapper.misses.size >= 4096) mapper.misses.clear();
    mapper.misses.add(id);
    return null;
  }
  function compileAsset(file, [name, transformerConfig = {}]) {
    const loaded = project(name);
    const plugin = loaded.default ?? loaded;
    const transformer = plugin.createTransformer
      ? plugin.createTransformer(transformerConfig)
      : plugin;
    if (typeof transformer.process !== 'function')
      throw new TypeError('Expected a synchronous process method in ' + name);
    const result = transformer.process(readFileSync(file, 'utf8'), file, {
      config: { rootDir: config.root_dir },
      transformerConfig,
      instrument: false,
      supportsStaticESM: false,
    });
    const source = typeof result === 'string' ? result : result?.code;
    if (typeof source !== 'string')
      throw new TypeError('Expected synchronous JavaScript output from ' + name);
    // Output can depend on options or external inputs beyond the asset bytes.
    return compileSource(source, file);
  }
  let modules = new Map();
  let mocks = new Map();
  const factories = new Map();
  function isolate(callback) {
    const previous = [modules, mocks, deferred];
    deferred = false;
    modules = new Map();
    mocks = new Map();
    function restore() {
      [modules, mocks, deferred] = previous;
    }
    try {
      const value = callback();
      if (value?.then) return Promise.resolve(value).finally(restore);
    } catch (error) {
      restore();
      throw error;
    }
    restore();
  }
  function context(filename) {
    const req = createRequire(filename);
    const resolve = (id) => mapped(id) ?? resolveFile(req, id, filename, directories);
    function load(id, actual = false, bound = false) {
      if (id === '@jest/globals') return { ...globals, jest: api };
      const direct = id === entry || factories.has(id);
      const alias = direct ? null : mapped(id);
      const file = direct ? id : alias ?? resolveImport(req, id, filename, directories);
      if (!actual && factories.has(file)) {
        if (!mocks.has(file)) mocks.set(file, factories.get(file)());
        return mocks.get(file);
      }
      if (isBuiltin(file) || file.includes(packageSegment)) return req(alias ?? id);
      const script = /\.[cm]?[jt]sx?$/.test(file);
      const asset = !script && transforms.find(([pattern]) => pattern.test(file));
      if (!script && !asset) return req(file);
      if (modules.has(file)) {
        const existing = modules.get(file);
        if (lazyImports && !bound) completeStars.get(existing)?.();
        if (existing.loaded || !existing.exports?.__esModule) return existing.exports;
        // TypeScript CommonJS exposes undefined for a class read through a
        // circular import before its declaration. SWC emits a live getter.
        // Restrict compatibility handling to that in-progress export.
        return (existing.partial ??= new Proxy(existing.exports, {
          get(target, key, receiver) {
            try {
              return Reflect.get(target, key, receiver);
            } catch (error) {
              if (
                !existing.loaded &&
                error instanceof ReferenceError &&
                /^Cannot access '.+' before initialization$/.test(error.message) &&
                Object.getOwnPropertyDescriptor(target, key)?.get
              )
                return undefined;
              throw error;
            }
          },
        }));
      }
      const mod = { exports: {}, id: file, filename: file, loaded: false };
      modules.set(file, mod);
      try {
        const child = context(file);
        let fn;
        if (asset) fn = compileAsset(file, asset[1]);
        else if (coverage && file !== entry && coverage.includes(file))
          fn = coverage.compile(file, transform, compileSource);
        else {
          const forceEager = file !== entry && lazyImports && !deferred;
          if (file !== entry && !forceEager) onDependency?.(file);
          fn = config.no_cache
            ? compileSource(file === entry ? code : transform(file, undefined, forceEager || undefined), file)
            : compile(file, entry, code, transform, directories.track, prepared, deferred, forceEager);
        }
        mod.require = child.require;
        fn.call(
          mod.exports,
          mod.exports,
          mod.require,
          mod,
          file,
          path.dirname(file),
          child.jest,
          testError,
        );
        if (lazyImports && !bound) completeStars.get(mod)?.();
        mod.loaded = true;
        return mod.exports;
      } catch (error) {
        modules.delete(file);
        throw error;
      }
    }
    function createMockFromModule(id) {
      let generated;
      isolate(() => {
        generated = mockExports(load(id, true));
      });
      return generated;
    }
    function mock(id, factory, options) {
      const key = options?.virtual ? id : resolve(id);
      if (factory === undefined) factory = () => createMockFromModule(id);
      if (typeof factory !== 'function') throw new TypeError('Expected a mock factory for ' + id);
      factories.set(key, factory);
      mocks.delete(key);
      return api;
    }
    function unmock(id) {
      const key = factories.has(id) ? id : resolve(id);
      factories.delete(key);
      mocks.delete(key);
      return api;
    }
    const api = Object.assign(Object.create(jest), {
      mock,
      createMockFromModule,
      doMock: mock,
      unmock,
      dontMock: unmock,
      requireActual: (id) => load(id, true),
      requireMock: (id) => load(id),
      setTimeout(ms) {
        setTimeout(ms);
        return api;
      },
      resetModules() {
        deferred = false;
        directories.track = false;
        directories.local.clear();
        packagePaths.clear();
        aliases.clear();
        modules.clear();
        mocks.clear();
        return api;
      },
      isolateModules(callback) {
        isolate(callback);
        return api;
      },
      async isolateModulesAsync(callback) {
        await isolate(callback);
      },
    });
    const localRequire = Object.assign((id) => load(id), req, {
      resolve: Object.assign(resolve, req.resolve),
    });
    if (lazyImports) {
      localRequire.__rjestImport = id => load(id, false, deferred);
      localRequire.__rjestStar = reExport;
    }
    return { require: localRequire, jest: api };
  }
  return context(entry);
}
module.exports = { createModules };
