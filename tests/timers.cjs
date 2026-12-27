'use strict';

const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const test = require('node:test');
const createTimers = require('../crates/rjest-runtime/src/timers.cjs');
const load = createRequire(require.resolve('../crates/rjest-runtime/src/timers.cjs'));

function open(t, options = { now: 0 }) {
  const timers = createTimers(globalThis, load);
  t.after(timers.dispose);
  timers.useFakeTimers(options);
  return timers;
}

test('real time needs no dependency and advancing without a clock warns', async () => {
  const warnings = [];
  const timers = createTimers({ console: { warn: (s) => warnings.push(s) } }, assert.fail);
  assert.ok(timers.now() > 0);
  timers.clearAllTimers();
  timers.useRealTimers();
  assert.equal(warnings.length, 0);
  assert.equal(timers.getTimerCount(), 0);
  await timers.advanceTimersByTimeAsync(1);
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /useFakeTimers/);
  timers.dispose();
});

test('system time moves deadlines without firing them and exclusions preserve streams', async (t) => {
  const native = { Date, setImmediate, queueMicrotask, nextTick: process.nextTick };
  const timers = open(t, { now: new Date(100), doNotFake: ['setImmediate'] });
  assert.equal(setImmediate, native.setImmediate);
  assert.equal(queueMicrotask, native.queueMicrotask);
  assert.equal(process.nextTick, native.nextTick);
  const text = new Response('body').text();
  const calls = [];
  setTimeout(() => calls.push(Date.now()), 10);
  timers.setSystemTime(new Date(500));
  assert.equal(Date.now(), 500);
  timers.runAllTicks();
  timers.advanceTimersByTime(9);
  assert.deepEqual(calls, []);
  await timers.advanceTimersByTimeAsync(1);
  assert.deepEqual(calls, [510]);
  assert.equal(await text, 'body');
  timers.useFakeTimers({ now: 0, doNotFake: ['Date'] });
  assert.equal(Date, native.Date);
  assert.equal(timers.now(), 0);
});

test('automatic ticking uses the selected interval and stops on mode changes and disposal', (t) => {
  let interval;
  const target = {
    Date, setTimeout, clearTimeout,
    setInterval(callback, ms) {
      interval = { callback, ms };
      return interval;
    },
    clearInterval(handle) {
      assert.equal(handle, interval);
      interval = undefined;
    },
  };
  const timers = createTimers(target, load);
  t.after(timers.dispose);
  timers.useFakeTimers({ now: 0, advanceTimers: 5 });
  assert.equal(target.setTimeout.clock.loopLimit, 100_000);
  assert.equal(interval.ms, 5);
  interval.callback();
  assert.equal(timers.now(), 5);
  timers.setTimerTickMode({ mode: 'manual' });
  assert.equal(interval, undefined);
  timers.useFakeTimers({ advanceTimers: true });
  assert.equal(interval.ms, 20);
  timers.dispose();
  assert.equal(interval, undefined);
  assert.equal(target.Date, Date);
});

test('excluding every fakeable API keeps all host timers native', (t) => {
  const original = { Date, setTimeout, queueMicrotask, nextTick: process.nextTick };
  const doNotFake = Object.keys(load('@sinonjs/fake-timers').timers);
  const timers = open(t, { now: 0, doNotFake });
  assert.equal(Date, original.Date);
  assert.equal(setTimeout, original.setTimeout);
  assert.equal(queueMicrotask, original.queueMicrotask);
  assert.equal(process.nextTick, original.nextTick);
  timers.advanceTimersByTime({ total: ({ unit }) => (unit === 'millisecond' ? 42 : 0) });
  assert.equal(timers.now(), 42);
});

