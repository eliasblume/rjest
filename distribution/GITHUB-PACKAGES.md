# GitHub Packages for older previews

**For current previews use public npm.** Run `pnpm add -D -E @eliasblume/rjest`
without setting up a token. If you previously added
`@eliasblume:registry=https://npm.pkg.github.com`, remove that override first.
Keep credentials for other packages. The instructions below are only for
projects still using a preview hosted on GitHub Packages.

## Give this to your coding agent

> Set up GitHub Packages for pnpm in my user profile. Follow
> https://github.com/eliasblume/rjest/blob/distribution/distribution/GITHUB-PACKAGES.md.
> Check access first. Preserve existing settings and credentials. If sign-in
> is needed, let me approve it in my browser. Never ask me for a token, run
> the token helper directly, or print credentials. Verify the package version
> with pnpm. Leave project files unchanged.

## One-time setup

Use the same OS account and environment that runs pnpm. A remote agent or
a WSL session can have a different home directory. Use a trusted machine.
The helper uses your existing GitHub CLI identity, which can have broader
permissions than package downloads.

1. Try `pnpm view @eliasblume/rjest version`. If it prints a version, you're done.
2. Download [setup-registry.cjs](https://raw.githubusercontent.com/eliasblume/rjest/distribution/distribution/setup-registry.cjs)
   to a trusted directory outside the project. Review it and run the following
   command there with Node.js. It preserves any existing GitHub registry login.

   ```sh
   node setup-registry.cjs
   ```

3. If the script needs a login, install [GitHub CLI](https://cli.github.com/).
   For a new login, run the following command and approve the browser prompt.

   ```sh
   gh auth login --hostname github.com --web --scopes read:packages
   ```

   If you're already signed in with GitHub CLI, request package read access
   for that login instead.

   ```sh
   gh auth refresh --hostname github.com --scopes read:packages
   ```

   Run `node setup-registry.cjs` again after approval. Keep the browser
   approval code private. You do not need to create a personal access token.
4. Verify access from the project directory.

   ```sh
   pnpm view @eliasblume/rjest version
   ```

   In an existing project with a committed lockfile, use
   `pnpm install --frozen-lockfile` and `pnpm exec rjest --doctor`.

## What changes

The script adds `@eliasblume:registry=https://npm.pkg.github.com` to
`~/.npmrc` if needed. If that file has no GitHub Packages credentials,
the script checks package access with GitHub CLI and registers a
[pnpm token helper](https://pnpm.io/npmrc) for `npm.pkg.github.com`.
The helper lives at `~/.pnpm-github-token` on Linux or
`~/.pnpm-github-token.cmd` on Windows. It asks GitHub CLI for the saved
login when pnpm needs credentials. The script writes no token to disk.
GitHub CLI manages its own login storage.

The helper affects all packages on that host. Never run it in a terminal
or paste its output into a chat. To undo the change, remove only the lines
and helper file added by this setup. Leave pre-existing credentials alone.

If access still fails, check the active GitHub account and any custom pnpm
auth file or existing registry credentials. The script stops on conflicting
mappings and unsupported helper paths, including home directories with spaces.
For an existing version-pinned project, ask the maintainer before changing
its dependency source.

## GitHub Actions

Skip local setup on CI. Grant the install job `packages: read` and
`contents: read`. Configure the scope for GitHub Packages and pass the
job's built-in `GITHUB_TOKEN` to the install step only.
[GitHub Actions package permissions](https://docs.github.com/en/packages/managing-github-packages-using-github-actions-workflows/publishing-and-installing-a-package-with-github-actions)
allow other repositories to download public packages.
