# Running tests with rjest

- Use the repository's existing pnpm scripts when available.
- For registry authentication errors, follow the
  [user setup guide](https://github.com/eliasblume/rjest/blob/distribution/distribution/GITHUB-PACKAGES.md).
  Leave browser approval to the user. Never print tokens or run the token helper directly.
- Run `pnpm exec rjest --doctor` to check the platform, CLI and Jest dependency.
- Start with `pnpm exec rjest --runTestsByPath path/to/file.test.ts --json`.
  Add `-t pattern` for one test. Use `--config path` for a non-default config.
- Use `pnpm exec rjest --ci --json` for a noninteractive full run.
  Parse stdout as JSON. Honor the exit code and `success` field. Inspect
  `test_results` and `coverage_report` for failures. An invalid invocation
  can exit with a diagnostic on stderr and no JSON.
- Preserve skips and report errors. Avoid snapshot updates or disabling
  coverage to make a run pass.
- Recheck suspected compatibility differences with the local Jest binary.
  Never print registry tokens or include them in logs.
