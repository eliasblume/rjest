# Compatibility & Drop-in Behavior

`rjest` is designed to be a seamless replacement for the standard Jest CLI. This document captures the current expectations for CLI parity, configuration handling, and fallback behavior so teams can adopt the daemon without rewriting existing test infrastructure.

## CLI parity

- **Entry points:** `npx jest`, `npm test`, `yarn test`, and direct `jest` invocations all work once the `rjest` CLI is on the PATH. The shim accepts positional patterns (e.g., `jest src/foo.test.ts`) just like Jest.
- **Core flags supported from day one:**
  - Execution: `--runInBand`, `--watch`, `--watchAll`, `--bail`, `--maxWorkers`, `--onlyChanged`, `--findRelatedTests`
  - Filtering: `--testNamePattern`, `--testPathPattern`, `--env`, `--config`
  - Output: `--coverage`, `--json`, `--machine`, `--listTests`, `--reporters`
- **Multi-project isolation:** The CLI identifies each repository by its project root path and tags every RPC with that identifier. A single daemon multiplexes all repos but keeps caches and worker pools namespaced, so concurrent commands never interfere with each other.
- **Graceful degradation:** When a user provides a flag that `rjest` does not yet implement, the CLI:
  1. Emits a warning describing the missing feature.
  2. Automatically falls back to upstream Jest if `--fallback-to-jest` (or `RJEST_FALLBACK=1`) is set.
  3. Otherwise continues with the supported subset, ensuring unexpected behavior is never silent.

## Configuration handling

- `rjest` defers to Node to load `jest.config.*`, `package.json` `jest` fields, and multi-project setups so existing JavaScript/TypeScript configs continue to work.
- Resolved configs are serialized to JSON and handed to the daemon, which honors:
  - `roots`, `projects`, `testMatch`, `testRegex`
  - `modulePaths`, `moduleNameMapper`, `moduleDirectories`
  - `setupFiles`, `setupFilesAfterEnv`, `testEnvironment`
  - Snapshot serializers, coverage reporters, and `transform` settings that map cleanly onto SWC.
- Custom Babel transforms or `ts-jest` hooks are replaced by the daemon’s SWC pipeline; when a transform cannot be expressed through SWC today, the CLI can fall back to upstream Jest for that run.

## Runtime behavior

- **Module system:** Both CommonJS and ESM modules run inside persistent Node workers to preserve Jest semantics around hoisting, mocks, and globals.
- **Mocking:** Manual `jest.mock`, `jest.spyOn`, and fake timers behave the same because the workers preload Jest-compatible runtime libraries. Advanced automocking is a roadmap item; until then, the CLI warns if a project enables strict automocking modes.
- **Snapshots:** Snapshot files are read and written in the standard Jest format. Tools like `jest -u` continue to behave the same because `rjest` implements the same update flow via the daemon.
- The [native worker](../crates/rjest-runtime/NATIVE.md) supports Istanbul coverage for a single Node project, including uncovered files and thresholds. The legacy worker requires `--fallback-to-jest` for coverage.

## Fallback workflow

- Set the environment variable `RJEST_FALLBACK=1` or pass `--fallback-to-jest` to instruct the CLI to invoke upstream Jest automatically whenever a run uses unsupported options or encounters a compatibility guard.
- The CLI clearly prints which runs went through the fallback path so teams can track remaining gaps.
- Fallback still benefits from `rjest`’s CLI ergonomics because the same command entry points are used; only the execution engine switches to Jest for that invocation.

## CLI Flag Matrix

