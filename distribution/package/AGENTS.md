# Running tests with rjest

- Use the repository's existing pnpm scripts when available.
- Install this package from public npm. If a previous `@eliasblume:registry`
  override routes it to GitHub Packages, check that scope before requesting credentials.
- Run `pnpm exec rjest --doctor` to check the platform, worker and runtime dependencies.
- To discover suites without executing them, use `pnpm exec rjest --listTests --json`.
  Optional `--roots src test` replaces the configured search roots. Use paths relative to rootDir.
  Use `--silent` to suppress test console output while preserving failures and reports.
  For cache diagnostics, use `--no-cache` or choose a separate `--cacheDirectory path`.
- Start with `pnpm exec rjest --runTestsByPath path/to/file.test.ts --json`.
  Add `-t pattern` for one test. Use `--config path` for a non-default config.
- For one slow file with independent cases, add `--parallelTests` or use
  `openSession({ parallelTests: true, maxWorkers: 4 })`. Each worker reruns
  setup and active suite hooks. Keep ordinary execution for shared state,
  databases, coverage and snapshot updates. Omit `--runInBand` in parallel mode.
- For repeated edits, keep `pnpm exec rjest --session --runInBand` open.
  Write a test file path and a newline to stdin. Read one JSON line per run.
  Multiple paths and name filters use `{"paths":["example.test.ts"],"testNamePattern":"adds"}`.
  To select tests affected by a source edit, use `{"paths":["src/math.ts"],"findRelatedTests":true}`.
  Inspect each reply's `success`. Close stdin when finished. An earlier failure
  still sets exit status 1 after later runs pass.
- In a persistent Node tool with this version installed, use
  `const tests = require('@eliasblume/rjest/rjest.cjs').openSession()`.
  Call `await tests.run('example.test.ts')` for a test file or
  `await tests.related('src/math.ts')` for a changed source file. Finish with `await tests.close()`.
  Pass `{ cwd, config }` for a different root or config. Reopen after env changes.
- `--lazyImports` or `openSession({ lazyImports: true })` is an experimental
  local shortcut. Import-time errors or side effects can be deferred or skipped.
  Verify with ordinary imports before reporting success.
- On a local filesystem with reliable change timestamps, `openSession({ fileCache: true })`
  can reuse compiled code after checking metadata. Leave it off on shared mounts.
- Use `pnpm exec rjest --ci --json` for a noninteractive full run.
  Add `--outputFile reports/tests.json` to write the report instead of printing it.
  Honor the exit code and `success` field. Inspect `testResults[].message`
  for suite failures even when `numFailedTests` is zero. Use `--machine`
  for only the native fields, including `test_results[].suite_errors`. An invalid invocation
  can exit with a diagnostic on stderr and no JSON.
- Preserve skips and report errors. Avoid snapshot updates or disabling
  coverage to make a run pass.
- If Jest is installed, recheck suspected compatibility differences with the local Jest binary.
  Never print registry tokens or include them in logs.
