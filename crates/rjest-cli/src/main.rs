use anyhow::{Context, Result};

mod args;
mod client;
mod daemon;
mod output;
mod session;

use args::Args;
use clap::Parser;

fn main() -> Result<()> {
    let args = Args::parse();

    if args.session {
        anyhow::ensure!(
            !fallback_requested(std::env::var("RJEST_FALLBACK").ok().as_deref()),
            "Sessions require the native runner"
        );
        if !session::run(&args)? {
            std::process::exit(1);
        }
        return Ok(());
    }

    // Handle daemon management commands
    if args.daemon_status {
        return daemon::status();
    }
    if args.daemon_stop {
        return daemon::stop();
    }
    if args.daemon_restart {
        daemon::stop().ok();
        return run_tests(args);
    }
    if args.daemon_health {
        return daemon::health();
    }

    // Handle fallback to upstream Jest
    if args.fallback_to_jest || fallback_requested(std::env::var("RJEST_FALLBACK").ok().as_deref())
    {
        anyhow::ensure!(
            args.shard_timings.is_empty()
                && args.write_timings.is_none()
                && !args.lazy_imports
                && !args.parallel_tests,
            "Suite timings, parallel tests and lazy imports require the native runner"
        );
        return fallback::run_upstream_jest(&args);
    }

    run_tests(args)
}

/// Whether the value of `RJEST_FALLBACK` asks for upstream Jest
fn fallback_requested(value: Option<&str>) -> bool {
    value.is_some_and(|value| {
        ["1", "true", "yes"]
            .iter()
            .any(|on| value.eq_ignore_ascii_case(on))
    })
}

fn run_tests(args: Args) -> Result<()> {
    // Handle watch mode
    if args.watch || args.watch_all {
        return run_watch_mode(args);
    }

    // Build request from args
    let request = args.to_run_request()?;

    let message = if args.list_tests {
        rjest_protocol::Request::ListTests(request)
    } else {
        rjest_protocol::Request::Run(request)
    };
    match client::Client::connect_or_start()?.send_request(message)? {
        rjest_protocol::Response::ListedTests { paths } => output::list_tests(&paths, &args),
        rjest_protocol::Response::Run(run_response) => {
            output::render(&run_response, &args)?;
            if let Some(message) = no_tests_message(&run_response, &args) {
                eprintln!("{message}");
            }
            if run_response.success {
                if let Some(path) = &args.write_timings {
                    write_timings(path, &run_response)?;
                }
                Ok(())
            } else {
                std::process::exit(1);
            }
        }
        rjest_protocol::Response::Error(err) => {
            anyhow::bail!("{}: {}", err.code as u8, err.message);
        }
        _ => {
            anyhow::bail!("Unexpected response from daemon");
        }
    }
}

fn write_timings(path: &std::path::Path, response: &rjest_protocol::RunResponse) -> Result<()> {
    use std::io::Write;
    let root = std::env::current_dir()?.canonicalize()?;
    let mut timings = rjest_protocol::SuiteTimings::new();
    for suite in &response.test_results {
        if let Some(key) = rjest_protocol::timing_key(&root, std::path::Path::new(&suite.path)) {
            timings.insert(key, suite.duration_ms);
        }
    }
    // Never truncate another shard's output or overwrite the shared input.
    let data = serde_json::to_vec_pretty(&timings)?;
    let mut output = std::fs::File::create_new(path)
        .with_context(|| format!("Cannot create new timing file {}", path.display()))?;
    output.write_all(&data)?;
    output.write_all(b"\n")?;
    Ok(())
}

/// Jest's message for a run that matched no test files, or None if tests ran.
fn no_tests_message(response: &rjest_protocol::RunResponse, args: &Args) -> Option<String> {
    let suites = response.num_passed_suites + response.num_failed_suites;
    if suites > 0 || !response.test_results.is_empty() {
        return None;
    }
    Some(if response.success {
        if args.only_changed && !args.pass_with_no_tests {
            "No tests found related to files changed since last commit.".to_string()
        } else {
            "No tests found, exiting with code 0".to_string()
        }
    } else {
        "No tests found, exiting with code 1\nRun with `--passWithNoTests` to exit with code 0"
            .to_string()
    })
}

