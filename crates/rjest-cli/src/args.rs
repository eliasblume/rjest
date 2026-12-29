use anyhow::{Context, Result};
use clap::Parser;
use rjest_protocol::{RunFlags, RunRequest};

#[derive(Parser, Debug)]
#[command(
    name = "jest",
    about = "Fast Jest-compatible test runner powered by rjest",
    version,
    after_help = "For more information, see https://github.com/neul-labs/rjest"
)]
pub struct Args {
    /// Test file patterns to run
    #[arg(num_args = 0..)]
    pub patterns: Vec<String>,

    /// Run all tests serially in the current process
    #[arg(short = 'i', long = "runInBand")]
    pub run_in_band: bool,

    /// List matching paths without evaluating tests or setup files
    #[arg(long = "listTests", conflicts_with_all = ["session","watch","watch_all","write_timings"])]
    pub list_tests: bool,

    /// Override discovery directories (relative to rootDir)
    #[arg(long, num_args = 1..)]
    pub roots: Vec<String>,

    /// Suppress console output from tests and setup files
    #[arg(long)]
    pub silent: bool,

    /// Disable coverage even when enabled in the project configuration
    #[arg(long = "no-coverage", overrides_with = "coverage")]
    pub no_coverage: bool,

    /// Bypass reusable discovery, module and transform caches
    #[arg(long = "no-cache")]
    pub no_cache: bool,

    /// Store native transforms in this directory
    #[arg(long = "cacheDirectory")]
    pub cache_directory: Option<std::path::PathBuf>,

    /// Validate explicit paths without walking the project
    #[arg(long = "runTestsByPath")]
    pub run_tests_by_path: bool,

    /// Skip test paths matching this regular expression
    #[arg(long = "testPathIgnorePatterns")]
    pub test_path_ignore_patterns: Vec<String>,

    /// Watch files for changes and rerun related tests
    #[arg(long)]
    pub watch: bool,

    /// Watch files for changes and rerun all tests
    #[arg(long = "watchAll")]
    pub watch_all: bool,

    /// Stop running tests after N failed test suites (default 1 when given
    /// without a value). Overrides `bail` in the Jest config; `--bail=0` turns
    /// it off.
    #[arg(
        short,
        long,
        value_name = "N",
        num_args = 0..=1,
        require_equals = true,
        default_missing_value = "1"
    )]
    pub bail: Option<u32>,

    /// Print test results in JSON format
    #[arg(long)]
    pub json: bool,

    /// Write the JSON report to a file instead of stdout
    #[arg(long = "outputFile", requires = "json", conflicts_with_all = ["session","machine"])]
    pub output_file: Option<std::path::PathBuf>,

    /// Machine-readable output optimized for AI agents
    #[arg(long)]
    pub machine: bool,

    /// Run selected tests from stdin, one request and one JSON response per line
    #[arg(long, conflicts_with_all = [
        "patterns", "watch", "watch_all", "only_changed", "find_related_tests",
        "shard", "write_timings", "update_snapshots", "fallback_to_jest",
        "daemon_stop", "daemon_restart", "daemon_status", "daemon_health"
    ])]
    pub session: bool,

    /// Experimentally defer bound relative imports until first use in local tests
    #[arg(long = "lazyImports", conflicts_with_all = [
        "ci", "coverage", "update_snapshots", "fallback_to_jest"
    ])]
    pub lazy_imports: bool,

    /// Run independent cases in one file across workers (setup repeats per worker)
    #[arg(long = "parallelTests", conflicts_with_all = [
        "run_in_band", "watch", "watch_all", "coverage", "update_snapshots",
        "fallback_to_jest", "shard", "only_changed", "find_related_tests"
    ])]
    pub parallel_tests: bool,

    /// Display individual test results
    #[arg(long)]
    pub verbose: bool,

    /// Specifies the maximum number of workers
    #[arg(short = 'w', long = "maxWorkers", value_parser = clap::value_parser!(u32).range(1..))]
    pub max_workers: Option<u32>,

    /// Path to Jest configuration file
    #[arg(short = 'c', long)]
    pub config: Option<String>,

    /// Only run tests related to changed files
    #[arg(short = 'o', long = "onlyChanged")]
    pub only_changed: bool,

    /// Run tests related to specific files
    #[arg(long = "findRelatedTests", num_args = 1..)]
    pub find_related_tests: Vec<String>,

    /// Update snapshots
    #[arg(short = 'u', long = "updateSnapshot")]
    pub update_snapshots: bool,

    /// Set CI mode in the worker and disable interactive watch
    #[arg(long, conflicts_with_all = ["watch", "watch_all"])]
    pub ci: bool,

    /// Run one deterministic partition of the selected files (index/count)
    #[arg(long, value_parser = parse_shard)]
    pub shard: Option<(usize, usize)>,

    /// Partition by durations from shared JSON snapshots (repeat for each previous shard)
    #[arg(long = "shardTimings", requires = "shard", conflicts_with_all = ["watch", "watch_all"])]
    pub shard_timings: Vec<std::path::PathBuf>,

    /// Save this successful run's suite durations to a new JSON file
    #[arg(long = "writeTimings", conflicts_with_all = ["watch", "watch_all"])]
    pub write_timings: Option<std::path::PathBuf>,

    /// Include paths matching any of these regular expressions
    #[arg(long = "testPathPatterns", alias = "testPathPattern")]
    pub test_path_patterns: Vec<String>,

    /// Instrument local modules and write coverage reports
    #[arg(long)]
    pub coverage: bool,

    /// Run only tests matching this pattern
    #[arg(short = 't', long = "testNamePattern")]
    pub test_name_pattern: Option<String>,

    /// Exit with code 0 instead of 1 when no test files are found
    #[arg(long = "passWithNoTests")]
    pub pass_with_no_tests: bool,

    /// Force fallback to upstream Jest
    #[arg(long = "fallback-to-jest")]
    pub fallback_to_jest: bool,

    /// Force color output
    #[arg(long, conflicts_with = "no_colors")]
    pub colors: bool,

    /// Disable color output
    #[arg(long = "no-colors")]
    pub no_colors: bool,

    /// Show daemon status
    #[arg(long = "daemon-status")]
    pub daemon_status: bool,

    /// Stop the daemon
    #[arg(long = "daemon-stop")]
    pub daemon_stop: bool,

    /// Restart the daemon
    #[arg(long = "daemon-restart")]
    pub daemon_restart: bool,

    /// Health check - show detailed daemon health information
    #[arg(long = "daemon-health")]
    pub daemon_health: bool,
}

