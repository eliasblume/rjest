'use strict';
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { createInterface } = require('node:readline');

const bin = process.env.RJEST_BIN_DIR || path.resolve(__dirname, '../target/release');
const exe = (name) => path.join(bin, name + (process.platform === 'win32' ? '.exe' : ''));

test('parallel cases register consistently, run once and merge in order', {timeout: 60000}, t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'rjest-cases-'));
  const options = {
    cwd, encoding: 'utf8', windowsHide: true, timeout: 15000,
    env: {
      ...process.env, CI: '', RJEST_FALLBACK: '0', RJEST_MAX_WORKERS: '2',
      RJEST_SOCKET: process.platform === 'win32'
        ? '\\\\.\\pipe\\' + path.basename(cwd) : path.join(cwd, 'cases.sock'),
      RJEST_CACHE_DIR: path.join(cwd, 'cache'),
    },
  };
  const write = code => fs.writeFileSync(path.join(cwd, 'cases.test.js'), code);
  const cli = (...args) => spawnSync(exe('jest'), args, options);
  t.after(() => {
    cli('--daemon-stop');
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  fs.writeFileSync(path.join(cwd, 'package.json'), '{}');
  const report = (status, ...args) => {
    const r = cli('--parallelTests', '--maxWorkers=2', '--json', ...args, '--runTestsByPath', 'cases.test.js');
    assert.equal(r.status, status, String(r.error || '') + r.stderr + r.stdout);
    const data = JSON.parse(r.stdout);
    assert.equal(data.success, status === 0);
    assert.equal(data.test_results.length, 1);
    return data;
  };
  const run = (status, ...args) => report(status, ...args).test_results[0].tests;
  const body = "const fs=require('node:fs');const log=s=>fs.appendFileSync('events-'+process.env.JEST_WORKER_ID,s);";
  write(body + [
    "beforeAll(()=>log('A'));afterAll(()=>log('Z'));",
    "beforeEach(()=>log('b'));afterEach(()=>log('e'));",
    "test('duplicate',()=>log('1'));",
    "describe('nested',()=>{beforeAll(()=>log('N'));test('bad',()=>{log('2');expect(2).toBe(1)})});",
    "test.skip('skip',()=>log('!'));test.todo('later');",
    "test('duplicate',()=>log('3'));",
  ].join('\n'));
  const rows = run(1);
  assert.deepEqual(rows.map(t=>t.status), ['passed','failed','skipped','todo','passed']);
  assert.deepEqual(rows.map(t=>t.name), ['duplicate','nested bad','skip','later','duplicate']);
  const events = n => fs.readFileSync(path.join(cwd, 'events-'+n), 'utf8');
  assert.equal(events(1),'Ab1eb3eZ');
  assert.equal(events(2),'ANb2eZ');
  assert.deepEqual(run(0,'-t','duplicate').map(t=>t.status), ['passed','skipped','skipped','skipped','passed']);
  assert.equal(events(2),'ANb2eZ');
  write(body + "test('pid '+process.pid,()=>log('!'));");
  assert.match(report(1).testResults[0].message, /registered different tests/);
  write(body + "if(process.env.JEST_WORKER_ID==='2')throw Error('load failed');test('ok',()=>log('!'));");
  assert.match(report(1).testResults[0].message, /load failed/);
  assert.equal(events(1),'Ab1eb3eZAb1eb3eZ');
  assert.equal(events(2),'ANb2eZ');
  write("test.only('changed',()=>{});test('other',()=>{throw Error('unexpected')})");
  assert.deepEqual(run(0).map(t=>t.status), ['passed','skipped']);
  write("afterAll(()=>{throw Error('cleanup failed')});test('one',()=>{});test('two',()=>{})");
  const cleanup = report(1);
  assert.match(cleanup.testResults[0].message, /cleanup failed/);
  assert.equal(cleanup.numPassedTests, 2);
  assert.equal(cleanup.numFailedTests, 0);
  assert.equal(cleanup.numFailedTestSuites, 1);
  write("test('one',()=>process.exit(1));test('two',()=>{})");
  assert.match(report(1).testResults[0].message, /pipe|worker/i);
  write("test('recovered',()=>{});");
  assert.equal(run(0)[0].status, 'passed');

  write("throw new Error('module load failed')");
  const loaded = cli('--json', '--outputFile', 'reports/results.json');
  assert.equal(loaded.status, 1, loaded.stderr);
  assert.equal(loaded.stdout, '');
  const failed = JSON.parse(fs.readFileSync(path.join(cwd, 'reports/results.json')));
  assert.equal(failed.numRuntimeErrorTestSuites, 1);
  assert.equal(failed.numTotalTests, 0);
  assert.deepEqual(failed.testResults[0].assertionResults, []);
  assert.match(failed.testResults[0].message, /module load failed/);
  assert.match(cli().stdout, /module load failed/);

  write("describe('two words',()=>{test.skip('ignored',()=>{});test('expected failure',()=>{throw Error('assertion failed')})})");
  const failedTest = JSON.parse(cli('--json').stdout);
  const [skipped, assertion] = failedTest.testResults[0].assertionResults;
  assert.equal(failedTest.num_failed_tests, 1);
  assert.equal(failedTest.numFailedTests, 1);
  assert.equal(failedTest.numPendingTests, 1);
  assert.equal(skipped.status, 'pending');
  assert.equal(assertion.fullName, 'two words expected failure');
  assert.deepEqual(assertion.ancestorTitles, ['two words']);
  assert.equal(assertion.title, 'expected failure');
  assert.match(assertion.failureMessages[0], /assertion failed/);
  assert.equal(JSON.parse(cli('--machine').stdout).testResults, undefined);

  // Reuse a single worker while only a re-exported type changes. An interface
  // must not pull in the barrel. A class must retain its constructor identity.
  const put = (file, source) => fs.writeFileSync(path.join(cwd, file), source);
  put('index.ts', "export * from './types'; globalThis.barrelLoaded = true;");
  put('types.ts', 'export interface Options { label: string }');
  put('service.ts', [
    "import { Options } from '.';",
    "const inject = () => () => {};",
    "export class Service { constructor(@inject() private options: Options) {} }",
  ].join('\n'));
  write([
    "test('parameter type', () => {",
    "  const original = Reflect.metadata;",
    "  let metadata;",
    "  Reflect.metadata = (key, value) => () => { if (key === 'design:paramtypes') metadata = value; };",
    "  try {",
    "    require('./service');",
    "    const actual = require('./types').Options;",
    "    expect(metadata[0]).toBe(actual || Object);",
    "    expect(Boolean(globalThis.barrelLoaded)).toBe(Boolean(actual));",
    "  } finally { Reflect.metadata = original; delete globalThis.barrelLoaded; }",
    "});",
  ].join('\n'));
  for (const declaration of ['interface Options {}', 'class Options {}', 'interface Options {}']) {
    put('types.ts', 'export ' + declaration);
    const result = cli('--runInBand', '--json', 'cases.test.js');
    assert.equal(result.status, 0, result.stderr + result.stdout);
  }
});

