use rjest_protocol::{RunResponse, TestError, TestFileResult, TestResult, TestStatus};
use serde_json::{json, Value};
use std::time::{SystemTime, UNIX_EPOCH};

fn diagnostic(error: &TestError) -> String {
    match &error.stack {
        Some(stack) if stack.contains(&error.message) => stack.clone(),
        Some(stack) => format!("{}\n{stack}", error.message),
        None => error.message.clone(),
    }
}

fn assertion(test: &TestResult) -> Value {
    let (title, parents) = test.titles.split_last().unwrap_or((&test.name, &[]));
    let status = match test.status {
        TestStatus::Skipped => "pending",
        TestStatus::Todo => "todo",
        TestStatus::Passed => "passed",
        TestStatus::Failed => "failed",
    };
    json!({
        "title": title,
        "ancestorTitles": parents,
        "fullName": test.name,
        "status": status,
        "duration": matches!(test.status, TestStatus::Passed | TestStatus::Failed).then_some(test.duration_ms),
        "failureMessages": test.error.iter().map(diagnostic).collect::<Vec<_>>(),
        "failureDetails": test.error.iter().collect::<Vec<_>>(),
        "location": test.error.as_ref().and_then(|e| e.location.as_ref()),
        "invocations": 1,
        "retryReasons": [],
    })
}

fn suite_status(file: &TestFileResult) -> &'static str {
    if !file.passed {
        "failed"
    } else if !file.tests.is_empty() && file.tests.iter().all(|t| t.status == TestStatus::Skipped) {
        "skipped"
    } else if file.tests.iter().any(|t| t.status == TestStatus::Skipped) {
        "focused"
    } else {
        "passed"
    }
}

fn suite(file: &TestFileResult, now: u64) -> Value {
    let start = file
        .start_time_ms
        .unwrap_or_else(|| now.saturating_sub(file.duration_ms));
    let messages = file
        .suite_errors
        .iter()
        .chain(file.tests.iter().filter_map(|t| t.error.as_ref()))
        .map(diagnostic)
        .collect::<Vec<_>>();
    json!({
        "name": file.path,
        "status": suite_status(file),
        "startTime": start,
        "endTime": start + file.duration_ms,
        "assertionResults": file.tests.iter().map(assertion).collect::<Vec<_>>(),
        "message": messages.join("\n\n"),
        "summary": "",
    })
}

// Keep the original keys for existing JSON consumers. --machine and session
// replies retain the native protocol without the additional Jest report.
pub(super) fn report(run: &RunResponse) -> serde_json::Result<Value> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let pending = run
        .test_results
        .iter()
        .filter(|f| suite_status(f) == "skipped")
        .count() as u32;
    let runtime_errors = run
        .test_results
        .iter()
        .filter(|f| !f.suite_errors.is_empty())
        .count();
    let mut report = serde_json::to_value(run)?;
    let fields = report
        .as_object_mut()
        .expect("run results serialize as an object");
    let mut snapshot = match &run.snapshot_summary {
        Some(s) => json!(s),
        None => json!({"added":0,"updated":0,"matched":0,"unmatched":0,"unchecked":0,"removed":0}),
    };
    snapshot["total"] = json!(run
        .snapshot_summary
        .as_ref()
        .map_or(0, |s| s.added + s.updated + s.matched + s.unmatched));
    snapshot["failure"] = json!(run
        .snapshot_summary
        .as_ref()
        .is_some_and(|s| s.unmatched > 0));
    let mut summary = json!({
        "numTotalTestSuites": run.num_passed_suites + run.num_failed_suites + run.num_not_run_suites,
        "numPassedTestSuites": run.num_passed_suites.saturating_sub(pending),
        "numFailedTestSuites": run.num_failed_suites,
        "numPendingTestSuites": pending,
        "numRuntimeErrorTestSuites": runtime_errors,
        "numTotalTests": run.num_passed_tests + run.num_failed_tests + run.num_skipped_tests + run.num_todo_tests,
        "numPassedTests": run.num_passed_tests,
        "numFailedTests": run.num_failed_tests,
        "numPendingTests": run.num_skipped_tests,
        "numTodoTests": run.num_todo_tests,
        "startTime": now.saturating_sub(run.duration_ms),
        "snapshot": snapshot,
        "wasInterrupted": false,
    });
    fields.append(summary.as_object_mut().unwrap());
    fields.insert(
        "testResults".into(),
        Value::Array(
            run.test_results
                .iter()
                .map(|file| suite(file, now))
                .collect(),
        ),
    );
    Ok(report)
}
