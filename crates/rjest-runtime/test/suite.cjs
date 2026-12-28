'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const createSuite = require('../src/suite.cjs');

test('sync failures still run cleanup and do not poison following tests', async () => {
  const suite = createSuite({});
  const events = [];
  const { beforeEach, afterEach, test: it } = suite.globals;
  beforeEach(function () { this.n = 1; });
  afterEach(function () { events.push(this.n); });
  it('throws', function () { this.n++; throw new Error('thrown'); });
  it('bad return', () => 1);
  it('throwing then', () => ({ get then() { throw new Error('getter'); } }));
  it('ok', () => {});
  const results = await suite.run();
  assert.deepEqual(events, [2, 1, 1, 1]);
  assert.deepEqual(results.map(r => r.status), ['failed', 'failed', 'failed', 'passed']);
  assert.equal(results[0].error.message, 'thrown');
  assert.match(results[1].error.message, /promise or undefined/);
  assert.equal(results[2].error.message, 'getter');
});

test('callback and promise deadlines still report the failing step', async () => {
  const suite = createSuite({ testTimeout: 10 });
  const { describe, beforeEach, test: it } = suite.globals;
  it('promise', () => new Promise(() => {}));
  it('callback', done => {});
  it('double callback', done => { done(); done(); });
  it('throw after callback', done => { done(); throw new Error('late'); });
  it('rejection', () => Promise.reject(new Error('rejected')));
  it('done', done => done());
  describe('nested', () => {
    beforeEach(() => new Promise(() => {}));
    it('never reached', () => { throw new Error('unexpected'); });
  });
  const results = await suite.run();
  assert.match(results[0].error.message, /timeout of 10 ms for test/);
  assert.match(results[1].error.message, /timeout of 10 ms for test/);
  assert.match(results[2].error.message, /only once/);
  assert.equal(results[3].error.message, 'late');
  assert.equal(results[4].error.message, 'rejected');
  assert.equal(results[5].status, 'passed');
  assert.match(results[6].error.message, /timeout of 10 ms for beforeEach/);
});
