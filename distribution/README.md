# Native preview releases

The `distribution` branch contains the release tooling. Keep upstream
contributions on a separate branch based directly on upstream main.

1. Choose a new version such as `0.1.3-native.2` in
   [the package manifest](package/package.json). Update the versioned URL
   in the root README with the same version. Never reuse a published version.
2. Push the change to `distribution`. The [package workflow](../.github/workflows/native-package.yml)
   builds the CLI and daemon on six hosted runners. Each job assembles
   a package for its own platform and installs the tarball with pnpm in a
   disposable Jest 30 project. It checks diagnostics, TypeScript, coverage
   and the exit code for a failing assertion.
3. When all platforms pass, the publish job assembles a single package
   containing all six binary pairs and the shared runtime. It publishes to
   GitHub Packages using the job token.
4. The [release workflow](../.github/workflows/native-release.yml) downloads
   the registry archive, checks the integrity digest and file list, and
   creates a prerelease with the exact package version as its tag. Use the
   attached tarball URL for token-free installations.

For a failed build, rerun the failed jobs. If publication succeeded and
only release creation failed, run **Release verified tarball** manually
with the full distribution commit SHA that produced the package. Verify
the prerelease and checksum before announcing it. Keep source changes
and install tests generic. Build artifacts on hosted runners only.
