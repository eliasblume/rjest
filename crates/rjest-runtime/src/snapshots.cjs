'use strict';

const fs = require('node:fs');
const path = require('node:path');

const header = '// Jest Snapshot v1, https://jestjs.io/docs/snapshot-testing';
const legacyHeader = '// Jest Snapshot v1, https://goo.gl/fbAQLP';
const normalize = (text) => text.replace(/\r\n?/g, '\n');

// Accept only Jest's generated assignments. Never evaluate the file, including
// template substitutions. Consume escape pairs in one pass so they cannot
// change the meaning of the next character.
function readSnapshots(file) {
  const values = new Map();
  if (!fs.existsSync(file)) return values;
  const text = normalize(fs.readFileSync(file, 'utf8')).trim();
  const firstLine = text.split('\n', 1)[0];
  if (firstLine !== header && firstLine !== legacyHeader) {
    throw new Error('Invalid snapshot header in ' + file);
  }
  let offset = firstLine.length;
  function consume(pattern) {
    pattern.lastIndex = offset;
    const token = pattern.exec(text);
    if (!token) throw new Error('Invalid snapshot assignment in ' + file);
    offset = pattern.lastIndex;
    return token[1];
  }
  function literal() {
    const raw = consume(/`((?:[^`\\$]|\$(?!\{)|\\(?:[`\\]|\$\{))*)`/y);
    return raw.replace(/\\(`|\\|\$\{)/g, '$1');
  }
  while (offset < text.length) {
    consume(/\s*exports\[/y);
    const key = literal();
    consume(/\]\s*=\s*/y);
    if (values.has(key)) throw new Error('Duplicate snapshot key: ' + key);
    values.set(key, literal());
    consume(/;/y);
  }
  return values;
}

// Keep case-sensitive key ordering, with snapshot 10 after snapshot 9.
function compareKeys(a, b) {
  const left = a.match(/\d+|\D+/g) || [];
  const right = b.match(/\d+|\D+/g) || [];
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    if (left[i] === right[i]) continue;
    return Number(left[i]) - Number(right[i]) || (left[i] < right[i] ? -1 : 1);
  }
  return left.length - right.length;
}

function writeSnapshots(file, values) {
  const quote = (value) => '`' + value.replace(/`|\\|\$\{/g, '\\$&') + '`';
  const entries = Array.from(values.keys()).sort(compareKeys).map(
    (key) => 'exports[' + quote(key) + '] = ' + quote(values.get(key)) + ';'
  );
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, header + '\n\n' + entries.join('\n\n') + '\n');
}

function serialize(received, plugins) {
  const plain = { open: '', close: '' };
  const options = {
    indent: '  ', min: false, spacingInner: '\n', spacingOuter: '\n',
    escapeString: false, printBasicPrototype: false, printFunctionName: true,
    callToJSON: true, maxDepth: Infinity, maxWidth: Infinity, plugins,
    colors: { comment: plain, content: plain, prop: plain, tag: plain, value: plain },
  };

  function print(value, config = options, indent = '', depth = 0, refs = [], calledJSON = false) {
    const next = indent + config.indent;
    const plugin = plugins.find((item) => item.test(value));
    if (plugin) {
      const result = plugin.serialize
        ? plugin.serialize(value, config, indent, depth, refs, print)
        : plugin.print(
            value,
            (child) => print(child, config, indent, depth, refs),
            (text) => next + text.replace(/\n/g, '\n' + next),
            { edgeSpacing: config.spacingOuter, spacing: config.spacingInner, min: config.min },
            config.colors
          );
      if (typeof result !== 'string') throw new TypeError('Snapshot serializer must return a string');
      return result;
    }

    if (typeof value === 'string') return '"' + value + '"';
    if (typeof value === 'bigint') return value + 'n';
    if (typeof value === 'function') return '[Function ' + (value.name || 'anonymous') + ']';
    if (Object.is(value, -0)) return '-0';
    if (value === null || typeof value !== 'object') return String(value);
    if (value instanceof Date) return Number.isNaN(+value) ? 'Date { NaN }' : value.toISOString();
    if (value instanceof RegExp) return String(value);
    if (value instanceof Error) return '[' + String(value) + ']';
    if (typeof value.asymmetricMatch === 'function' && typeof value.toAsymmetricMatcher === 'function') {
      if (value.toString() === 'Any') return 'Any<' + value.sample.name + '>';
      if (value.toString() === 'Anything') return 'Anything';
      return value.toAsymmetricMatcher();
    }
    if (refs.includes(value)) return '[Circular]';
    const parents = [...refs, value];
    if (!calledJSON && config.callToJSON && typeof value.toJSON === 'function') {
      return print(value.toJSON(), config, indent, depth + 1, parents, true);
    }
    const child = (item) => print(item, config, next, depth + 1, parents);
    const block = (open, entries, close) =>
      open + (entries.length ? '\n' + next + entries.join(',\n' + next) + ',\n' + indent : '') + close;
    if (value instanceof Map) {
      return block('Map {', Array.from(value, ([k, v]) => child(k) + ' => ' + child(v)), '}');
    }
    if (value instanceof Set) return block('Set {', Array.from(value, child), '}');
    const name = typeof value.constructor === 'function' && value.constructor.name || 'Object';
    if (Array.isArray(value) || (ArrayBuffer.isView(value) && !(value instanceof DataView))) {
      const entries = Array.from({ length: value.length }, (_, i) => i in value ? child(value[i]) : '');
      return block(name === 'Array' ? '[' : name + ' [', entries, ']');
    }
    const keys = Object.keys(value).sort();
    for (const key of Object.getOwnPropertySymbols(value)) {
      if (Object.prototype.propertyIsEnumerable.call(value, key)) keys.push(key);
    }
    return block(name === 'Object' ? '{' : name + ' {', keys.map((k) => child(k) + ': ' + child(value[k])), '}');
  }

  const text = normalize(print(received));
  return text.includes('\n') ? '\n' + text + '\n' : text;
}

function dedent(text) {
  const lines = normalize(text).split('\n');
  const indent = lines[1]?.match(/^[ \t]+/)?.[0];
  if (indent && lines.length >= 3 && !lines[0] && !lines.at(-1).trim() &&
      lines.slice(1, -1).every((line) => !line || line.startsWith(indent))) {
    return ['', ...lines.slice(1, -1).map((line) => line.slice(indent.length)), ''].join('\n');
  }
  return lines.join('\n');
}

const mismatch = Symbol('property mismatch');

// Replace just the checked properties, retaining the rest of the snapshot.
function mask(value, expected, equals) {
  if (expected === null || typeof expected !== 'object' ||
      typeof expected.asymmetricMatch === 'function' ||
      (!Array.isArray(expected) && Object.getPrototypeOf(expected) !== Object.prototype)) {
    return equals(value, expected) ? expected : mismatch;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value) !== Array.isArray(expected)) return mismatch;
  if (Array.isArray(expected) && expected.length !== value.length) return mismatch;
  const result = Array.isArray(value) ? value.slice() : { ...value };
  for (const key of Reflect.ownKeys(expected)) {
    if (!Object.prototype.propertyIsEnumerable.call(expected, key)) continue;
    if (!Object.hasOwn(value, key)) return mismatch;
    const checked = mask(value[key], expected[key], equals);
    if (checked === mismatch) return mismatch;
    result[key] = checked;
  }
  return result;
}

function thrownMessage(received, fromPromise) {
  let error;
  if (fromPromise) {
    error = received;
  } else {
    if (typeof received !== 'function') throw new TypeError('Expected a function for an error snapshot');
    try {
      received();
    } catch (caught) {
      error = caught;
    }
  }
  if (error === undefined) throw new Error('Received function did not throw');
  if (typeof error?.message !== 'string') throw new TypeError('Expected an error with a message');
  let message = error.message;
  const seen = new Set([error]);
  while (error.cause instanceof Error || typeof error.cause === 'string') {
    error = error.cause;
    if (seen.has(error)) throw new Error('Circular error cause');
    seen.add(error);
    message += '\nCause: ' + (typeof error === 'string' ? error : error.message);
  }
  return message;
}

module.exports = function createSnapshots({ snapshotPath, testPath, updateSnapshot }) {
  const file = snapshotPath ?? path.join(path.dirname(testPath), '__snapshots__', path.basename(testPath) + '.snap');
  const values = readSnapshots(file);
  const unchecked = new Set(values.keys());
  const counters = new Map();
  const serializers = [];
  const summary = { matched: 0, added: 0, updated: 0, unmatched: 0 };
  const update = updateSnapshot === true || updateSnapshot === 'all';

  function addSerializer(serializer) {
    if (typeof serializer?.test !== 'function' ||
        (typeof serializer.serialize !== 'function' && typeof serializer.print !== 'function')) {
      throw new TypeError('Snapshot serializer needs test and serialize or print functions');
    }
    serializers.unshift(serializer);
  }

  function matcher(inline, throws) {
    return function (received, ...args) {
      if (this.isNot) throw new Error('Snapshot matchers cannot be used with .not');
      let properties;
      if (!throws && args[0] && typeof args[0] === 'object') properties = args.shift();
      const [expected] = args;
      if (args.length > 1 || (expected !== undefined && typeof expected !== 'string')) {
        throw new TypeError(inline ? 'Inline snapshot must be a string' : 'Snapshot hint must be a string');
      }
      if (throws) received = thrownMessage(received, Boolean(this.promise));
      const name = this.currentTestName + (!inline && expected ? ': ' + expected : '');
      const count = (counters.get(name) || 0) + 1;
      counters.set(name, count);
      const key = name + ' ' + count;
      if (!inline) unchecked.delete(key);

      // Allow the other assertions in this test to run before afterTest fails it.
      const fail = (reason) => {
        summary.unmatched++;
        const message = () => reason + '\nSnapshot name: ' + key;
        this.suppressedErrors.push(new Error(message()));
        return { pass: true, message };
      };
      if (properties) {
        received = mask(received, properties, this.equals);
        if (received === mismatch) return fail('Snapshot properties did not match');
      }
      const actual = serialize(received, serializers);
      const saved = inline ? (expected === undefined ? undefined : dedent(expected)) : values.get(key);
      // Projects can have both old rjest keys and Jest keys. Verify both
      // representations, counting the assertion once. Only -u migrates a key.
      if (!inline && this.legacyTestName && this.legacyTestName !== this.currentTestName) {
        const legacyKey = this.legacyTestName + key.slice(this.currentTestName.length);
        if (values.has(legacyKey)) {
          unchecked.delete(legacyKey);
          if (update) {
            values.delete(legacyKey);
            if (saved === actual) {
              summary.updated++;
              return { pass: true, message: () => 'Snapshot migrated' };
            }
          } else {
            const legacy = typeof received === 'string' ? received : JSON.stringify(received, null, 2);
            if (legacy !== values.get(legacyKey)) return fail('Snapshot mismatch for ' + legacyKey);
            if (saved === undefined) {
              summary.matched++;
              return { pass: true, message: () => 'Snapshot matched' };
            }
          }
        }
      }
      if (actual === saved) {
        summary.matched++;
      } else if (update && !inline) {
        values.set(key, actual);
        if (saved === undefined) summary.added++;
        else summary.updated++;
      } else if (saved === undefined) {
        return fail(inline ? 'Missing inline snapshot. Inline recording is unsupported.' :
          'Missing snapshot. Run with -u to record it.');
      } else {
        return fail((inline ? 'Inline snapshot' : 'Snapshot') + ' mismatch\nExpected:\n' +
          saved + '\nReceived:\n' + actual);
      }
      return { pass: true, message: () => 'Snapshot matched' };
    };
  }

  function finish(tests = []) {
    // A test title may itself contain ": ". Prefer the longest known title
    // before treating the rest of the snapshot key as a hint.
    const skipped = new Map();
    for (const { name, status } of tests) {
      const skip = status === 'skipped' || status === 'todo';
      skipped.set(name, skip && skipped.get(name) !== false);
    }
    const obsolete = [...unchecked].filter((key) => {
      let name = key.replace(/ \d+$/, '');
      while (!skipped.has(name)) {
        const index = name.lastIndexOf(': ');
        if (index < 0) return true;
        name = name.slice(0, index);
      }
      return !skipped.get(name);
    });
    if (obsolete.length) throw new Error('Obsolete snapshots: ' + obsolete.join(', '));
    if (update && (summary.added || summary.updated)) writeSnapshots(file, values);
    return { ...summary };
  }

  return {
    matchers: {
      toMatchSnapshot: matcher(false, false),
      toMatchInlineSnapshot: matcher(true, false),
      toThrowErrorMatchingSnapshot: matcher(false, true),
      toThrowErrorMatchingInlineSnapshot: matcher(true, true),
    },
    addSerializer,
    finish,
  };
};
