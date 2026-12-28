//! One pnpm and CLI launch per edit loop. Each line is a new run, including
//! normal config, discovery, transform and module invalidation checks.
use crate::{client, Args};
use anyhow::{bail, ensure, Result};
use rjest_protocol::{Request, Response, RunRequest, RunResponse};
use serde::Deserialize;
use std::io::{self, BufRead, Write};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Selection {
    paths: Vec<String>,
    test_name_pattern: Option<String>,
    #[serde(default)]
    find_related_tests: bool,
}

fn request(base: &RunRequest, line: &str) -> Result<RunRequest> {
    let line = line.trim();
    let selection: Selection = if line.starts_with('{') {
        serde_json::from_str(line)?
    } else {
        Selection {
            paths: vec![line.into()],
            test_name_pattern: None,
            find_related_tests: false,
        }
    };
    // An empty runTestsByPath selection normally discovers the whole project.
    ensure!(
        !selection.paths.is_empty() && selection.paths.iter().all(|p| !p.trim().is_empty()),
        "Expected at least one test file"
    );
    let mut run = base.clone();
    run.flags.run_tests_by_path = !selection.find_related_tests;
    if selection.find_related_tests {
        run.flags.find_related_tests = selection.paths;
    } else {
        run.patterns = selection.paths;
    }
    run.flags.json_output = true;
    if selection.test_name_pattern.is_some() {
        run.flags.test_name_pattern = selection.test_name_pattern;
    }
    Ok(run)
}

fn execute(run: RunRequest) -> Result<RunResponse> {
    // The daemon may have idled out between edits. Reconnect before sending
    // each run. Never replay a test batch after a transport failure.
    match client::Client::connect_or_start()?.send_request(Request::Run(run))? {
        Response::Run(response) => Ok(response),
        Response::Error(error) => bail!("{}", error.message),
        _ => bail!("Unexpected response from daemon"),
    }
}

fn serve(
    base: &RunRequest,
    input: impl BufRead,
    mut output: impl Write,
    mut run: impl FnMut(RunRequest) -> Result<RunResponse>,
) -> Result<bool> {
    let mut success = true;
    for line in input.lines() {
        match request(base, &line?).and_then(&mut run) {
            Ok(response) => {
                success &= response.success;
                serde_json::to_writer(&mut output, &response)?;
            }
            Err(error) => {
                success = false;
                let response = serde_json::json!({"success": false, "error": format!("{error:#}")});
                serde_json::to_writer(&mut output, &response)?;
            }
        }
        output.write_all(b"\n")?;
        output.flush()?;
    }
    Ok(success)
}

pub fn run(args: &Args) -> Result<bool> {
    serve(
        &args.to_run_request()?,
        io::stdin().lock(),
        io::stdout().lock(),
        execute,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    #[test]
    fn selections_are_exact_and_name_filters_do_not_leak() {
        let args = Args::parse_from(["jest", "--session", "-t", "default", "--runInBand"]);
        let base = args.to_run_request().unwrap();
        let selected = request(
            &base,
            r#"{"paths":["a.ts","b.ts"],"testNamePattern":"one"}"#,
        )
        .unwrap();
        assert_eq!(selected.patterns, ["a.ts", "b.ts"]);
        assert_eq!(selected.flags.test_name_pattern.as_deref(), Some("one"));
        let related = request(
            &base,
            r#"{"paths":["value.ts","other.ts"],"findRelatedTests":true}"#,
        )
        .unwrap();
        assert_eq!(related.flags.find_related_tests, ["value.ts", "other.ts"]);
        assert!(related.patterns.is_empty() && !related.flags.run_tests_by_path);
        let next = request(&base, "folder with spaces/example.test.ts").unwrap();
        assert!(next.flags.find_related_tests.is_empty());
        assert_eq!(next.patterns, ["folder with spaces/example.test.ts"]);
        assert!(next.flags.run_tests_by_path && next.flags.run_in_band && next.flags.json_output);
        assert_eq!(next.flags.test_name_pattern.as_deref(), Some("default"));
        for invalid in [
            "",
            "  ",
            "{}",
            r#"{"paths":[]}"#,
            r#"{"paths":[],"findRelatedTests":true}"#,
            r#"{"paths":["a.ts"],"findRelatedTests":"false"}"#,
            r#"{"paths":[""]}"#,
            r#"{"paths":["a"],"unknown":true}"#,
        ] {
            assert!(request(&base, invalid).is_err());
        }
        for invalid in [
            "--watch",
            "--daemon-stop",
            "--onlyChanged",
            "--updateSnapshot",
            "file.ts",
        ] {
            assert!(Args::try_parse_from(["jest", "--session", invalid]).is_err());
        }
    }

    #[test]
    fn an_error_has_one_reply_and_does_not_repeat_or_stop_the_next_run() {
        let mut output = Vec::new();
        let mut calls = vec![];
        let base = Args::parse_from(["jest", "--session"])
            .to_run_request()
            .unwrap();
        let ok = serve(&base, &b"bad.ts\r\n{\nok.ts\n"[..], &mut output, |run| {
            calls.push(run.patterns[0].clone());
            if run.patterns[0] == "bad.ts" {
                bail!("error\nsecond line");
            }
            Ok(crate::tests::empty_response(true))
        })
        .unwrap();
        assert!(!ok);
        assert_eq!(calls, ["bad.ts", "ok.ts"]);
        let lines: Vec<serde_json::Value> = std::str::from_utf8(&output)
            .unwrap()
            .lines()
            .map(|s| serde_json::from_str(s).unwrap())
            .collect();
        assert_eq!(lines.len(), 3);
        assert_eq!(lines[0]["error"], "error\nsecond line");
        assert_eq!(lines[1]["success"], false);
        assert_eq!(lines[2]["success"], true);
    }
}