fn run_watch_mode(args: Args) -> Result<()> {
    use rjest_protocol::{
        Request, Response, WatchPollRequest, WatchStartRequest, WatchStopRequest,
    };
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    // Set up Ctrl+C handler
    let running = Arc::new(AtomicBool::new(true));
    let r = running.clone();
    ctrlc::set_handler(move || {
        eprintln!("\n\nWatch mode interrupted");
        r.store(false, Ordering::SeqCst);
    })?;

    // Create a pooled client for the watch session (more efficient than creating new socket each poll)
    let mut client = client::Client::connect_or_start().context("Failed to connect to daemon")?;

    // Build watch start request
    let watch_request = WatchStartRequest {
        project_root: std::env::current_dir()?.to_string_lossy().to_string(),
        patterns: args.patterns.clone(),
        flags: args.to_run_flags(),
    };

    // Start watch session
    eprintln!("\nWatch mode enabled. Press Ctrl+C to exit.\n");
    let response = client.send_request(Request::WatchStart(watch_request))?;

    let session_id = match response {
        Response::WatchStarted(watch_started) => {
            // Render initial results
            output::render(&watch_started.initial_run, &args)?;
            if !watch_started.initial_run.success {
                eprintln!("\nTests failed. Watching for changes...");
            } else {
                eprintln!("\nWatching for changes...");
            }
            watch_started.session_id
        }
        Response::Error(err) => {
            anyhow::bail!("Failed to start watch mode: {}", err.message);
        }
        _ => {
            anyhow::bail!("Unexpected response from daemon");
        }
    };

    // Poll loop - reuses the same connection for better performance
    while running.load(Ordering::SeqCst) {
        let poll_request = WatchPollRequest {
            session_id: session_id.clone(),
            timeout_ms: 1000, // Poll every second
        };

        let response = client.send_request(Request::WatchPoll(poll_request))?;

        if let Response::WatchPoll(poll_response) = response {
            if !poll_response.has_changes {
                continue;
            }
            if !poll_response.changed_files.is_empty() {
                eprintln!("\n\x1b[2m--- File changes detected ---\x1b[0m");
                for file in &poll_response.changed_files {
                    eprintln!("  {}", file);
                }
            }

            if let Some(run_result) = poll_response.run_result {
                eprintln!();
                output::render(&run_result, &args)?;
                if run_result.success {
                    eprintln!("\nWatching for changes...");
                } else {
                    eprintln!("\nTests failed. Watching for changes...");
                }
            }
        } else if let Response::Error(err) = response {
            eprintln!("Watch error: {}", err.message);
        }
    }

    // Stop watch session
    let stop_request = WatchStopRequest {
        session_id: session_id.clone(),
    };
    let _ = client.send_request(Request::WatchStop(stop_request));

    Ok(())
}

mod fallback {
    use super::*;
    use std::process::Command;