test('stepping groups equal deadlines, handles multiple steps and advances frames', (t) => {
  const timers = open(t);
  const calls = [];
  for (const ms of [3, 3, 7, 9, 16, 20]) setTimeout(() => calls.push(Date.now()), ms);
  timers.advanceTimersToNextTimer();
  assert.deepEqual(calls, [3, 3]);
  timers.advanceTimersToNextTimer(2);
  assert.deepEqual(calls, [3, 3, 7, 9]);
  timers.advanceTimersToNextFrame();
  assert.deepEqual(calls, [3, 3, 7, 9, 16]);
  assert.equal(timers.getTimerCount(), 1);
  timers.clearAllTimers();
  assert.equal(timers.getTimerCount(), 0);
  assert.equal(timers.now(), 0);
});

test('pending timers stop at the original final deadline, runAll includes new work', (t) => {
  const timers = open(t);
  const calls = [];
  setTimeout(() => {
    calls.push(Date.now());
    setTimeout(() => calls.push(Date.now()), 10);
  }, 2);
  timers.runOnlyPendingTimers();
  assert.deepEqual(calls, [2]);
  timers.runAllTimers();
  assert.deepEqual(calls, [2, 12]);
});

test('async methods yield to promises and return no clock value', async (t) => {
  const timers = open(t);
  const calls = [];
  setTimeout(async () => {
    await Promise.resolve();
    calls.push('promise');
    setTimeout(() => calls.push(Date.now()), 2);
  }, 1);
  setTimeout(() => calls.push('same time'), 1);
  assert.equal(await timers.advanceTimersToNextTimerAsync(), undefined);
  assert.deepEqual(calls, ['promise', 'same time']);
  setTimeout(async () => {
    await Promise.resolve();
    setTimeout(() => calls.push(Date.now()), 1);
  }, 4);
  assert.equal(await timers.runOnlyPendingTimersAsync(), undefined);
  assert.deepEqual(calls, ['promise', 'same time', 3]);
  assert.equal(await timers.runAllTimersAsync(), undefined);
  assert.deepEqual(calls, ['promise', 'same time', 3, 6]);
});

test('reinstall and teardown discard pending work and restore global and module timers', async (t) => {
  const nodeTimers = require('node:timers');
  const promises = require('node:timers/promises');
  const originals = { Date, setTimeout, timeout: nodeTimers.setTimeout, delay: promises.setTimeout };
  const timers = open(t);
  let fired = false;
  setTimeout(() => (fired = true), 1);
  const advance = timers.advanceTimersByTimeAsync(2);
  timers.useFakeTimers({ now: 100, advanceTimers: 10 });
  timers.setTimerTickMode({ mode: 'manual' });
  assert.equal(timers.getTimerCount(), 0);
  assert.equal(Date.now(), 100);
  await advance;
  assert.equal(fired, false);
  assert.throws(() => timers.useFakeTimers({ now: 'invalid' }), TypeError);
  assert.equal(Date, originals.Date);
  assert.equal(setTimeout, originals.setTimeout);
  timers.useFakeTimers({ now: 0 });
  timers.dispose();
  assert.equal(nodeTimers.setTimeout, originals.timeout);
  assert.equal(promises.setTimeout, originals.delay);
  const next = open(t, { now: 200 });
  timers.useFakeTimers();
  timers.dispose();
  assert.equal(Date.now(), 200);
  next.useRealTimers();
  assert.equal(Date, originals.Date);
  assert.equal(setTimeout, originals.setTimeout);
});

test('recursive timers respect the configured limit and callback errors propagate', async (t) => {
  const timers = open(t, { now: 0, timerLimit: 3 });
  let calls = 0;
  setInterval(() => calls++, 1);
  assert.throws(() => timers.runAllTimers(), /after running 3 timers/);
  assert.equal(calls, 3);
  timers.clearAllTimers();
  const fail = () => {
    throw new Error('timer failure');
  };
  setTimeout(fail, 1);
  assert.throws(() => timers.advanceTimersByTime(1), /timer failure/);
  setTimeout(fail, 1);
  await assert.rejects(timers.advanceTimersByTimeAsync(1), /timer failure/);
});
