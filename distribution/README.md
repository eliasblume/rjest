# Native preview releases

The `distribution` branch contains the release tooling. Keep upstream
contributions on a separate branch based directly on upstream main.

1. Increment the preview version in [the package manifest](package/package.json).
   Never reuse a published version.
2. Push the change to `distribution`. The [package workflow](../.github/workflows/native-package.yml)
   builds the CLI and daemon on four hosted runners. Each job assembles
   a package for its own platform and installs the tarball with pnpm in a
   disposable project without Jest. It checks diagnostics, TypeScript, coverage
   and the exit code for a failing assertion.
3. When all platforms pass, the pack job assembles all four binary pairs
   and the shared runtime with pnpm. Only the publish job can request an
   OIDC token. It sends the archive to public npm with provenance using
   [trusted publishing](https://docs.npmjs.com/trusted-publishers/).
   The npm package trusts `eliasblume/rjest`, `native-package.yml` and the
   `npm-release` environment together. Keep the environment restricted to
   the exact `distribution` branch, with no tag rules or admin bypass.
   Never add a repository-wide npm token.
4. The [release workflow](../.github/workflows/native-release.yml) downloads
   the registry archive, compares it byte for byte with the CI artifact,
   checks the file list and creates a prerelease with the package version
   as its tag. Install with `pnpm add -D -E @eliasblume/rjest`.

For a failed build, rerun the failed jobs. Each release requires passing
package tests on Windows and Linux with glibc, each on x64 and arm64.

If publication succeeded and only release creation failed, run **Release
verified tarball** manually with the successful package run ID while the
archive is retained. Verify the prerelease and checksum before announcing
it. Keep source changes and install tests generic. Build artifacts on hosted
runners only.
