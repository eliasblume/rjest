'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

const targets = ['linux-x64','linux-arm64','win32-x64','win32-arm64'];
const root = path.resolve(__dirname, '..');
const out = path.join(__dirname, 'package');
const platform = process.argv[2];
const runtime = 'crates/rjest-runtime/src';
fs.mkdirSync(path.join(out, runtime), {recursive:true});
assert.deepEqual(require('./package/package.json').dependencies,
  require('../crates/rjest-runtime/package.json').dependencies);
const files = ['load-config.js','worker.js','assertions.cjs','expect.cjs','mocks.cjs','timers.cjs','snapshots.cjs','suite.cjs','each.cjs','modules.cjs','coverage.cjs'];
for (const name of files) {
  fs.copyFileSync(path.join(root,runtime,name), path.join(out,runtime,name));
}
assert.deepEqual(fs.readdirSync(path.join(out,runtime)).sort(), files.slice().sort());
fs.copyFileSync(path.join(root,'LICENSE'), path.join(out,'LICENSE'));
fs.chmodSync(path.join(out,'rjest.cjs'), 0o755);
if (platform === 'all') {
  assert.deepEqual(fs.readdirSync(path.join(out,'bin')).sort(), targets.slice().sort());
} else {
  assert.equal(platform, process.platform + '-' + process.arch);
  assert(targets.includes(platform));
}
for (const target of platform === 'all' ? targets : [platform]) {
  const dir = path.join(out,'bin',target);
  fs.mkdirSync(dir,{recursive:true});
  const names = ['jest','jestd'].map(name => name + (target.startsWith('win32') ? '.exe' : ''));
  for (const name of names) {
    const dest = path.join(dir,name);
    if (platform !== 'all') fs.copyFileSync(path.join(root,'target/release',name),dest);
    assert(fs.lstatSync(dest).isFile() && fs.statSync(dest).size > 10000);
    fs.chmodSync(dest,0o755);
  }
  assert.deepEqual(fs.readdirSync(dir).sort(), names);
}
