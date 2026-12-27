'use strict';

const { format } = require('node:util');

// %p and non-primitive $fields use compact output with just one level of detail.
function pretty(value, parent) {
  if (typeof value === 'string') return '"' + value.replace(/["\\]/g, '\\$&') + '"';
  if (typeof value === 'bigint') return value + 'n';
  if (typeof value === 'function') return '[Function ' + (value.name || 'anonymous') + ']';
  if (Object.is(value, -0)) return '-0';
  if (value === null || typeof value !== 'object') return String(value);
  if (value instanceof RegExp) return String(value);
  if (value instanceof Date) return Number.isNaN(+value) ? 'Date { NaN }' : value.toISOString();
  if (value instanceof Error) return '[' + value + ']';
  if (value instanceof Promise) return 'Promise {}';
  if (value instanceof WeakMap) return 'WeakMap {}';
  if (value instanceof WeakSet) return 'WeakSet {}';
  if (value === parent) return '[Circular]';
  if (parent) return '[' + (value.constructor?.name || 'Object') + ']';

  const child = (item) => pretty(item, value);
  if (typeof value.toJSON === 'function') return child(value.toJSON());
  if (Array.isArray(value)) return '[' + value.map(child).join(', ') + ']';
  if (value instanceof Set) return 'Set {' + Array.from(value, child).join(', ') + '}';
  if (value instanceof Map) {
    const entries = Array.from(value, ([k, v]) => child(k) + ' => ' + child(v));
    return 'Map {' + entries.join(', ') + '}';
  }
  if (value instanceof ArrayBuffer) value = new Uint8Array(value);
  if (value instanceof DataView)
    value = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (ArrayBuffer.isView(value)) return '[' + Array.from(value, child).join(', ') + ']';
  const fields = Object.keys(value)
    .sort()
    .map((key) => child(key) + ': ' + child(value[key]));
  for (const key of Object.getOwnPropertySymbols(value)) {
    if (Object.prototype.propertyIsEnumerable.call(value, key))
      fields.push(String(key) + ': ' + child(value[key]));
  }
  return '{' + fields.join(', ') + '}';
}

function interpolate(title, row, index) {
  // Only own keys start a path. A missing child leaves its last resolved parent.
  const keys = Object.keys(row).map((key) => key.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&'));
  const pattern = new RegExp('\\$(?:' + keys.join('|') + ')[.\\w]*', 'g');
  const name = title.replace(pattern, (match) => {
    let value = row;
    for (const key of match.slice(1).split('.')) {
      if (!key || value == null || !Object.hasOwn(value, key)) break;
      value = value[key];
    }
    return Object(value) === value ? pretty(value) : String(value);
  });
  return name.replace('$#', String(index));
}

const placeholder = /%[#Odfijops]/;
const percent = '\uE000rjest-percent\uE001';

function positional(title, args, index) {
  // Only the first occurrence of each index marker is replaced. Format one
  // argument at a time, keeping literal percents out of subsequent passes.
  let name = title.replace('%#', String(index)).replace('%$', String(index + 1));
  for (const arg of args) {
    const token = placeholder.exec(name);
    if (!token) break;
    const value = typeof arg === 'string' ? arg.replaceAll('%', percent) : arg;
    name = token[0] === '%p' ? name.replace('%p', pretty(value)) : format(name, value);
  }
  return name.replaceAll(percent, '%');
}

function taggedRows(header, cells) {
  const line = /^\n\s*(\S[^\n]*)\n/.exec(header)?.[1];
  const keys = line?.split('|').map((key) => key.trim());
  if (!keys || keys.some((key) => !key || /\s/.test(key))) {
    throw new Error(
      'Table headings do not conform to expected format:\n\nheading1 | headingN\n\nReceived:\n\n' +
        pretty(header),
    );
  }
  const remainder = cells.length % keys.length;
  if (remainder) {
    const missing = keys.length - remainder;
    const received = cells.map((value) => '  ' + pretty(value) + ',').join('\n');
    throw new Error(
      `Not enough arguments supplied for given headings:\n${keys.join(' | ')}\n\n` +
        `Received:\nArray [\n${received}\n]\n\nMissing ${missing} argument${missing === 1 ? '' : 's'}`,
    );
  }
  const rows = [];
  for (let i = 0; i < cells.length; i += keys.length)
    rows.push(Object.fromEntries(keys.map((key, j) => [key, cells[i + j]])));
  return rows;
}

function expand(title, table, cells) {
  if (!Array.isArray(table)) {
    throw new TypeError(
      '`.each` must be called with an Array or Tagged Template Literal.\n\nInstead was called with: ' +
        pretty(table) + '\n',
    );
  }
  if (cells.length) {
    return taggedRows(table[0], cells).map((row, i) => [interpolate(title, row, i), [row]]);
  }
  if (table.raw !== undefined) {
    if (!table[0].trim())
      throw new Error('Error: `.each` called with an empty Tagged Template Literal of table data.\n');
    throw new Error(
      'Error: `.each` called with a Tagged Template Literal with no data, ' +
        'remember to interpolate with ${expression} syntax.\n',
    );
  }
  if (!table.length) throw new Error('Error: `.each` called with an empty Array of table data.\n');

  const spread = table.every(Array.isArray);
  const escaped = title.replaceAll('%%', percent);
  // A printf placeholder selects positional formatting even for object tables.
  // Jest treats %$ alone as part of the text in an object template.
  if (
    !spread &&
    !placeholder.test(escaped) &&
    table.every((row) => row !== null && typeof row === 'object')
  ) {
    return table.map((row, i) => [interpolate(title, row, i).replaceAll('%%', '%'), [row]]);
  }
  return table.map((row, i) => {
    const args = spread ? row : [row];
    return [positional(escaped, args, i), args];
  });
}

module.exports = function bindEach(add, supportsDone) {
  return (table, ...cells) => function each(title, fn, timeout) {
    if (typeof title === 'function' && title.name) title = title.name;
    if (typeof title === 'number' || title === undefined) title = String(title);
    if (typeof title !== 'string') {
      throw new TypeError(
        `Invalid first argument, ${String(title)}. It must be a named class, named function, number, or string.`,
      );
    }

    let rows;
    try {
      // Finish formatting before registering anything. A bad table is one
      // failing test, or a collection error when add runs a describe callback.
      rows = expand(title, table, cells);
      if (typeof fn !== 'function') throw new TypeError('`.each` requires a function');
    } catch (error) {
      return add(title, () => {
        throw error;
      });
    }
    for (const [name, args] of rows) {
      const wrapped = supportsDone && fn.length > args.length
        ? (done) => fn(...args, done)
        : () => fn(...args);
      add(name, wrapped, timeout);
    }
  };
};