| Flag | Phase | Status | Notes |
|------|-------|--------|-------|
| `<pattern>` | 1 | **Done** | File patterns to filter test files |
| `--runInBand`, `-i` | 1 | **Done** | Run tests serially |
| `--watch` | 1 | **Done** | Re-run on file changes |
| `--watchAll` | 1 | **Done** | Rerun the selected suite on changes |
| `--ci` | 1 | **Done** | Set CI mode for config and native tests, reject interactive watch |
| `--shard=i/n` | 1 | **Done** | Stable partition of filtered files within one project |
| `--shardTimings <file>` | — | Experimental | Balance `--shard` by previous suite durations. Repeat for each file from the previous run. |
| `--writeTimings <file>` | — | Experimental | Write suite durations to a new file after a successful run. |
| `--testPathPatterns` | 1 | **Done** | Repeatable path inclusion regex |
| `--listTests` | 1 | Native | List absolute paths without running setup or suites. Use `--json` for a JSON array, optionally with `--outputFile`. |
| `--roots <dir> ...` | 1 | Native | Override configured roots. Relative paths resolve from the project rootDir. |
| `--silent` | 1 | Native | Suppress suite console output while preserving test reports, failures and explicit process writes. |
| `--no-cache` | 1 | Native | Skip reusable configuration, discovery, transform and local compilation caches for this request. |
| `--cacheDirectory <dir>` | 1 | Native | Keep transform data under `<dir>/rjest`. Relative paths resolve from the invocation directory. |
| `--no-coverage` | 4 | Native | Override `collectCoverage` for this request. The last explicit coverage flag wins. |
| `--bail[=<n>]`, `-b` | 1 | **Done** | Stop scheduling test files after `n` failed suites (default 1); falls back to `bail` from the config |
| `--maxWorkers`, `-w` | 1 | **Done** | Number of worker processes |
| `--json` | 1 | **Done** | Jest totals, suite and assertion results alongside the original rjest keys. Use `--machine` for native fields only. |
| `--outputFile <file>` | 1 | **Done** | Write the `--json` report to a file, including on failure. Paths are relative to the invocation directory. |
| `--machine` | 1 | **Done** | Native structured output for agents |
| `--session` | — | Native | Read exact or related test selections from stdin and stream one JSON reply per line |
| `--parallelTests` | — | Experimental | Distribute independent cases from one file across the native worker pool |
| `--lazyImports` | — | Experimental | Defer local bound imports until first use during development |
| `--config`, `-c` | 1 | **Done** | Path to config file |
| `--fallback-to-jest` | 1 | Planned | Force upstream Jest |
| `--testNamePattern`, `-t` | 2 | **Done** | Filter by test name regex |
| `--onlyChanged`, `-o` | 3 | **Done** | Run tests affected by Git changes |
| `--findRelatedTests` | 3 | **Done** | Follow local imports and literal requires transitively |
| `--coverage` | 4 | Native | Istanbul instrumentation and reports |
| `-u`, `--updateSnapshot` | 4 | **Done** | Update snapshots |
| `--env` | 4 | Planned | Test environment |
| `--reporters` | 4 | Planned | Custom reporters |
| `--notify` | 6 | Fallback | Desktop notifications |
| `--watchman` | — | Fallback | Watchman integration |

## Repeated local runs

Start `pnpm exec jest --session --runInBand` once in a terminal or a subprocess
with piped stdin. Send one exact path per line, or send a JSON object for
multiple files or a test name filter. The third line runs tests related to a
source file using the same dependency scan as `--findRelatedTests`.

```text
src/math.test.ts
{"paths":["src/math.test.ts","src/format.test.ts"],"testNamePattern":"rounds"}
{"paths":["src/math.ts"],"findRelatedTests":true}
```

Each line returns one compact JSON response on stdout. Inspect `success` and
`test_results` on every run. A request error returns `success: false` and
`error` without closing the session. Empty selections are invalid. The next
request uses the original CLI options, including any default `-t` filter.
Closing stdin ends the session. Exit status is 1 if any request failed.

The CLI checks for the daemon on every request, so it can wake an idle daemon
without replaying an interrupted run. Tests execute again with fresh local
module exports. Start a new session to change the environment or project.

## Parallel cases in one file

Use `pnpm exec jest --parallelTests --maxWorkers=4 --runTestsByPath src/math.test.ts`
for a CPU-heavy file whose tests are independent. In a session use
`--session --parallelTests` and send one path per request. A name filter
can narrow the selection. Normal file-level scheduling stays unchanged.

Each worker loads the file and setup modules. The daemon checks the ordered
names and selection states before assigning cases. Each active group runs
its suite hooks on each participating worker. Identical names stay together
for snapshot numbering. Results merge in registration order. Successful
runs teach the daemon case durations for the same path and selection.
The history is bounded and disappears on daemon shutdown.

Use ordinary execution for shared mutable state, external resources, unstable
test registration and order-dependent tests. Registration differences fail
the run without replay. Coverage, snapshot updates, multi-project runs,
related-test searches, watch mode and `--runInBand` require ordinary execution.
The existing pool cap applies (four by default, configurable through
`RJEST_MAX_WORKERS` up to 16). Extra workers increase memory usage.

## Timing-aware sharding

Start with the usual shard commands and save one new file per job.

```sh
pnpm exec jest --ci --shard=1/2 --writeTimings a.json
pnpm exec jest --ci --shard=2/2 --writeTimings b.json
```

In the next run, give **every job the same immutable input files**, checkout,
working directory relative to the project, filters and shard count. Each job
computes the entire partition independently. Mixing snapshots could skip or
duplicate suites. If history is unavailable, omit `--shardTimings` in all jobs.

```sh
pnpm exec jest --ci --shard=1/2 --shardTimings a.json --shardTimings b.json --writeTimings next-a.json
pnpm exec jest --ci --shard=2/2 --shardTimings a.json --shardTimings b.json --writeTimings next-b.json
```

Each snapshot maps relative paths to milliseconds, e.g. `{"tests/example.test.ts": 235}`.
Keep snapshots private to the project. Missing files, invalid JSON, overlapping
snapshots and attempts to overwrite an existing output are errors. These flags
require native, non-watch runs. Use suites under the invocation directory.

The runner assigns longer suites first to the shard with the least estimated
work. New suites get the median known duration. With no matches the usual hash
split applies. Startup, shared imports and changes in worker count can skew
estimates. Measure the slowest shard before adopting a new split.

