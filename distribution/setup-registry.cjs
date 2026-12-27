'use strict';

// Run from a trusted directory as the developer. Only pnpm invokes the helper.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const home = os.homedir();
const file = path.join(home, '.npmrc');

function installHelper() {
  const win = process.platform === 'win32';
  const gh = process.env.PATH.split(path.delimiter)
    .filter(dir => path.isAbsolute(dir))
    .map(dir => path.join(dir, win ? 'gh.exe' : 'gh'))
    .find(p => fs.existsSync(p) && fs.statSync(p).isFile());
  if (!gh) throw Error('Install GitHub CLI (gh) and sign in first.');
  const helper = path.join(home, win ? '.pnpm-github-token.cmd' : '.pnpm-github-token');
  // pnpm can split a helper path at whitespace and run the wrong command.
  if (/[\s"'$\x60#;]/.test(helper))
    throw Error('pnpm needs a simple helper path without spaces. Use the release URL instead.');
  if (/[\r\n]/.test(gh + helper) || (win && /[%!"^&|<>]/.test(gh + helper)))
    throw Error('Unsupported characters in the GitHub CLI or home directory path.');

  // Check the saved login, ignoring temporary environment credentials.
  const env = { ...process.env };
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  const check = spawnSync(gh, [
    'api', '--hostname', 'github.com', 'users/eliasblume/packages/npm/rjest', '--silent',
  ], { cwd: home, env, windowsHide: true, stdio: 'ignore' });
  if (check.status !== 0)
    throw Error('GitHub CLI cannot read the package. Check browser sign-in and read:packages.');

  const script = win
    ? '@echo off\r\nsetlocal\r\nset "GH_TOKEN="\r\nset "GITHUB_TOKEN="\r\n"' + gh + '" auth token --hostname github.com\r\n'
    : "#!/bin/sh\nunset GH_TOKEN GITHUB_TOKEN\nexec '" + gh.replaceAll("'", "'\\''") + "' auth token --hostname github.com\n";
  if (fs.existsSync(helper)) {
    if (!fs.lstatSync(helper).isFile() || fs.readFileSync(helper, 'utf8') !== script)
      throw Error('A different helper already exists. Review it before changing your setup.');
  } else {
    fs.writeFileSync(helper, script, { flag: 'wx', mode: 0o700 });
  }
  return '//npm.pkg.github.com/:tokenHelper=' + (win ? helper.replaceAll('\\', '/') : helper);
}

function setup() {
  const custom = process.env.NPM_CONFIG_USERCONFIG || process.env.npm_config_userconfig;
  if (custom && path.resolve(custom) !== file) throw Error('A custom npm user config is active. Check it first.');
  if (fs.existsSync(file) && !fs.lstatSync(file).isFile()) throw Error('Expected a regular ~/.npmrc file.');
  const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const settings = current.split(/\r?\n/).map(line => line.trim());
  const scopes = settings.filter(line => /^@eliasblume:registry\s*=/i.test(line));
  if (scopes.some(line => !/^@eliasblume:registry\s*=\s*https:\/\/npm\.pkg\.github\.com\/?$/i.test(line)))
    throw Error('A different registry is configured for @eliasblume. No changes made.');
  const additions = scopes.length ? [] : ['@eliasblume:registry=https://npm.pkg.github.com'];
  if (!settings.some(line => /^\/\/npm\.pkg\.github\.com\/?:(_authToken|tokenHelper|_auth|username|_password)\s*=/i.test(line)))
    additions.push(installHelper());
  if (additions.length) {
    const eol = current.includes('\r\n') ? '\r\n' : '\n';
    const separator = current && !current.endsWith('\n') ? eol : '';
    fs.appendFileSync(file, separator + additions.join(eol) + eol, { mode: 0o600 });
  }
  console.log('Check access with pnpm view @eliasblume/rjest version');
}

try {
  setup();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
