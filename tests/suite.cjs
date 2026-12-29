'use strict';

// Run with pnpm exec node --test tests/suite.cjs.
const assert = require('node:assert/strict');
const check = require('node:test');
const createSuite = require('../crates/rjest-runtime/src/suite.cjs');

check(
  'collection precedes execution, hooks surround each test and callbacks see its full name',
  async () => {
    const events = [];
    const log = (event) => async () => {
      await Promise.resolve();
      events.push(event);
    };
    const suite = createSuite({
      beforeTest: (name) => log('start ' + name)(),
      afterTest: (name) => log('finish ' + name)(),
    });
    const { describe, it, beforeEach, afterEach, beforeAll, afterAll } = suite.globals;
    describe('outer', () => {
      beforeAll(log('outer setup'));
      afterAll(log('outer cleanup'));
      describe('inner', () => {
        it('one', async function () {
          await log('one')();
          assert.equal(this.used, false);
          this.used = true;
        });
        beforeEach(log('inner before'));
        afterEach(log('inner after 1'));
        afterEach(log('inner after 2'));
        afterAll(log('inner cleanup'));
      });
      it('two', log('two'));
    });
    beforeEach(function () {
      assert.equal(this.used, undefined);
      this.used = false;
      events.push('before');
    });
    afterEach(log('after'));
    assert.deepEqual(events, []);
    assert.deepEqual(
      (await suite.run()).map((t) => t.status),
      ['passed', 'passed'],
    );
    assert.deepEqual(events, [
      'outer setup',
      'start outer inner one',
      'before',
      'inner before',
      'one',
      'inner after 1',
      'inner after 2',
      'after',
      'finish outer inner one',
      'inner cleanup',
      'start outer two',
      'before',
      'two',
      'after',
      'finish outer two',
      'outer cleanup',
    ]);
  },
);

check(
  'focus and case-insensitive name filtering suppress inactive hooks and keep report order',
  async () => {
    const suite = createSuite({ testNamePattern: '^SUITE ' });
    const { describe, test, beforeAll, afterAll, xdescribe, fit, xit } = suite.globals;
    const events = [];
    const never = () => {
      events.push('unexpected');
    };
    describe('suite', () => {
      beforeAll(never);
      test('unfocused', never);
      afterAll(never);
    });
    xdescribe('suite', () => fit('disabled', never));
    describe.only('unmatched', () => {
      beforeAll(never);
      test('filtered', never);
    });
    describe.only('suite', () => {
      describe('nested', () =>
        test('selected', () => {
          events.push('selected');
        }));
      xit('skip', never);
      test.todo('later');
    });
    assert.deepEqual(
      (await suite.run()).map((t) => [t.name, t.status]),
      [
        ['suite unfocused', 'skipped'],
        ['suite disabled', 'skipped'],
        ['unmatched filtered', 'skipped'],
        ['suite nested selected', 'passed'],
        ['suite skip', 'skipped'],
        ['suite later', 'todo'],
      ],
    );
    assert.deepEqual(events, ['selected']);
  },
);

check('setup and assertion errors cannot hide failures or prevent cleanup', async () => {
  const events = [];
  const suiteErrors = [];
  const suite = createSuite({
    suiteErrors,
    beforeTest(name) {
      if (name === 'init') throw new Error('init failed');
    },
    async afterTest(name) {
      events.push('finish ' + name);
      if (name === 'bad body') throw new Error('assertions');
    },
  });
  const { describe, test, beforeEach, afterEach, beforeAll, afterAll } = suite.globals;
  const never = () => {
    events.push('unexpected');
  };
  describe('setup', () => {
    beforeAll(async () => {
      throw new Error('all failed');
    });
    beforeEach(never);
    test('one', never);
    test('two', never);
    afterAll(() => {
      events.push('all cleaned');
    });
  });
  describe('each', () => {
    beforeEach(() => {
      throw new Error('each failed');
    });
    beforeEach(never);
    test('three', never);
  });
  test('init', never);
  describe('bad', () => {
    test('body', () => {
      throw 'body failed';
    });
    afterEach(async () => {
      throw new Error('cleanup failed');
    });
    afterAll(() => {
      throw new Error('teardown failed');
    });
  });
  afterEach(() => {
    events.push('clean');
  });
  test('ok', () => {});
  const results = await suite.run();
  assert.deepEqual(
    results.map((t) => t.error?.message),
    [
      'all failed',
      'all failed',
      'each failed',
      'init failed',
      'body failed\n\ncleanup failed\n\nassertions',
      undefined,
    ],
  );
  assert.equal(suiteErrors.length, 1);
  assert.match(suiteErrors[0].message, /afterAll hook: teardown failed/);
  assert.equal(results.at(-1).status, 'passed');
  assert.deepEqual(events, [
    'clean',
    'finish setup one',
    'clean',
    'finish setup two',
    'all cleaned',
    'clean',
    'finish each three',
    'clean',
    'finish init',
    'clean',
    'finish bad body',
    'clean',
    'finish ok',
  ]);
});

