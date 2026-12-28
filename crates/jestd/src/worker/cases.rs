//! Opt-in case parallelism within a single file. Workers register first and
//! wait for the coordinator, so a different test tree cannot omit a case.
use super::{TestFileResult, TransformResult, Transformer, WorkerConfig, WorkerPool};
use anyhow::{ensure, Context, Result};
use std::collections::HashMap;
use std::sync::mpsc::{channel, Sender};
use std::time::Instant;

type Cases = Vec<(String, String)>;
type Submission = (usize, Cases, Sender<Vec<usize>>);
pub(super) type History = HashMap<blake3::Hash, Vec<u64>>;

pub(super) struct Registration {
    pub index: usize,
    tx: Sender<Submission>,
}

impl Registration {
    pub fn assign(self, cases: &serde_json::Value) -> Option<Vec<usize>> {
        let cases = serde_json::from_value(cases.clone()).ok()?;
        let (reply, rx) = channel();
        self.tx.send((self.index, cases, reply)).ok()?;
        // Closing every sender completes collection even if another worker
        // failed to load the file. A dropped reply cancels the waiting suite.
        drop(self.tx);
        rx.recv().ok()
    }
}

// Longest first, with stable registration order for ties. Keep duplicate
// names on the same worker to retain snapshot counters and ordering.
fn owners(cases: &Cases, costs: &[u64], count: usize) -> Vec<usize> {
    let mut order: Vec<_> = (0..cases.len()).filter(|&i| cases[i].1 == "run").collect();
    let cost = |i: usize| costs.get(i).copied().unwrap_or(1).max(1);
    order.sort_by_key(|&i| std::cmp::Reverse(cost(i)));
    let mut loads = vec![0u64; count];
    let mut by_name = HashMap::new();
    let mut result = vec![0; cases.len()];
    for i in order {
        let worker = *by_name
            .entry(&cases[i].0)
            .or_insert_with(|| (0..count).min_by_key(|&k| loads[k]).unwrap());
        loads[worker] = loads[worker].saturating_add(cost(i));
        result[i] = worker;
    }
    result
}

fn diagnostic(result: &TestFileResult) -> &str {
    result
        .suite_errors
        .iter()
        .chain(result.tests.iter().filter_map(|test| test.error.as_ref()))
        .map(|e| e.message.as_str())
        .find(|&msg| msg != "Parallel test registration cancelled")
        .unwrap_or("missing or inconsistent test results")
}

impl WorkerPool {
    pub(crate) fn run_parallel(
        &mut self,
        transform: &TransformResult,
        config: &WorkerConfig,
        transformer: &Transformer,
    ) -> Result<TestFileResult> {
        let started = Instant::now();
        let count = config.worker_limit.min(self.workers.len());
        let (key, cases, assignment, results) = std::thread::scope(|scope| -> Result<_> {
            let (tx, rx) = channel();
            let handles: Vec<_> = self.workers[..count]
                .iter()
                .enumerate()
                .map(|(index, worker)| {
                    let registration = Registration {
                        index,
                        tx: tx.clone(),
                    };
                    scope.spawn(move || {
                        worker
                            .lock()
                            .map_err(|_| anyhow::anyhow!("Worker lock poisoned"))?
                            .run_test(transform, config, transformer, Some(registration))
                    })
                })
                .collect();
            drop(tx);
            let mut plans: Vec<Submission> = rx.into_iter().collect();
            let complete = plans.len() == count;
            let agreed = complete && plans.iter().all(|(_, cases, _)| cases == &plans[0].1);
            let cases = if agreed {
                std::mem::take(&mut plans[0].1)
            } else {
                Vec::new()
            };
            // Only keep timing estimates. A new registration list, filter or
            // order gets a fresh plan. Never cache outcomes or test values.
            let key = blake3::hash(&serde_json::to_vec(&(
                transform.original_path.to_string_lossy(),
                &cases,
            ))?);
            let costs = self
                .case_history
                .get(&key)
                .map(Vec::as_slice)
                .unwrap_or_default();
            let assignment = owners(&cases, costs, count);
            for (id, _, reply) in plans {
                if agreed {
                    let selected = assignment
                        .iter()
                        .enumerate()
                        .filter_map(|(i, &owner)| (owner == id && cases[i].1 == "run").then_some(i))
                        .collect();
                    let _ = reply.send(selected);
                }
            }
            let mut results = Vec::new();
            for handle in handles {
                results.push(
                    handle
                        .join()
                        .map_err(|_| anyhow::anyhow!("Parallel worker panicked"))??,
                );
            }
            if !complete {
                let error = results
                    .iter()
                    .map(diagnostic)
                    .find(|&s| s != "missing or inconsistent test results")
                    .unwrap_or("No tests registered");
                anyhow::bail!("Parallel test registration failed: {error}");
            }
            ensure!(
                agreed,
                "Workers registered different tests or filters. Rerun without --parallelTests."
            );
            Ok((key, cases, assignment, results))
        })?;

        let mut combined = TestFileResult {
            suite_errors: vec![],
            start_time_ms: results.iter().filter_map(|r| r.start_time_ms).min(),
            path: transform.original_path.to_string_lossy().into_owned(),
            tests: Vec::with_capacity(cases.len()),
            passed: true,
            duration_ms: started.elapsed().as_millis() as u64,
            snapshot_summary: None,
        };
        let mut ordered: Vec<_> = vec![None; cases.len()];
        for (id, result) in results.into_iter().enumerate() {
            ensure!(
                result.path == combined.path && result.tests.len() == cases.len(),
                "Parallel suite failed: {}",
                diagnostic(&result)
            );
            combined.passed &= result.passed;
            combined.suite_errors.extend(result.suite_errors);
            if let Some(s) = result.snapshot_summary {
                let total = combined
                    .snapshot_summary
                    .get_or_insert_with(Default::default);
                total.added += s.added;
                total.updated += s.updated;
                total.matched += s.matched;
                total.unmatched += s.unmatched;
            }
            for (i, test) in result.tests.into_iter().enumerate() {
                let (name, status) = &cases[i];
                let valid = if status != "run" {
                    &test.status == status
                } else if assignment[i] == id {
                    matches!(test.status.as_str(), "passed" | "failed")
                } else {
                    test.status == "skipped"
                };
                ensure!(
                    valid && &test.name == name,
                    "Inconsistent parallel result at case {}",
                    i + 1
                );
                if assignment[i] == id {
                    ordered[i] = Some(test);
                }
            }
        }
        combined.tests = ordered
            .into_iter()
            .collect::<Option<_>>()
            .context("Incomplete parallel results")?;
        if combined.passed && cases.len() <= 32_768 {
            if self.case_history.len() >= 64 && !self.case_history.contains_key(&key) {
                self.case_history.clear();
            }
            self.case_history
                .insert(key, combined.tests.iter().map(|t| t.duration_ms).collect());
        }
        Ok(combined)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn timings_balance_outliers_and_preserve_duplicate_titles() {
        let mut items: Cases = ["a", "b", "c", "d", "b"]
            .iter()
            .map(|s| (s.to_string(), "run".into()))
            .collect();
        items.push(("skip".into(), "skipped".into()));
        assert_eq!(owners(&items, &[], 2), [0, 1, 0, 1, 1, 0]);
        assert_eq!(owners(&items, &[2, 1, 30, 1, 1, 50], 2), [1, 1, 0, 1, 1, 0]);
    }
}
