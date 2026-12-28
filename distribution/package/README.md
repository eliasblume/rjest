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

```sh
pnpm exec rjest --runTestsByPath src/example.test.ts -t "handles empty input"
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

The native worker targets Node projects. For custom environments and
unsupported transforms install Jest separately with `pnpm add -D jest` and use `pnpm exec jest` or `--fallback-to-jest`.
Coverage uses Istanbul before SWC and can differ from other providers.
Use a separate full coverage job for whole-project thresholds. Shard
assignments are deterministic within this runner and can differ from Jest.
See [native worker details](https://github.com/eliasblume/rjest/blob/distribution/crates/rjest-runtime/NATIVE.md).