check(
  'done, promises, default and explicit deadlines all settle before the next test',
  { timeout: 5000 },
  async () => {
    const suite = createSuite({ testTimeout: 1000 });
    const { test, describe, beforeEach, afterEach } = suite.globals;
    let cleaned = 0;
    const never = () => new Promise(() => {});
    test('callback', (done) => {
      setImmediate(done);
    }, 1000);
    test('error', (done) => done(new Error('callback error')));
    test('twice', (done) => {
      done();
      done();
    });
    test('throw', (done) => {
      done();
      throw new Error('after done');
    });
    test('mixed', async (done) => done());
    test('invalid', () => 1);
    test('late registration', () => test('nested', () => {}));
    test('hang', never);
    test('missing done', (done) => {}, 8);
    describe('hook', () => {
      beforeEach(never, 9);
      test('hang', () => {});
    });
    afterEach(() => {
      cleaned++;
    });
    suite.setTimeout(7);
    const results = await suite.run();
    assert.equal(cleaned, 10);
    assert.equal(results[0].status, 'passed');
    const failures = [
      /callback error/,
      /only once/,
      /after done/,
      /taking done/,
      /promise or undefined/,
      /defined before/,
      /timeout of 7 ms/,
      /timeout of 8 ms/,
      /timeout of 9 ms for beforeEach/,
    ];
    failures.forEach((pattern, i) => {
      assert.equal(results[i + 1].status, 'failed');
      assert.match(results[i + 1].error.message, pattern);
    });
  },
);

check('empty and invalid collections fail explicitly', async () => {
  const suite = createSuite({});
  assert.throws(() => suite.globals.describe('async', async () => {}), /synchronous/);
  assert.throws(
    () => suite.globals.describe('empty', () => suite.globals.beforeEach(() => {})),
    /at least one test/,
  );
  assert.throws(() => suite.globals.test('missing'), /requires a function/);
  assert.throws(() => createSuite({ testNamePattern: '[' }), SyntaxError);
  await assert.rejects(suite.run(), /at least one test/);
});

check('each formats tables, preserves arguments and handles done and modifiers', async () => {
  const suite = createSuite({});
  const { describe, it } = suite.globals;
  const rows = Object.freeze([Object.freeze(['x', 2])]);
  const seen = [];
  describe.each([{ id: 'group' }])('$id $#', ({ id }) => {
    it.only.each(rows)('%# %s %i', (value, n, done) => {
      seen.push([id, value, n]);
      done();
    });
    it.only.each`
      a    | b
      ${1} | ${2}
    `('$a + $b', ({ a, b }) => {
      seen.push(a + b);
    });
    it.skip.each([1])('skip %i', () => assert.fail());
  });
  assert.deepEqual(
    (await suite.run()).map((t) => [t.name, t.status]),
    [
      ['group 0 0 x 2', 'passed'],
      ['group 0 1 + 2', 'passed'],
      ['group 0 skip 1', 'skipped'],
    ],
  );
  assert.deepEqual(seen, [['group', 'x', 2], 3]);
});

check('each formats positional values and reserves index and escaped tokens', async () => {
  const suite = createSuite({});
  const { test } = suite.globals;
  const row = ['%i', '2', '3.25px', '07px', { ok: true }, [1], [1], { z: [1], a: 'x' }];
  test.each([row])('%%s %s %d %f %i %j %o %O %p %% %# %$ %s', (...args) => {
    assert.deepEqual(args, row);
  });
  test.each([['a', 'extra'], ['b']])('%#/%$ %s', () => {});
  test.each([[]])('%%# %%$ %$ %# %s', (...args) => assert.deepEqual(args, []));
  test.each([[1, 2]])('%# %# %$ %$ %s', () => {});
  test.each([1])(function named() {}, () => {});
  test.each([1])(123, () => {});
  const results = await suite.run();
  assert.deepEqual(results.map((t) => t.name), [
    '%s %i 2 3.25 7 {"ok":true} [ 1, [length]: 1 ] [ 1 ] {"a": "x", "z": [Array]} % 0 1 %s',
    '0/1 a',
    '1/2 b',
    '%# %$ 1 0 %s',
    '0 %# 1 %$ 1 2',
    'named',
    '123',
  ]);
  assert.ok(results.every((t) => t.status === 'passed'));
});

