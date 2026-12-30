# @eliasblume/rjest

Prebuilt rjest with the native SWC worker enabled. The only CLI name is
`rjest`, so your existing `jest` command stays available. This is an
independent preview based on [neul-labs/rjest](https://github.com/neul-labs/rjest).
Use Node 24. The worker runs without a Jest installation. The package includes the CLI, daemon and runtime
for Linux glibc and Windows on x64 and arm64. No install hooks or
runtime downloads are required.

## Install

Install from [public npm](https://www.npmjs.com/package/@eliasblume/rjest).
No registry credentials are required. If you previously used GitHub Packages
for this preview, remove its `@eliasblume:registry` override first. Keep
credentials and scope settings for your other packages.

```sh
pnpm add -D -E @eliasblume/rjest
pnpm exec rjest --doctor
pnpm exec rjest
```

To keep `pnpm test`, set the `test` script to `rjest`. Projects using Jest for comparisons or explicit fallback can keep it installed separately.

## Common commands

Use `pnpm exec rjest --ci --json --outputFile reports/tests.json` for CI reporters.
The report includes Jest's totals, `testResults` and `assertionResults`, alongside
the original rjest keys. A module load or teardown failure can fail a suite
without failing a test. Check the process exit code and the suite's `message`.

```sh
pnpm exec rjest --runTestsByPath src/example.test.ts -t "handles empty input"
pnpm exec rjest --listTests --roots src test --json
pnpm exec rjest --silent --no-cache --no-coverage
pnpm exec rjest --cacheDirectory .cache
pnpm exec rjest --config jest.unit.config.js --watch
pnpm exec rjest --ci --coverage --maxWorkers=3
pnpm exec rjest --ci --shard=1/3 --json
pnpm exec rjest --daemon-stop
```

In CI, install from the lockfile with `pnpm install --frozen-lockfile`.
CI starts an isolated daemon
and stops it at the end of the command unless you set `RJEST_SOCKET`.
Local commands start the daemon automatically, including when an agent captures
output on Windows. Repeated runs reuse the worker in the same project, package
version, Node installation and test environment. The daemon exits after five
minutes without a request. Running tests do not count as idle time.
Use `pnpm exec rjest --daemon-stop` to stop it early. To change the timeout, set
`RJEST_IDLE_TIMEOUT_SECS` to a positive number of seconds. An explicit
`RJEST_SOCKET` keeps the caller in control of the daemon lifetime.

On Windows, a failed local test can reuse the same daemon on the next
`pnpm test`. The launcher requests this only for an automatically managed
daemon with an idle timeout. A supervising shell can still close background
processes on failure. In that case, use its trusted daemon settings or
keep a single `--session` open across edits. Test failures still exit with code 1.

## Repeated local edits

In a persistent Node process, reuse one session. Each request runs tests again.
This example uses an ES module.

```js
import rjest from '@eliasblume/rjest/rjest.cjs';
const tests = rjest.openSession();
try {
  const result = await tests.run('src/math.test.ts');
  if (!result.success) console.error(result.error ?? result.test_results);
  const affected = await tests.related('src/math.ts');
  if (!affected.success) console.error(affected.error ?? affected.test_results);
} finally {
  if (await tests.close()) process.exitCode = 1;
}
```

In a shell, use `pnpm exec rjest --session --runInBand` and send one test path
per line. Each line gets one JSON reply. Close stdin when finished. An earlier
failure still sets exit status 1 even if the last run passed.

The experimental session options are off by default. `fileCache: true` checks
file metadata instead of rereading stable files. Use it only on local filesystems
with reliable change timestamps. `lazyImports: true` can defer or skip side
effects and import errors. Recheck with ordinary imports before committing.

## Independent tests in a heavy file

Use `pnpm exec rjest --parallelTests --runTestsByPath src/math.test.ts`
or `rjest.openSession({ parallelTests: true, maxWorkers: 4 })` with
`await tests.run('src/math.test.ts')`. Send one file per request.
The daemon splits cases across its existing workers and learns their
durations on successful runs. The pool limit defaults to four. To allow
more workers set `RJEST_MAX_WORKERS` before launch and pass `--maxWorkers`.

Use this only for independent tests. Each worker loads setup and the file,
and runs suite hooks for its assigned cases. Shared ports, databases,
mutable fixtures or order dependencies can change outcomes. Use ordinary
execution for coverage, snapshot updates, watch and related tests.

## Compatibility

The native worker targets Node projects. For custom environments and
unsupported transforms install Jest separately with `pnpm add -D jest` and use `pnpm exec jest` or `--fallback-to-jest`.
Coverage uses Istanbul before SWC and can differ from other providers.
Use a separate full coverage job for whole-project thresholds. Shard
assignments are deterministic within this runner and can differ from Jest.
See [native worker details](https://github.com/eliasblume/rjest/blob/distribution/crates/rjest-runtime/NATIVE.md).