test('concurrent cold clients start one daemon and run each request once', { timeout: 30000 }, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'rjest-start-'));
  const options = {
    cwd, windowsHide: true, timeout: 15000,
    env: {
      ...process.env, CI: '', RJEST_FALLBACK: '0',
      RJEST_SOCKET: process.platform === 'win32'
        ? '\\\\.\\pipe\\' + path.basename(cwd)
        : path.join(cwd, 'start.sock'),
      RJEST_CACHE_DIR: path.join(cwd, 'cache'),
      RJEST_IDLE_TIMEOUT_SECS: '10',
    },
  };
  t.after(() => {
    spawnSync(exe('jest'), ['--daemon-stop'], options);
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  fs.writeFileSync(path.join(cwd, 'package.json'), '{}');
  fs.writeFileSync(path.join(cwd, 'check.test.js'),
    "test(String(process.pid), () => { require('node:fs').appendFileSync('runs', 'x'); });");
  function run() {
    return new Promise((resolve, reject) => {
      const child = spawn(exe('jest'), ['--json', '--runInBand', '--runTestsByPath', 'check.test.js'], options);
      let out = '', err = '';
      child.on('error', reject);
      child.stdout.on('data', chunk => { out += chunk; });
      child.stderr.on('data', chunk => { err += chunk; });
      child.on('close', code => resolve({ code, out, err }));
      child.stdin.end();
    });
  }
  const runs = await Promise.all(Array.from({ length: 4 }, run));
  const workers = new Set();
  for (const { code, out, err } of runs) {
    assert.equal(code, 0, err);
    const data = JSON.parse(out);
    assert.equal(data.num_passed_tests, 1);
    workers.add(data.test_results[0].tests[0].name);
  }
  assert.equal(workers.size, 1);
  assert.equal(runs.filter(({ err }) => err.includes('Starting rjest daemon')).length, 1);
  assert.equal(fs.readFileSync(path.join(cwd, 'runs'), 'utf8'), 'xxxx');
});