check('each passes mixed rows as single values and prints shallow and circular data', async () => {
  const suite = createSuite({});
  const circular = {};
  circular.self = circular;
  const rows = [
    null, undefined, true, -0, 4n, 'a"b', [1, { n: 1 }], circular,
    new Map([['a', 1]]), new Set([1, 2]), new Date(0), /ab/i, function sample() {},
  ];
  const seen = [];
  suite.globals.test.each(rows)('%p', (...args) => {
    seen.push(args);
  });
  assert.deepEqual((await suite.run()).map((t) => t.name), [
    'null', 'undefined', 'true', '-0', '4n', '"a\\"b"', '[1, [Object]]', '{"self": [Circular]}',
    'Map {"a" => 1}', 'Set {1, 2}', '1970-01-01T00:00:00.000Z', '/ab/i', '[Function sample]',
  ]);
  assert.deepEqual(seen, rows.map((value) => [value]));
});

check('object titles resolve own paths, fall back to parents and respect printf mode', async () => {
  const suite = createSuite({});
  const { test } = suite.globals;
  const row = Object.assign(Object.create({ inherited: 1 }), {
    name: 'red', data: { x: [4, 5] }, empty: null, enabled: false,
  });
  test.each([row])(
    '$# $name $data.x.0 $data.y $empty.z $enabled $inherited $unknown %%s %$',
    (value) => assert.equal(value, row),
  );
  test.each([{ a: 2 }])('$a %# %$ %j', () => {});
  const results = await suite.run();
  assert.deepEqual(results.map((t) => t.name), [
    '0 red 4 {"x": [Array]} null false $inherited $unknown %s %$',
    '$a 0 1 {"a":2}',
  ]);
  assert.ok(results.every((t) => t.status === 'passed'));
});

check('tagged describe and test tables honor focus, skip and callback arity', async () => {
  const suite = createSuite({});
  const { test, describe, xdescribe, fit, xtest } = suite.globals;
  const seen = [];
  const never = () => assert.fail();
  xdescribe.each([1])('skip %i', () => fit.each([2])('nested %i', never));
  test.each(['other'])('%s', never);
  describe.only.each`
    label  | meta
    ${'A'} | ${{ id: 1 }}
    ${'B'} | ${{ id: 2 }}
  `('$# $label $meta.id', ({ label }, extra) => {
    assert.equal(extra, undefined);
    test.each`
      color  | value
      ${'red'} | ${42}
    `('$color $value %% %#', (row, done) => {
      seen.push([label, row]);
      setImmediate(done);
    });
    xtest.each([1])('ignored %i', never);
  });
  assert.deepEqual((await suite.run()).map((t) => [t.name, t.status]), [
    ['skip 1 nested 2', 'skipped'],
    ['other', 'skipped'],
    ['0 A 1 red 42 %% %#', 'passed'],
    ['0 A 1 ignored 1', 'skipped'],
    ['1 B 2 red 42 %% %#', 'passed'],
    ['1 B 2 ignored 1', 'skipped'],
  ]);
  assert.deepEqual(seen, [
    ['A', { color: 'red', value: 42 }],
    ['B', { color: 'red', value: 42 }],
  ]);
});

check('each propagates per-row failures, promise returns and callback deadlines', async () => {
  const suite = createSuite({});
  const { test } = suite.globals;
  test.each([[1], [2, 3]])('row %#', (n, next) => {
    if (n === 1) next(new Error('row failed'));
    else assert.equal(next, 3);
  });
  test.each([1])('mixed', async (value, done) => done());
  test.each([1])('timeout', (value, done) => {}, 8);
  test.each([1])('promise', async () => {
    throw new Error('rejected');
  });
  const results = await suite.run();
  assert.match(results[0].error.message, /row failed/);
  assert.equal(results[1].status, 'passed');
  assert.match(results[2].error.message, /taking done/);
  assert.match(results[3].error.message, /timeout of 8 ms/);
  assert.match(results[4].error.message, /rejected/);
});

check('bad tables register one failure without partially collecting their rows', async () => {
  const suite = createSuite({});
  const { test, describe } = suite.globals;
  const never = () => assert.fail();
  assert.throws(() => describe.each([])('empty group', never), /empty Array/);
  assert.throws(() => test.each([1])({}, never), /Invalid first argument/);
  test.each([])('empty', never);
  test.each(null)('invalid', never);
  test.each``('empty tag', never);
  test.each`a | b`('no cells', never);
  test.each`bad header
    ${1}`('bad headings', never);
  test.each`
    a | b | c
    ${1}
  `('short row', never);
  test.each([1])('missing callback');
  test.each([1, 2n])('json %j', never);
  test.skip.each([])('skipped', never);
  test('valid', () => {});
  const results = await suite.run();
  const failures = [
    /empty Array/, /Array or Tagged Template Literal/, /empty Tagged Template Literal/,
    /no data/, /headings do not conform/, /Missing 2 arguments/, /requires a function/, /BigInt/,
  ];
  failures.forEach((pattern, i) => {
    assert.equal(results[i].status, 'failed');
    assert.match(results[i].error.message, pattern);
  });
  assert.equal(results[7].name, 'json %j');
  assert.equal(results[8].status, 'skipped');
  assert.equal(results[9].status, 'passed');
  assert.equal(results.length, 10);
});