## Experimental module loading

The experiments default to off. Set environment variables before launching
the daemon. Coverage runs skip the file cache and preloading.

`--lazyImports` changes the evaluation order of local modules. SWC defers
relative imports with bindings until first use. A bare side-effect import
like `import './setup'` stays eager, including when there is also a bound import
from the same specifier. For local files with only multiple relative
`export *` declarations, bound imports read re-exports in declaration order
until the requested name is found. Enumerating the namespace or explicitly
requiring it loads the remaining sources. Native packages still load through
Node. An unused binding can hide an import error or a side effect,
and mocks, cycles and decorators may observe different initialization order.
Use it for exploratory runs and recheck with ordinary imports before accepting
a result. Test names derived from function source can also change. CI, coverage
and snapshot updates require ordinary imports.
Each mode has a separate transform cache. Modules loaded inside
`jest.isolateModules` or `jest.isolateModulesAsync` and after `jest.resetModules()`
use eager code so their dependencies initialize in the correct module registry.

- `RJEST_EXPERIMENTAL_FILE_CACHE=1` lets a warm worker reuse compiled functions
  and directory listings after checking device, inode, size, change time and
  modification time. Recent changes and `jest.resetModules()` force source reads.
  Use this only on local filesystems with reliable file identities and change
  timestamps. Keep the default byte checks on shared mounts or where metadata
  can be preserved across edits. Each suite still gets fresh module exports.
- `RJEST_EXPERIMENTAL_PRELOAD=1` remembers up to 512 local dependencies requested
  by a fresh worker's first suite if it passes. When that suite starts another
  fresh worker with the same disk cache, the daemon can send matching cached code
  in one batch. The worker checks source again at import time and respects mocks.
  Nothing runs speculatively. A fresh, empty CI cache has no previous history.

## Configuration Field Matrix

| Field | Phase | Status | Notes |
|-------|-------|--------|-------|
| `testMatch` | 1 | **Done** | Glob patterns for test files |
| `testRegex` | 1 | **Done** | Regex for test files |
| `roots` | 1 | **Done** | Directories to search |
| `transform` | 1 | **Done** | SWC; custom triggers fallback |
| `setupFiles` | 2 | **Done** | Pre-framework scripts |
| `setupFilesAfterEnv` | 2 | **Done** | Post-framework scripts |
| `moduleNameMapper` | 2 | **Done** | Path aliases |
| `moduleDirectories` | 2 | Planned | Module search directories |
| `projects` | 2 | Planned | Multi-project support |
| `testEnvironment` | 4 | Partial | `node` only; `jsdom` planned |
| `snapshotSerializers` | 4 | Planned | Custom serializers |
| `coverageReporters` | 4 | Native | Istanbul reporter names and options |
| `collectCoverageFrom` | 4 | Native | Include unmatched source files with zero hits |
| `coverageThreshold` | 4 | Native | Global, path and glob limits |
| `automock` | — | Fallback | Auto-mocking deferred |
| `resolver` | — | Fallback | Custom resolvers |

## Runtime API Matrix

| API | Phase | Status | Notes |
|-----|-------|--------|-------|
| `test()` / `it()` | 1 | **Done** | Define tests |
| `describe()` | 1 | **Done** | Test suites |
| `beforeEach()` / `afterEach()` | 1 | **Done** | Test hooks |
| `beforeAll()` / `afterAll()` | 1 | **Done** | Suite hooks |
| `expect()` + core matchers | 1 | **Done** | Assertions |
| `jest.fn()` | 2 | **Done** | Mock functions |
| `jest.spyOn()` | 2 | **Done** | Spy on methods |
| `jest.mock()` | 2 | **Done** | Manual mocking |
| `jest.useFakeTimers()` | 2 | **Done** | Fake timers |
| `toMatchSnapshot()` | 4 | **Done** | Snapshot testing |
| `test.each()` | 4 | Planned | Parameterized tests |
| `test.concurrent()` | — | Fallback | Concurrent tests |
| `jest.createMockFromModule()` | — | Fallback | Auto-generate mocks |

## Known gaps (initial release)

- **Automocking modes:** Auto mock hoisting and virtual mocks that rely on Jest internals are not yet implemented; users enabling them should opt into fallback.
- **Exotic environments:** Custom environments that depend on private Jest APIs (beyond the documented `jest-environment-*` contract) may require fallback until we cover the necessary integration points.
- **Custom transformers:** Projects that rely on bespoke Babel plugins or preprocessors outside of SWC's reach will need fallback until those transforms can be re-expressed or replaced.

## Adoption checklist

1. Install `rjest` and ensure `npx jest` points to the shim.
2. Run your existing test commands; confirm they produce identical output.
3. If any command warns about missing features, add `--fallback-to-jest` temporarily and file an issue with the specific flag/config so we can prioritize it.
4. Remove fallback once the gaps are closed; subsequent runs will use the daemon automatically.

By following this guidance, teams can adopt `rjest` incrementally while preserving the familiar Jest developer experience.
