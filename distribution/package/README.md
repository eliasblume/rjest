# @eliasblume/rjest

Prebuilt rjest with the native SWC worker enabled. The only CLI name is
`rjest`, so your existing `jest` command stays available. This is an
independent preview based on [neul-labs/rjest](https://github.com/neul-labs/rjest).
Use Node 24 and Jest 30. The package includes the CLI, daemon and runtime
for Linux glibc and Windows on x64 and arm64. No install hooks or
runtime downloads are required.

## Install

For a token-free install, use the pnpm command in the
[preview release](https://github.com/eliasblume/rjest/releases) and commit
the lockfile. Run `pnpm exec rjest --doctor` to check the installation.

### GitHub Packages

For local development, follow the
[pnpm setup guide](https://github.com/eliasblume/rjest/blob/distribution/distribution/GITHUB-PACKAGES.md).
It supports GitHub CLI browser sign-in and preserves existing credentials.

For CI using an environment variable, configure the registry during installation.

```ini
@eliasblume:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}
```

Set `NODE_AUTH_TOKEN` through your secret manager. Use a classic token with
`read:packages` and package access, or a job token with package read permission
for a repository granted access. Keep the token itself out of version control.

```sh
pnpm add -D @eliasblume/rjest jest@30
pnpm exec rjest --doctor
pnpm exec rjest
```

To keep `pnpm test`, set the `test` script to `rjest`. Keep `jest` as a
separate script while validating compatibility.

## Common commands

```sh
pnpm exec rjest --runTestsByPath src/example.test.ts -t "handles empty input"
pnpm exec rjest --config jest.unit.config.js --watch
pnpm exec rjest --ci --coverage --maxWorkers=3
pnpm exec rjest --ci --shard=1/3 --json
pnpm exec rjest --daemon-stop
```

In CI, install from the lockfile with `pnpm install --frozen-lockfile`.
Scope registry credentials to installation. CI starts an isolated daemon
and stops it at the end of the command unless you set `RJEST_SOCKET`.
Interactive commands reuse a daemon scoped to the current directory and version.
On Windows, redirected commands also stop their daemon on exit so tools
capturing output receive end-of-file promptly.
Use `--daemon-restart` after changing environment variables.

The native worker targets Node projects. For custom environments and
unsupported transforms use `pnpm exec jest` or `--fallback-to-jest`.
Coverage uses Istanbul before SWC and can differ from other providers.
Use a separate full coverage job for whole-project thresholds. Shard
assignments are deterministic within this runner and can differ from Jest.
See [native worker details](https://github.com/eliasblume/rjest/blob/distribution/crates/rjest-runtime/NATIVE.md).