impl Args {
    /// Convert CLI args to a RunRequest for the daemon
    pub fn to_run_request(&self) -> Result<RunRequest> {
        let project_root = std::env::current_dir()?.to_string_lossy().to_string();
        let mut flags = self.to_run_flags();
        for path in &self.shard_timings {
            let bytes = std::fs::read(path)
                .with_context(|| format!("Cannot read shard timings {}", path.display()))?;
            let input: rjest_protocol::SuiteTimings = serde_json::from_slice(&bytes)
                .with_context(|| format!("Invalid shard timings {}", path.display()))?;
            let timings = flags.shard_timings.get_or_insert_with(Default::default);
            for (file, ms) in input {
                anyhow::ensure!(
                    !timings.contains_key(&file),
                    "Duplicate suite timing for {file} in {}",
                    path.display()
                );
                timings.insert(file, ms);
            }
        }

        Ok(RunRequest {
            project_root,
            patterns: self.patterns.clone(),
            flags,
        })
    }

    /// Extract just the RunFlags from args
    pub fn to_run_flags(&self) -> RunFlags {
        RunFlags {
            run_in_band: self.run_in_band,
            roots: self.roots.clone(),
            silent: self.silent,
            no_coverage: self.no_coverage,
            no_cache: self.no_cache,
            cache_directory: self.cache_directory.clone(),
            run_tests_by_path: self.run_tests_by_path,
            lazy_imports: self.lazy_imports,
            parallel_tests: self.parallel_tests,
            test_path_ignore_patterns: self.test_path_ignore_patterns.clone(),
            watch: self.watch || self.watch_all,
            watch_all: self.watch_all,
            ci: self.ci
                || std::env::var("CI").is_ok_and(|v| !matches!(v.as_str(), "" | "0" | "false")),
            shard: self.shard,
            shard_timings: None,
            test_path_patterns: self.test_path_patterns.clone(),
            bail: self.bail,
            json_output: self.json,
            machine_output: self.machine,
            max_workers: self.max_workers,
            config_path: self.config.clone(),
            only_changed: self.only_changed,
            find_related_tests: self.find_related_tests.clone(),
            update_snapshots: self.update_snapshots,
            coverage: self.coverage,
            test_name_pattern: self.test_name_pattern.clone(),
            verbose: self.verbose,
            pass_with_no_tests: self.pass_with_no_tests,
        }
    }
}