    pub fn run_upstream_jest(args: &Args) -> Result<()> {
        eprintln!("rjest: falling back to upstream Jest");

        let mut cmd = Command::new("npx");
        cmd.arg("jest");

        // Forward patterns
        for pattern in &args.patterns {
            cmd.arg(pattern);
        }

        // Forward flags
        if args.list_tests {
            cmd.arg("--listTests");
        }
        if args.silent {
            cmd.arg("--silent");
        }
        if args.no_coverage {
            cmd.arg("--no-coverage");
        }
        if args.no_cache {
            cmd.arg("--no-cache");
        }
        if let Some(dir) = &args.cache_directory {
            cmd.arg("--cacheDirectory").arg(dir);
        }
        if !args.roots.is_empty() {
            cmd.arg("--roots").args(&args.roots);
        }
        if args.run_tests_by_path {
            cmd.arg("--runTestsByPath");
        }
        if !args.find_related_tests.is_empty() {
            cmd.arg("--findRelatedTests").args(&args.find_related_tests);
        }
        for pattern in &args.test_path_ignore_patterns {
            cmd.arg("--testPathIgnorePatterns").arg(pattern);
        }
        if args.run_in_band {
            cmd.arg("--runInBand");
        }
        if args.watch {
            cmd.arg("--watch");
        }
        if args.watch_all {
            cmd.arg("--watchAll");
        }
        if let Some(bail) = args.bail {
            cmd.arg(format!("--bail={}", bail));
        }
        if args.json {
            cmd.arg("--json");
        }
        if let Some(path) = &args.output_file {
            cmd.arg("--outputFile").arg(path);
        }
        if args.verbose {
            cmd.arg("--verbose");
        }
        if args.ci {
            cmd.arg("--ci");
        }
        if let Some((index, count)) = args.shard {
            cmd.arg(format!("--shard={index}/{count}"));
        }
        for pattern in &args.test_path_patterns {
            cmd.arg("--testPathPatterns").arg(pattern);
        }
        if args.coverage {
            cmd.arg("--coverage");
        }
        if args.update_snapshots {
            cmd.arg("-u");
        }
        if args.only_changed {
            cmd.arg("--onlyChanged");
        }
        if args.pass_with_no_tests {
            cmd.arg("--passWithNoTests");
        }
        if let Some(ref max_workers) = args.max_workers {
            cmd.arg(format!("--maxWorkers={}", max_workers));
        }
        if let Some(ref config) = args.config {
            cmd.arg(format!("--config={}", config));
        }
        if let Some(ref pattern) = args.test_name_pattern {
            cmd.arg(format!("--testNamePattern={}", pattern));
        }
        for file in &args.find_related_tests {
            cmd.arg("--findRelatedTests").arg(file);
        }

        let status = cmd.status()?;
        std::process::exit(status.code().unwrap_or(1));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rjest_protocol::RunResponse;

    #[test]
    fn shards_write_once_and_read_a_combined_snapshot() {
        let root = std::env::current_dir().unwrap();
        let temp = std::env::temp_dir().join(format!("rjest-timings-{}", std::process::id()));
        std::fs::create_dir(&temp).unwrap();
        let first = temp.join("first.json");
        let second = temp.join("second.json");
        for (path, name, ms) in [(&first, "a.ts", 43), (&second, "b.ts", 12)] {
            let mut response = empty_response(true);
            response.test_results.push(rjest_protocol::TestFileResult {
                suite_errors: vec![],
                start_time_ms: None,
                path: root.join(name).to_string_lossy().into_owned(),
                passed: true,
                duration_ms: ms,
                tests: vec![],
                console_output: None,
            });
            write_timings(path, &response).unwrap();
            assert!(write_timings(path, &empty_response(true)).is_err());
        }
        let mut args = Args::parse_from(["jest", "--shard=1/2"]);
        args.shard_timings = vec![first.clone(), second.clone()];
        let expected =
            rjest_protocol::SuiteTimings::from([("a.ts".into(), 43), ("b.ts".into(), 12)]);
        assert_eq!(
            args.to_run_request().unwrap().flags.shard_timings,
            Some(expected)
        );
        args.shard_timings.push(first.clone());
        assert!(args.to_run_request().is_err());
        std::fs::remove_file(first).unwrap();
        std::fs::remove_file(second).unwrap();
        std::fs::remove_dir(temp).unwrap();
    }

    pub(crate) fn empty_response(success: bool) -> RunResponse {
        RunResponse {
            success,
            num_passed_suites: 0,
            num_failed_suites: 0,
            num_passed_tests: 0,
            num_failed_tests: 0,
            num_skipped_tests: 0,
            num_todo_tests: 0,
            duration_ms: 0,
            test_results: vec![],
            snapshot_summary: None,
            bailed: false,
            coverage_report: None,
            num_not_run_suites: 0,
        }
    }

    fn args(argv: &[&str]) -> Args {
        Args::try_parse_from(std::iter::once("jest").chain(argv.iter().copied())).unwrap()
    }

    #[test]
    fn fallback_env_needs_a_truthy_value() {
        for value in ["1", "true", "TRUE", "yes", "Yes"] {
            assert!(fallback_requested(Some(value)), "{value:?}");
        }
        for value in ["", "0", "false", "False", "no", "2"] {
            assert!(!fallback_requested(Some(value)), "{value:?}");
        }
        assert!(!fallback_requested(None));
    }

    #[test]
    fn ci_flags_reach_the_daemon() {
        let options = args(&[
            "--ci",
            "--coverage",
            "--shard=2/3",
            "--testPathPatterns",
            "db",
        ]);
        let flags = options.to_run_flags();
        assert!(flags.ci && flags.coverage);
        assert_eq!(flags.shard, Some((2, 3)));
        assert_eq!(flags.test_path_patterns, ["db"]);
        for bad in ["0/2", "3/2", "1/0", "abc"] {
            assert!(Args::try_parse_from(["jest", "--shard", bad]).is_err());
        }
    }

    #[test]
    fn no_tests_found_fails_with_jest_message() {
        let msg = no_tests_message(&empty_response(false), &args(&["missing/"])).unwrap();
        assert!(
            msg.starts_with("No tests found, exiting with code 1"),
            "{msg}"
        );
        assert!(msg.contains("--passWithNoTests"), "{msg}");
    }

    #[test]
    fn pass_with_no_tests_reports_code_0() {
        let msg = no_tests_message(&empty_response(true), &args(&["--passWithNoTests"])).unwrap();
        assert_eq!(msg, "No tests found, exiting with code 0");
    }

    #[test]
    fn only_changed_with_nothing_to_run() {
        let msg = no_tests_message(&empty_response(true), &args(&["-o"])).unwrap();
        assert_eq!(
            msg,
            "No tests found related to files changed since last commit."
        );
    }

    #[test]
    fn no_message_when_suites_ran() {
        let mut response = empty_response(true);
        response.num_passed_suites = 1;
        assert!(no_tests_message(&response, &args(&[])).is_none());
    }
}
