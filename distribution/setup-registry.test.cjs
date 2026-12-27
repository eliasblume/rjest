'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const win = process.platform === 'win32';

function fixture(t, prefix = 'registry-test-') {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, '.npmrc');
  const helper = path.join(dir, win ? '.pnpm-github-token.cmd' : '.pnpm-github-token');
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, PATH: dir, NPM_CONFIG_USERCONFIG: file };
  const cli = path.join(dir, win ? 'gh.exe' : 'gh');
  fs.writeFileSync(cli, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const stub = path.join(dir, 'stub.cjs');
  fs.writeFileSync(stub, [
    "require('node:child_process').spawnSync = (command, args, options) => {",
    "  require('node:assert/strict').equal(args[0], 'api');",
    "  require('node:assert/strict').equal(options.stdio, 'ignore');",
    "  return { status: Number(process.env.CHECK_EXIT) };",
    "};",
  ].join('\n'));
  const run = (status = 0) => spawnSync(process.execPath, [
    '--require', stub, path.join(__dirname, 'setup-registry.cjs'),
  ], { cwd: dir, env: { ...env, CHECK_EXIT: String(status) }, encoding: 'utf8', windowsHide: true });
  return { run, file, helper };
}

test('a fresh login adds one scope and one user helper', (t) => {
  const { run, file, helper } = fixture(t);
  assert.equal(run().status, 0);
  const once = fs.readFileSync(file, 'utf8');
  assert.match(once, /^@eliasblume:registry=https:\/\/npm\.pkg\.github\.com\n/);
  assert.ok(once.endsWith('//npm.pkg.github.com/:tokenHelper=' + helper.split(path.sep).join('/') + '\n'));
  assert.ok(fs.readFileSync(helper, 'utf8').includes('auth token --hostname github.com'));
  assert.equal(run(1).status, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), once);
});

test('existing credentials and settings survive unchanged', (t) => {
  const { run, file, helper } = fixture(t);
  const existing = 'save-exact=true\r\n//npm.pkg.github.com/:_authToken=sample';
  fs.writeFileSync(file, existing);
  const result = run(1);
  assert.equal(result.status, 0);
  assert.doesNotMatch(result.stdout + result.stderr, /sample/);
  assert.equal(fs.readFileSync(file, 'utf8'), existing + '\r\n@eliasblume:registry=https://npm.pkg.github.com\r\n');
  assert.equal(fs.existsSync(helper), false);
});

test('failed login and conflicting scope leave the profile alone', (t) => {
  const { run, file, helper } = fixture(t);
  assert.equal(run(1).status, 1);
  assert.equal(fs.existsSync(file), false);
  const existing = '@eliasblume:registry=https://example.invalid/';
  fs.writeFileSync(file, existing);
  assert.equal(run().status, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), existing);
  assert.equal(fs.existsSync(helper), false);
});

test('a path that pnpm could split never registers a helper', (t) => {
  const { run, file, helper } = fixture(t, 'profile with spaces-');
  assert.equal(run().status, 1);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(helper), false);
});