test(
  'native CLI uses isolated configs, shards, coverage and live edits',
  { timeout: 120000 },
  async (t) => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-cli-'));
    const root = path.join(temp, 'project');
    const write = (file, body) => {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), body);
    };
    write('package.json', '{}');
    const options = {
      cwd: root,
      windowsHide: true,
      encoding: 'utf8',
      env: {
        ...process.env,
        CI: '',
        RJEST_FALLBACK: '0',
        RJEST_SOCKET:
          process.platform === 'win32'
            ? '\\\\.\\pipe\\' + path.basename(temp)
            : path.join(temp, 'cli.sock'),
        RJEST_CACHE_DIR: path.join(temp, 'cache'),
        RJEST_MAX_WORKERS: '2',
      },
    };
    const cli = (...args) => spawnSync(exe('jest'), args, { ...options, timeout: 30000 });
    const daemon = spawn(exe('jestd'), [], { ...options, stdio: 'ignore' });
    let watch;
    t.after(async () => {
      if (watch) watch.kill();
      cli('--daemon-stop');
      if (daemon.exitCode === null) daemon.kill();
      await delay(150);
      fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });
    for (let i = 0; !cli('--daemon-status').stdout?.includes('Uptime:'); i++) {
      assert.ok(i < 100, 'daemon did not start');
      await delay(100);
    }
    function run(status, ...args) {
      const result = cli('--json', ...args);
      assert.equal(result.status, status, result.stderr + result.stdout.slice(0, 1000));
      const data = JSON.parse(result.stdout);
      assert.equal(data.success, status === 0);
      return data;
    }
    const config = (pattern) => ({
      rootDir: '.',
      roots: ['<rootDir>/tests'],
      testMatch: ['<rootDir>/tests/' + pattern],
    });
    const defaults = config('*.test.ts');
    write('jest.config.json', JSON.stringify(defaults));
    write('src/value.ts', 'export function read(x: boolean) { return x ? 7 : 9; }');
    write('src/unseen.ts', 'export const unused = 1;');
    const a = "import {read} from '../src/value'; test('first', () => expect(read(true)).toBe(7));";
    write('tests/a.test.ts', a);
    write(
      'tests/b.test.ts',
      "import {read} from '../src/value'; test('second', () => expect(read(false)).toBe(9));",
    );
    write('tests/extra.spec.ts', "test('alternate', () => expect(process.env.CI).toBe('true'));");
    write(
      'alternate.mjs',
      'export default async () => ' + '(' + JSON.stringify(config('*.spec.ts')) + ')',
    );
    assert.equal(run(0, '--ci', '-c', 'alternate.mjs').num_passed_tests, 1);
    assert.equal(run(0).num_passed_tests, 2);
    assert.notEqual(cli('-c', 'missing.cjs').status, 0);
    assert.notEqual(cli('--ci', '--watch').status, 0);
    write('subset.cjs', "module.exports = require('./settings.json')");
    write('settings.json', JSON.stringify(config('b.test.ts')));
    assert.equal(run(0, '--config', 'subset.cjs').test_results[0].tests[0].name, 'second');
    write('settings.json', JSON.stringify(config('a.test.ts')));
    assert.equal(run(0, '--config', 'subset.cjs').test_results[0].tests[0].name, 'first');
    write('invalid.cjs', 'throw Error("broken config")');
    assert.match(cli('-c', 'invalid.cjs').stderr, /broken config/);
    const split = [1, 2].flatMap((n) =>
      run(0, '--shard=' + n + '/2').test_results.map((f) => path.basename(f.path)),
    );
    assert.deepEqual(split.sort(), ['a.test.ts', 'b.test.ts']);
    assert.equal(run(0, '--testPathPatterns', 'a\\.test').num_passed_tests, 1);
    assert.equal(run(0, '--runInBand', '--runTestsByPath', 'tests/b.test.ts').num_passed_tests, 1);
    const reports = {
      ...defaults,
      collectCoverageFrom: ['src/**/*.ts'],
      coverageDirectory: '<rootDir>/out',
      coverageReporters: ['json', 'json-summary', 'lcov', 'text'],
      coverageThreshold: { global: { lines: 100 } },
    };
    write('report.json', JSON.stringify(reports));
    const failed = run(1, '--ci', '--config=report.json', '--coverage', '--maxWorkers=2');
    assert.equal(failed.num_passed_tests, 2);
    assert.match(failed.coverage_report, /threshold 100 missed/);
    const report = JSON.parse(fs.readFileSync(path.join(root, 'out/coverage-final.json')));
    const value = report[path.join(fs.realpathSync.native(root), 'src/value.ts')];
    assert.deepEqual(Object.values(value.b), [[1, 1]]);
    assert.deepEqual(Object.values(value.f), [2]);
    assert.match(fs.readFileSync(path.join(root, 'out/lcov.info'), 'utf8'), /unseen\.ts/);
    reports.coverageThreshold.global.lines = -1;
    write('report.json', JSON.stringify(reports));
    assert.equal(run(0, '--config=report.json', '--coverage', '--runInBand').num_passed_tests, 2);
    assert.equal(run(0).coverage_report, undefined);
    for (const mode of ['--watch', '--watchAll']) {
      watch = spawn(exe('jest'), [mode, '--json', '--config', 'jest.config.json'], {
        ...options,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let errors = '';
      watch.stderr.on('data', (data) => {
        errors += data;
      });
      const lines = createInterface({ input: watch.stdout })[Symbol.asyncIterator]();
      async function readRun() {
        const result = [];
        for (;;) {
          const { value, done } = await lines.next();
          assert.equal(done, false, errors);
          result.push(value);
          if (value === '}') return JSON.parse(result.join('\n'));
        }
      }
      assert.equal((await readRun()).num_passed_tests, 2);
      write('tests/a.test.ts', a.replace('toBe(7)', 'toBe(8)'));
      const bad = await readRun();
      assert.equal(bad.num_failed_tests, 1);
      assert.equal(bad.num_passed_tests, mode === '--watchAll' ? 1 : 0);
      write('src/value.ts', 'export function read(x: boolean) { return x ? 8 : 9; }');
      assert.equal((await readRun()).num_passed_tests, 2);
      write('jest.config.json', '{');
      const deadline = Date.now() + 10000;
      while (!errors.includes('Watch error') && Date.now() < deadline) await delay(50);
      assert.match(errors, /Watch error/);
      write('jest.config.json', JSON.stringify(config('b.test.ts')));
      assert.equal((await readRun()).num_passed_tests, 1);
      watch.kill();
      await delay(150);
      write('tests/a.test.ts', a);
      write('src/value.ts', 'export function read(x: boolean) { return x ? 7 : 9; }');
      write('jest.config.json', JSON.stringify(defaults));
    }
  },
);

