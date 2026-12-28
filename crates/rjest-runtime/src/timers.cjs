'use strict';

const realNow = Date.now;
// Node lazily captures timers when AbortSignal is first accessed. A fake
// timeout captured here would survive clock disposal in the next suite.
void AbortSignal.timeout;

function milliseconds(duration) {
  return typeof duration === 'number' ? duration : duration.total({ unit: 'millisecond' });
}

module.exports = function createTimers(globalObject, load) {
  let timers, clock;
  let disposed = false;

  function useRealTimers() {
    if (!clock) return;
    // Uninstall restores Node's globals but leaves callbacks on the old clock.
    // An async advance still in flight must not run those in the next suite.
    clock.reset();
    clock.uninstall();
    clock = undefined;
  }

  function current() {
    if (!clock) {
      globalObject.console.warn(
        'A function to advance timers was called but the timers APIs are not replaced ' +
          'with fake timers. Call `jest.useFakeTimers()` in this test file.',
      );
    }
    return clock;
  }

  return {
    useFakeTimers(options = {}) {
      if (disposed) return;
      useRealTimers();
      timers ??= load('@sinonjs/fake-timers').withGlobal(globalObject);
      const { advanceTimers, doNotFake, now, timerLimit } = options;
      clock = timers.install({
        now: now ?? realNow(),
        loopLimit: timerLimit || 100_000,
        shouldAdvanceTime: Boolean(advanceTimers),
        advanceTimeDelta: typeof advanceTimers === 'number' ? advanceTimers : undefined,
        shouldClearNativeTimers: true,
        // Node streams need host microtasks even when all other APIs are faked.
        toNotFake: ['nextTick', 'queueMicrotask', ...(doNotFake ?? [])],
      });
    },
    useRealTimers,
    dispose() {
      disposed = true;
      useRealTimers();
    },
    now() {
      return clock?.now ?? realNow();
    },
    getTimerCount() {
      return current()?.countTimers() ?? 0;
    },
    setSystemTime(now) {
      current()?.setSystemTime(now);
    },
    setTimerTickMode(config) {
      current()?.setTickMode(config);
    },
    clearAllTimers() {
      clock?.reset();
    },
    runAllTicks() {
      current()?.runMicrotasks();
    },
    runAllTimers() {
      current()?.runAll();
    },
    async runAllTimersAsync() {
      await current()?.runAllAsync();
    },
    runOnlyPendingTimers() {
      current()?.runToLast();
    },
    async runOnlyPendingTimersAsync() {
      await current()?.runToLastAsync();
    },
    advanceTimersByTime(duration) {
      current()?.tick(milliseconds(duration));
    },
    async advanceTimersByTimeAsync(duration) {
      await current()?.tickAsync(milliseconds(duration));
    },
    advanceTimersToNextFrame() {
      current()?.runToFrame();
    },
    advanceTimersToNextTimer(steps = 1) {
      const active = current();
      for (let i = steps; active && active === clock && i > 0; i--) {
        active.next();
        // One step includes every callback at the same deadline.
        active.tick(0);
        if (!active.countTimers()) break;
      }
    },
    async advanceTimersToNextTimerAsync(steps = 1) {
      const active = current();
      for (let i = steps; active && active === clock && i > 0; i--) {
        await active.nextAsync();
        await active.tickAsync(0);
        if (!active.countTimers()) break;
      }
    },
  };
};
