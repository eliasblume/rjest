'use strict';
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');

test('environment aliases follow platform casing and changes stay in their suite', () => {
  const request = (name, code) => JSON.stringify({
    type: 'run', path: path.join(__dirname, name + '.test.js'), code,
  }) + '\n';
  const input = request('first', `
    test('aliases', () => {
      const windows = process.platform === 'win32';
      expect(process.env.Rjest_Sample).toBe(windows ? 'initial' : undefined);
      process.env.rjest_sample = 'other';
      expect(process.env.RJEST_SAMPLE).toBe(windows ? 'other' : 'initial');
      expect(Object.keys(process.env).filter(key => key.toUpperCase() === 'RJEST_SAMPLE'))
        .toHaveLength(windows ? 1 : 2);
      delete process.env.Rjest_Sample;
      expect('RJEST_SAMPLE' in process.env).toBe(!windows);
      process.env.RJEST_NEXT_SAMPLE = 'temp';
      expect(process.env.rjest_next_sample).toBe(windows ? 'temp' : undefined);
    });
  `) + request('second', `
    test('restored', () => {
      expect(process.env.RJEST_SAMPLE).toBe('initial');
      expect(process.env.RJEST_NEXT_SAMPLE).toBeUndefined();
    });
  `);
  const child = spawnSync(process.execPath, [require.resolve('../src/worker.js')], {
    input, encoding: 'utf8', windowsHide: true,
    env: { ...process.env, RJEST_SAMPLE: 'initial' },
  });
  assert.equal(child.status, 0, child.stderr);
  const replies = child.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(replies.map(r => r.passed), [true, true], child.stdout);
});
