'use strict';

const fs = require('node:fs');
const path = require('node:path');

const createExpect = require('./expect.cjs');
const realNow = Date.now;
const snapshotMatchers = [
  'toMatchSnapshot',
  'toMatchInlineSnapshot',
  'toThrowErrorMatchingSnapshot',
  'toThrowErrorMatchingInlineSnapshot',
];

module.exports = function createAssertions({ testPath, updateSnapshot, globalObject }) {
  // A fresh instance owns the file's matchers, assertion counts and serializers.
  const expect = createExpect();
  expect.setState({ testPath, suppressedErrors: [] });
  const snapshotPath = path.join(path.dirname(testPath), '__snapshots__', path.basename(testPath) + '.snap');
  let snapshots, mocker, timers;

  function loadSnapshots() {
    return (snapshots ??= require('./snapshots.cjs')({ snapshotPath, testPath, updateSnapshot }));
  }

  const matchers = {};
  for (const name of snapshotMatchers) {
    matchers[name] = function (...args) {
      return loadSnapshots().matchers[name].apply(this, args);
    };
  }
  expect.extend(matchers);
  expect.addSnapshotSerializer = (serializer) => loadSnapshots().addSerializer(serializer);

  function beforeTest(fullName, legacyName) {
    expect.setState({
      currentTestName: fullName,
      legacyTestName: legacyName,
      assertionCalls: 0,
      numPassingAsserts: 0,
      expectedAssertionsNumber: null,
      isExpectingAssertions: false,
      suppressedErrors: [],
    });
  }

  function afterTest() {
    // Snapshot matchers defer failures so multiple snapshots can run in one test.
    const { suppressedErrors } = expect.getState();
    const counts = expect.extractExpectedAssertionsErrors();
    expect.setState({ currentTestName: undefined, legacyTestName: undefined, suppressedErrors: [] });
    if (suppressedErrors.length) throw suppressedErrors[0];
    if (counts.length) throw counts[0].error;
  }

  function finish(tests = []) {
    // A suite that removed every snapshot assertion can still have an obsolete file.
    if (!snapshots && !fs.existsSync(snapshotPath))
      return { matched: 0, added: 0, updated: 0, unmatched: 0 };
    return loadSnapshots().finish(tests);
  }

  function getMocker() {
    return (mocker ??= require('./mocks.cjs')(globalObject));
  }

  function getTimers() {
    return (timers ??= require('./timers.cjs')(globalObject, require));
  }

  const jest = {
    // The test and the timer implementation share the same patched Node global.
    getRealSystemTime: realNow,
    now: () => (timers ? timers.now() : realNow()),
    getTimerCount: () => getTimers().getTimerCount(),
    useFakeTimers(options = {}) {
      getTimers().useFakeTimers(options);
      return this ?? jest;
    },
    useRealTimers() {
      timers?.useRealTimers();
      return this ?? jest;
    },
  };
  for (const method of ['fn', 'spyOn', 'isMockFunction', 'mocked']) {
    jest[method] = (...args) => getMocker()[method](...args);
  }
  jest.replaceProperty = (object, key, value) => {
    // SWC exposes named constants as live getters. Replace the getter for
    // the duration of the mock and let the normal spy registry restore it.
    const descriptor = object?.__esModule && Object.getOwnPropertyDescriptor(object, key);
    if (
      descriptor?.configurable &&
      descriptor.get &&
      !descriptor.set &&
      typeof object[key] !== 'function'
    ) {
      const spy = getMocker().spyOn(object, key, 'get').mockReturnValue(value);
      return {
        replaceValue(next) {
          spy.mockReturnValue(next);
          return this;
        },
        restore() {
          spy.mockRestore();
        },
      };
    }
    return getMocker().replaceProperty(object, key, value);
  };
  for (const method of ['clearAllMocks', 'resetAllMocks', 'restoreAllMocks']) {
    jest[method] = function () {
      mocker?.[method]();
      return this ?? jest;
    };
  }
  for (const method of [
    'setSystemTime',
    'setTimerTickMode',
    'clearAllTimers',
    'runAllTicks',
    'runAllTimers',
    'runOnlyPendingTimers',
    'advanceTimersByTime',
    'advanceTimersToNextTimer',
    'advanceTimersToNextFrame',
  ]) {
    jest[method] = function (...args) {
      getTimers()[method](...args);
      return this ?? jest;
    };
  }
  for (const method of [
    'runAllTimersAsync',
    'runOnlyPendingTimersAsync',
    'advanceTimersByTimeAsync',
    'advanceTimersToNextTimerAsync',
  ]) {
    jest[method] = (...args) => getTimers()[method](...args);
  }

  function dispose() {
    try {
      mocker?.restoreAllMocks();
    } finally {
      timers?.dispose();
    }
  }

  function mockExports(value) {
    return getMocker().mockExports(value);
  }
  return { expect, jest, beforeTest, afterTest, finish, dispose, mockExports };
};