test('native discovery, coverage and cache flags stay local to each request', { timeout: 60000 }, t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'rjest-flags-'));
  const options = {
    cwd, encoding: 'utf8', windowsHide: true, timeout: 15000,
    env: {
      ...process.env, CI: '', RJEST_FALLBACK: '0', RJEST_MAX_WORKERS: '1',
      RJEST_SOCKET: process.platform === 'win32'
        ? '\\\\.\\pipe\\' + path.basename(cwd) : path.join(cwd, 'flags.sock'),
      RJEST_CACHE_DIR: path.join(cwd, 'default-cache'),
    },
  };
  const cli = (...args) => spawnSync(exe('jest'), args, options);
  t.after(() => {
    cli('--daemon-stop');
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const ok = (...args) => {
    const result = cli(...args);
    assert.equal(result.status, 0, String(result.error || '') + result.stderr + result.stdout);
    return result.stdout.trim();
  };
  const write = (file, content) => fs.writeFileSync(path.join(cwd, file), content);
  for (const sub of ['a', 'b']) fs.mkdirSync(path.join(cwd, sub));
  write('package.json', '{}');
  write('jest.config.cjs', "module.exports={ roots:['<rootDir>/a'],collectCoverage:true,setupFiles:['<rootDir>/setup.js'] };");
  write('setup.js', "require('node:fs').writeFileSync(require('node:path').join(__dirname, 'started'), 'yes');");
  write('a/one.test.ts', "throw Error('must never execute while listing');");
  write('b/two.test.ts', "import { value } from './value'; test('value',()=>expect(value).toBe(42));");
  write('b/value.ts', "export const value: number = 42;");
  const names = (...args) => JSON.parse(ok('--listTests', '--json', ...args)).map(file => {
    assert.ok(path.isAbsolute(file));
    return path.basename(file);
  });
  assert.deepEqual(names(), ['one.test.ts']);
  write('projects.cjs', "module.exports={projects:['<rootDir>/a','<rootDir>/b']};");
  assert.deepEqual(names('--config', 'projects.cjs'), ['one.test.ts', 'two.test.ts']);
  assert.deepEqual(names('--config', 'projects.cjs', '--runTestsByPath', 'b/two.test.ts'), ['two.test.ts']);
  assert.equal(ok('--listTests', '--roots=<rootDir>/b'), path.join(fs.realpathSync.native(cwd), 'b', 'two.test.ts'));
  assert.deepEqual(names('--roots', 'a', 'b'), ['one.test.ts', 'two.test.ts']);
  assert.deepEqual(names('--roots=b', '--runTestsByPath', 'b/two.test.ts'), ['two.test.ts']);
  assert.deepEqual(names('--roots=b', '--runTestsByPath', 'a/one.test.ts'), []);
  assert.deepEqual(names('--roots=b', '--runTestsByPath', 'b/missing.test.ts'), ['missing.test.ts']);
  assert.deepEqual(names('--roots', 'a', 'b', '--shard=1/2').concat(
    names('--roots', 'a', 'b', '--shard=2/2')).sort(), ['one.test.ts', 'two.test.ts']);
  assert.deepEqual(names('--roots', '<rootDir>/b', '--findRelatedTests', 'b/value.ts'), ['two.test.ts']);
  assert.deepEqual(names('--roots', 'b', '--testPathIgnorePatterns=two'), []);
  assert.deepEqual(names('--roots', 'b', '--testPathPatterns=two'), ['two.test.ts']);
  assert.equal(path.basename(ok('--listTests', '--roots=b')), 'two.test.ts');
  assert.equal(ok('--listTests', '--json', '--outputFile=out/paths.json'), '');
  assert.equal(path.basename(JSON.parse(fs.readFileSync(path.join(cwd, 'out/paths.json')))[0]), 'one.test.ts');
  assert.equal(fs.existsSync(path.join(cwd, 'started')), false);
  assert.notEqual(cli('--listTests', '--roots=missing').status, 0);
  const flags = ['--roots=b', '--no-coverage', '--silent', '-i', '--json'];
  const run = (...args) => {
    const data = JSON.parse(ok(...flags, ...args));
    assert.equal(data.numPassedTests, 1);
    assert.equal(data.numTotalTestSuites, 1);
  };
  const cache = path.join(cwd, 'custom cache');
  run('--cacheDirectory', cache, '--no-cache');
  assert.equal(fs.existsSync(cache), false);
  assert.equal(fs.existsSync(path.join(cwd, 'started')), true);
  assert.equal(fs.existsSync(path.join(cwd, 'coverage')), false);
  run('--cacheDirectory=custom cache');
  assert.equal(fs.existsSync(path.join(cache, 'rjest', 'transforms.sled')), true);
  const standard = path.join(cwd, 'default-cache', 'rjest', 'transforms.sled');
  assert.equal(fs.existsSync(standard), false);
  run();
  assert.equal(fs.existsSync(standard), true);
  // These must hit the same open database, including on Windows verbatim paths.
  run('--cacheDirectory', options.env.RJEST_CACHE_DIR);
  run('--cacheDirectory=./default-cache');
  assert.deepEqual(names(), ['one.test.ts']);
});
