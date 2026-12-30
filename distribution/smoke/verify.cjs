'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
function pnpm(args, cwd = __dirname, status = 0) {
  const result = spawnSync('pnpm', args, {cwd, encoding:'utf8', windowsHide:true, shell:process.platform === 'win32',timeout:120000});
  assert.equal(result.status,status, String(result.error || '') + result.stderr + result.stdout);
  return result.stdout.trim();
}
pnpm(['pack','--pack-destination','../smoke'],path.resolve(__dirname,'../package'));
const archives = fs.readdirSync(__dirname).filter(n => n.endsWith('.tgz'));
assert.equal(archives.length,1);
assert.match(archives[0],/^eliasblume-rjest-[a-zA-Z0-9.-]+\.tgz$/);
pnpm(['add','--ignore-scripts','-D','./'+archives[0]]);
const invoke = (...args) => JSON.parse(pnpm(['exec','rjest',...args]));
const doctor = invoke('--doctor');
assert.equal(doctor.worker, 'worker.js');
for (const dep of ['jest','jest-mock','expect','jest-snapshot','@jest/fake-timers','jest-each']) {
  assert.throws(() => require.resolve(dep), { code: 'MODULE_NOT_FOUND' });
}
console.log(doctor);
assert.equal(pnpm(['exec','rjest','--version']), require('../package/package.json').version);
fs.writeFileSync('jest.config.cjs',"module.exports={testMatch:['<rootDir>/*.test.ts'],coverageReporters:['json']};");
fs.writeFileSync('value.ts','export const answer: number = 42;');
fs.writeFileSync('sample.test.ts',"import {answer} from './value';test('works',()=>expect(answer).toBe(42));");
const flags = ['--ci','--roots','.','--no-coverage','--cacheDirectory','custom-cache','--silent','--json'];
const paths = invoke(...flags,'--listTests');
assert.deepEqual(paths.map(file => path.basename(file)), ['sample.test.ts']);
assert.equal(invoke(...flags,'--no-cache').numPassedTests,1);
assert.equal(fs.existsSync('custom-cache'),false);
assert.equal(invoke(...flags).numPassedTests,1);
assert.equal(fs.existsSync('custom-cache/rjest/transforms.sled'),true);
const data = invoke('--ci','--config','jest.config.cjs','--runInBand','--coverage','--json');
assert.equal(data.num_passed_tests,1);
assert.equal(data.success,true);
assert.equal(Object.keys(JSON.parse(fs.readFileSync('coverage/coverage-final.json'))).length,1);
fs.writeFileSync('sample.test.ts', `
  test.each([1, 2])('delayed %i', async (value: number) => {
    jest.useFakeTimers();
    const fn = jest.fn().mockResolvedValue(value);
    setTimeout(() => fn(value), 1);
    await jest.advanceTimersByTimeAsync(1);
    expect(fn).toHaveBeenCalledWith(value);
    await expect(fn.mock.results[0].value).resolves.toBe(value);
    expect('ok').toMatchInlineSnapshot('"ok"');
    jest.useRealTimers();
  });
`);
assert.equal(invoke('--ci','--runInBand','--json').num_passed_tests,2);
// Accessing stdin can make the worker pipe nonblocking on Linux. Force
// a transform reply and a test result larger than a typical pipe buffer.
fs.writeFileSync('large.ts', "export const message: string = '" + 'x'.repeat(160000) + "';");
fs.writeFileSync('sample.test.ts', "void process.stdin; const {message} = require('./large'); test(message,()=>expect(message.length).toBe(160000));");
assert.equal(invoke('--ci','--runInBand','--json').num_passed_tests,1);
// Captured commands must return promptly while the local worker stays alive.
// Exercise the installed package on both Windows and Linux.
delete process.env.CI;
const sessionCheck = spawnSync(process.execPath, ['session.cjs'], {
  cwd: __dirname, encoding: 'utf8', windowsHide: true, timeout: 60000,
});
assert.equal(sessionCheck.status, 0, String(sessionCheck.error || '') + sessionCheck.stderr);
// Start cold in a normal package script. A failed assertion must leave the
// local server available to the next invocation without masking exit code 1.
fs.writeFileSync('sample.test.ts', `
  const fs = require('node:fs');
  test('retry', () => {
    fs.appendFileSync('attempts.txt', process.ppid + '/' + process.pid + '\\n');
    expect(fs.readFileSync('verdict.txt', 'utf8')).toBe('pass');
  });
`);
const retry = ['test','--runTestsByPath','sample.test.ts'];
try {
  pnpm(['test','--daemon-stop']);
  fs.writeFileSync('attempts.txt', '');
  fs.writeFileSync('verdict.txt', 'fail');
  pnpm(retry, __dirname, 1);
  pnpm(retry, __dirname, 1);
  fs.writeFileSync('verdict.txt', 'pass');
  pnpm(retry);
  pnpm([...retry,'--ci']);
  pnpm(retry);
  const attempts = fs.readFileSync('attempts.txt', 'utf8').trim().split('\n');
  assert.equal(attempts.length, 5);
  assert.match(attempts[0], /^\d+\/\d+$/);
  assert.notEqual(attempts[3], attempts[0]);
  assert.deepEqual(attempts.slice(1), [attempts[0], attempts[0], attempts[3], attempts[0]]);
} finally {
  pnpm(['test','--daemon-stop']);
}
fs.writeFileSync('sample.test.ts', `
  test('worker ' + process.pid + ' ' + process.env.RUNNER_SAMPLE, () => {
    expect(1).toBe(1);
  });
`);
const worker = (...args) => {
  const result = invoke('--runInBand','--json', ...args);
  assert.equal(result.num_passed_tests, 1);
  return result.test_results[0].tests[0].name;
};
const originalPath = process.env.PATH;
const originalCall = process.env.CODEX_TOOL_CALL_ID;
try {
  process.env.CODEX_TOOL_CALL_ID = 'first';
  process.env.PATH = originalPath + path.delimiter + './node_modules/.bin';
  const first = worker();
  process.env.CODEX_TOOL_CALL_ID = 'second';
  process.env.PATH = originalPath + path.delimiter + path.resolve('node_modules/.bin');
  assert.equal(worker(), first);
  assert.notEqual(worker('--ci'), first);
  assert.equal(worker(), first);
  process.env.RUNNER_SAMPLE = 'changed';
  try {
    assert.match(worker(), / changed$/);
  } finally {
    pnpm(['exec','rjest','--daemon-stop']);
    delete process.env.RUNNER_SAMPLE;
  }
} finally {
  pnpm(['exec','rjest','--daemon-stop']);
  assert.match(pnpm(['exec','rjest','--daemon-status']), /not running/);
  process.env.PATH = originalPath;
  if (originalCall === undefined) delete process.env.CODEX_TOOL_CALL_ID;
  else process.env.CODEX_TOOL_CALL_ID = originalCall;
}
fs.writeFileSync('sample.test.ts',"test('fails',()=>expect(1).toBe(2));");
const failed = JSON.parse(pnpm(['exec','rjest','--ci','--json'], __dirname, 1));
assert.equal(failed.num_failed_tests,1);
assert.equal(failed.numFailedTests,1);
fs.writeFileSync('sample.test.ts',`
  require('node:fs').writeSync(1, '[12:34:56] log without newline');
  afterAll(() => { throw Error('cleanup failed'); });
  test('works', () => {});
`);
pnpm(['exec','rjest','--ci','--json','--outputFile','reports/result.json'], __dirname, 1);
const report = JSON.parse(fs.readFileSync('reports/result.json'));
assert.equal(report.numFailedTestSuites,1);
assert.equal(report.numFailedTests,0);
assert.equal(report.numPassedTests,1);
assert.match(report.testResults[0].message,/cleanup failed/);
console.log('Packaged runner verified');