fn parse_shard(value: &str) -> Result<(usize, usize), String> {
    let invalid = "expected a shard index/count with 1 <= index <= count";
    let (a, b) = value.split_once('/').ok_or(invalid)?;
    let index = a.parse::<usize>().map_err(|_| invalid)?;
    let count = b.parse::<usize>().map_err(|_| invalid)?;
    if index == 0 || index > count {
        return Err(invalid.into());
    }
    Ok((index, count))
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::CommandFactory;

    #[test]
    fn parallel_cases_are_explicit_and_compatible_with_sessions() {
        assert!(!parse(&[]).to_run_flags().parallel_tests);
        assert!(
            parse(&["--session", "--parallelTests", "-w", "2"])
                .to_run_flags()
                .parallel_tests
        );
        for flag in [
            "--runInBand",
            "--watch",
            "--coverage",
            "-u",
            "--fallback-to-jest",
            "--shard=1/2",
        ] {
            assert!(Args::try_parse_from(["jest", "--parallelTests", flag]).is_err());
        }
    }

    #[test]
    fn lazy_imports_are_opt_in_and_only_for_local_checks() {
        assert!(!parse(&[]).to_run_flags().lazy_imports);
        assert!(
            parse(&["--session", "--lazyImports"])
                .to_run_flags()
                .lazy_imports
        );
        for other in [
            "--ci",
            "--coverage",
            "--updateSnapshot",
            "--fallback-to-jest",
        ] {
            assert!(Args::try_parse_from(["jest", "--lazyImports", other]).is_err());
        }
    }

    #[test]
    fn timing_inputs_require_a_shard_and_cannot_be_ignored_in_watch_mode() {
        assert!(Args::try_parse_from(["jest", "--shardTimings", "input.json"]).is_err());
        assert!(Args::try_parse_from(["jest", "--watchAll", "--writeTimings", "x"]).is_err());
        let args = parse(&["--shard=1/2", "--shardTimings", "Cargo.toml"]);
        assert!(args
            .to_run_request()
            .unwrap_err()
            .to_string()
            .contains("Invalid shard timings"));
        let args = parse(&["--shard=1/2", "--shardTimings", "missing/snapshot.json"]);
        assert!(args
            .to_run_request()
            .unwrap_err()
            .to_string()
            .contains("Cannot read shard timings"));
    }

    fn parse(args: &[&str]) -> Args {
        let mut argv = vec!["jest"];
        argv.extend_from_slice(args);
        Args::try_parse_from(argv).unwrap()
    }

    #[test]
    fn path_selection_flags_reach_daemon() {
        let flags = parse(&[
            "--runTestsByPath",
            "--testPathIgnorePatterns=slow",
            "math.test.ts",
        ])
        .to_run_flags();
        assert!(flags.run_tests_by_path);
        assert_eq!(flags.test_path_ignore_patterns, ["slow"]);
    }

    #[test]
    fn bail_is_off_unless_given() {
        assert_eq!(parse(&[]).to_run_flags().bail, None);
    }

    #[test]
    fn bail_without_a_value_stops_after_one_failed_suite() {
        assert_eq!(parse(&["--bail"]).to_run_flags().bail, Some(1));
        assert_eq!(parse(&["-b"]).to_run_flags().bail, Some(1));
    }

    #[test]
    fn bail_accepts_a_count() {
        assert_eq!(parse(&["--bail=3"]).to_run_flags().bail, Some(3));
        assert_eq!(parse(&["-b=2"]).to_run_flags().bail, Some(2));
        assert_eq!(parse(&["--bail=0"]).to_run_flags().bail, Some(0));
    }

    #[test]
    fn bail_does_not_swallow_a_test_pattern() {
        let args = parse(&["--bail", "src/math"]);
        assert_eq!(args.bail, Some(1));
        assert_eq!(args.patterns, vec!["src/math".to_string()]);
    }

    #[test]
    fn bail_rejects_a_value_that_is_not_a_count() {
        assert!(Args::try_parse_from(["jest", "--bail=abc"]).is_err());
        assert!(Args::try_parse_from(["jest", "--bail=-1"]).is_err());
    }

    #[test]
    fn pass_with_no_tests_defaults_to_false() {
        let args = Args::try_parse_from(["jest"]).unwrap();
        assert!(!args.pass_with_no_tests);
        assert!(!args.to_run_flags().pass_with_no_tests);
    }

    #[test]
    fn pass_with_no_tests_reaches_run_flags() {
        let args = Args::try_parse_from(["jest", "--passWithNoTests", "src/"]).unwrap();
        assert!(args.pass_with_no_tests);
        assert!(args.to_run_flags().pass_with_no_tests);
        assert_eq!(args.patterns, vec!["src/".to_string()]);
    }

    #[test]
    fn pass_with_no_tests_uses_jest_spelling() {
        assert!(Args::try_parse_from(["jest", "--pass-with-no-tests"]).is_err());
    }

    #[test]
    fn help_links_to_the_real_project() {
        let help = Args::command().render_long_help().to_string();
        assert!(!help.contains("github.com/user/"), "{help}");
        assert!(
            help.contains("https://github.com/neul-labs/rjest"),
            "{help}"
        );
    }

    fn flags(argv: &[&str]) -> RunFlags {
        let mut full = vec!["jest"];
        full.extend_from_slice(argv);
        Args::try_parse_from(full).unwrap().to_run_flags()
    }

    #[test]
    fn discovery_and_runtime_overrides() {
        let args = parse(&[
            "--listTests",
            "--roots",
            "a",
            "b",
            "--roots=c",
            "--json",
            "--coverage",
            "--no-coverage",
            "--silent",
            "--no-cache",
            "--cacheDirectory=space here",
        ]);
        assert!(args.list_tests && args.json);
        let f = args.to_run_flags();
        assert_eq!(f.roots, ["a", "b", "c"]);
        assert!(f.no_coverage && !f.coverage && f.silent && f.no_cache);
        assert_eq!(f.cache_directory, Some("space here".into()));
        let f = flags(&["--no-coverage", "--coverage"]);
        assert!(f.coverage && !f.no_coverage);
        assert!(Args::try_parse_from(["jest", "--listTests", "--watch"]).is_err());
    }

    #[test]
    fn no_flags_maps_to_defaults() {
        let f = flags(&[]);
        assert!(!f.run_in_band);
        assert!(!f.watch);
        assert_eq!(f.bail, None);
        assert!(!f.json_output);
        assert!(!f.machine_output);
        assert_eq!(f.max_workers, None);
        assert_eq!(f.config_path, None);
        assert!(!f.only_changed);
        assert!(f.find_related_tests.is_empty());
        assert!(!f.update_snapshots);
        assert!(!f.coverage);
        assert_eq!(f.test_name_pattern, None);
        assert!(!f.verbose);
    }

    #[test]
    fn run_in_band() {
        assert!(flags(&["--runInBand"]).run_in_band);
        assert!(flags(&["-i"]).run_in_band);
    }

    #[test]
    fn watch_and_watch_all_both_set_watch() {
        assert!(flags(&["--watch"]).watch);
        assert!(flags(&["--watchAll"]).watch);
    }

    #[test]
    fn bail() {
        assert_eq!(flags(&["--bail"]).bail, Some(1));
        assert_eq!(flags(&["-b"]).bail, Some(1));
    }

    #[test]
    fn json_and_machine_output() {
        let f = flags(&["--json"]);
        assert!(f.json_output);
        assert!(!f.machine_output);

        let f = flags(&["--machine"]);
        assert!(f.machine_output);
        assert!(!f.json_output);
    }

    #[test]
    fn max_workers() {
        assert_eq!(flags(&["--maxWorkers", "4"]).max_workers, Some(4));
        assert_eq!(flags(&["-w", "2"]).max_workers, Some(2));
    }

    #[test]
    fn config_path() {
        assert_eq!(
            flags(&["--config", "jest.config.js"])
                .config_path
                .as_deref(),
            Some("jest.config.js")
        );
        assert_eq!(
            flags(&["-c", "other.json"]).config_path.as_deref(),
            Some("other.json")
        );
    }

    #[test]
    fn only_changed() {
        assert!(flags(&["--onlyChanged"]).only_changed);
        assert!(flags(&["-o"]).only_changed);
    }

    #[test]
    fn find_related_tests_takes_several_files() {
        assert_eq!(
            flags(&["--findRelatedTests", "src/a.ts", "src/b.ts", "src/c.ts"]).find_related_tests,
            vec!["src/a.ts", "src/b.ts", "src/c.ts"]
        );
    }

    #[test]
    fn update_snapshots() {
        assert!(flags(&["--updateSnapshot"]).update_snapshots);
        assert!(flags(&["-u"]).update_snapshots);
    }

    #[test]
    fn coverage() {
        assert!(flags(&["--coverage"]).coverage);
    }

    #[test]
    fn test_name_pattern() {
        assert_eq!(
            flags(&["--testNamePattern", "adds numbers"])
                .test_name_pattern
                .as_deref(),
            Some("adds numbers")
        );
        assert_eq!(
            flags(&["-t", "^math"]).test_name_pattern.as_deref(),
            Some("^math")
        );
    }

    #[test]
    fn verbose() {
        assert!(flags(&["--verbose"]).verbose);
    }

    #[test]
    fn positional_patterns_go_to_the_request() {
        let args = Args::try_parse_from(["jest", "src/math", "utils.test.ts", "--bail"]).unwrap();
        let request = args.to_run_request().unwrap();
        assert_eq!(request.patterns, vec!["src/math", "utils.test.ts"]);
        assert_eq!(request.flags.bail, Some(1));
        assert_eq!(
            request.project_root,
            std::env::current_dir().unwrap().to_string_lossy()
        );
    }
}
