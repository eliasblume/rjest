use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
#[allow(unused_imports)]
use tracing::{debug, info, warn};

use crate::config::{MapperTarget, TransformEntry};
use crate::transform::{Preload, TransformResult, Transformer, PRELOAD_LIMIT};
use indexmap::IndexMap;
use rjest_protocol::{TestError, WorkerHealth, WorkerState};

mod cases;
mod scheduler;

// Keep the original lifetime for large workers and older runtimes without
// memory telemetry. Bound even small workers to limit accumulated state.
const MIN_FILES_PER_WORKER: u64 = 100;
const MAX_FILES_PER_WORKER: u64 = 1_000;
const WORKER_RSS_LIMIT: u64 = 512 * 1024 * 1024;

fn recycle_after_file(files: u64, rss_bytes: Option<u64>) -> bool {
    files >= MAX_FILES_PER_WORKER
        || (files >= MIN_FILES_PER_WORKER
            && rss_bytes.is_none_or(|bytes| bytes == 0 || bytes >= WORKER_RSS_LIMIT))
}

/// Default maximum number of workers in the pool
const DEFAULT_MAX_WORKERS: usize = 4;

/// Get the configured maximum number of workers from environment variable
/// or return the default value
fn get_max_workers_from_env() -> usize {
    std::env::var("RJEST_MAX_WORKERS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(DEFAULT_MAX_WORKERS)
}

/// How long a worker can be idle before being killed (60 seconds)
const WORKER_IDLE_TIMEOUT: Duration = Duration::from_secs(60);

/// Request to run a test file
#[derive(Debug, Serialize)]
struct RunRequest<'a> {
    #[serde(rename = "type")]
    req_type: &'static str,
    path: String,
    code: &'a str,
    config: &'a WorkerConfig,
    #[serde(skip_serializing_if = "Option::is_none")]
    parallel_worker: Option<usize>,
    lazy_imports: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    learn: Option<usize>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    preload: Preload,
}

#[derive(Serialize)]
#[serde(untagged)]
enum TransformReply {
    Code {
        code: Option<String>,
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        revalidate: bool,
    },
    Error {
        error: String,
    },
}

// Formatting JSON directly into ChildStdin makes a pipe write for every
// escaped newline, quote, etc. Serialize a whole line before touching the pipe.
fn write_frame(out: &mut impl Write, buffer: &mut Vec<u8>, value: &impl Serialize) -> Result<()> {
    buffer.clear();
    serde_json::to_writer(&mut *buffer, value)?;
    buffer.push(b'\n');
    out.write_all(buffer)?;
    out.flush()?;
    Ok(())
}

// Workers share stdout with native code and subprocesses. Only parse marked
// records, even when a log is binary, looks like JSON or has no final newline.
fn read_reply(reader: &mut impl BufRead, buffer: &mut Vec<u8>) -> Result<serde_json::Value> {
    loop {
        buffer.clear();
        anyhow::ensure!(
            reader.read_until(b'\n', buffer)? > 0,
            "Worker closed its pipe"
        );
        const PREFIX: &[u8] = b"\x1erjest:";
        if let Some(start) = buffer.windows(PREFIX.len()).position(|s| s == PREFIX) {
            return serde_json::from_slice(&buffer[start + PREFIX.len()..])
                .context("Invalid worker reply");
        }
    }
}

/// Worker configuration passed to each test run
#[derive(Debug, Clone, Serialize)]
pub struct WorkerConfig {
    pub json_output: bool,
    pub root_dir: PathBuf,
    pub ci: bool,
    pub silent: bool,
    pub no_cache: bool,
    #[serde(skip)]
    pub worker_limit: usize,
    pub coverage_dir: Option<PathBuf>,
    pub module_name_mapper: IndexMap<String, MapperTarget>,
    pub transform: IndexMap<String, TransformEntry>,
    pub setup_files: Vec<PathBuf>,
    pub setup_files_after_env: Vec<PathBuf>,
    pub test_timeout: u32,
    pub clear_mocks: bool,
    pub reset_mocks: bool,
    pub restore_mocks: bool,
    pub update_snapshots: bool,
    /// Regex pattern to filter test names
    #[serde(skip_serializing_if = "Option::is_none")]
    pub test_name_pattern: Option<String>,
}

/// Result from running a test file
#[derive(Debug, Clone, Deserialize)]
pub struct TestFileResult {
    #[serde(default)]
    pub suite_errors: Vec<TestError>,
    pub start_time_ms: Option<u64>,
    pub path: String,
    pub passed: bool,
    pub duration_ms: u64,
    pub tests: Vec<TestResult>,
    pub snapshot_summary: Option<SnapshotSummary>,
}

/// Snapshot summary from a test file
#[derive(Debug, Clone, Deserialize, Default)]
pub struct SnapshotSummary {
    pub added: u32,
    pub updated: u32,
    pub matched: u32,
    pub unmatched: u32,
}

/// Result from a single test
#[derive(Debug, Clone, Deserialize)]
pub struct TestResult {
    #[serde(default)]
    pub titles: Vec<String>,
    pub name: String,
    pub status: String,
    pub duration_ms: u64,
    pub error: Option<TestError>,
}

/// A single worker process running in its own thread
struct Worker {
    process: Child,
    /// Number of test files this worker has executed
    tests_run: u64,
    last_rss_bytes: Option<u64>,
    /// Worker ID for tracking
    id: u32,
    /// Path to respawn
    worker_script: PathBuf,
    /// Current lifecycle state
    state: WorkerState,
    /// Path of the test currently being executed (when state is Running)
    current_test_path: Option<PathBuf>,
    /// Last time this worker was used
    last_activity: Instant,
}

impl Worker {
    fn spawn(worker_script: &Path, id: u32) -> Result<Self> {
        let process = crate::node_command()
            .arg(worker_script)
            .arg("--rjest-framed")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .context("Failed to start Node.js worker. Is node installed and in PATH?")?;

        Ok(Self {
            process,
            tests_run: 0,
            last_rss_bytes: None,
            id,
            worker_script: worker_script.to_path_buf(),
            state: WorkerState::Spawning,
            current_test_path: None,
            last_activity: Instant::now(),
        })
    }

    /// Check if this worker has been idle too long
    fn is_idle(&self) -> bool {
        matches!(self.state, WorkerState::Idle)
            && self.last_activity.elapsed() > WORKER_IDLE_TIMEOUT
    }

    /// Check if this worker should be recycled
    fn needs_recycle(&self) -> bool {
        matches!(self.state, WorkerState::Idle | WorkerState::Running)
            && recycle_after_file(self.tests_run, self.last_rss_bytes)
    }

    fn is_alive(&mut self) -> bool {
        match self.process.try_wait() {
            Ok(Some(_)) => {
                self.state = WorkerState::Dead;
                false
            }
            Ok(None) => !matches!(self.state, WorkerState::Dead),
            Err(_) => {
                self.state = WorkerState::Dead;
                false
            }
        }
    }

    /// Respawn this worker if dead or needs recycling
    fn ensure_alive(&mut self) -> Result<()> {
        // A failed exchange can leave an apparently live process with a
        // broken pipe. Never dispatch another file on that stream.
        if self.current_test_path.is_some() || !self.is_alive() || self.needs_recycle() {
            self.transition_to(WorkerState::Recycling);
            self.kill();
            self.tests_run = 0;
            self.last_rss_bytes = None;
            self.current_test_path = None;

            let new_process = crate::node_command()
                .arg(&self.worker_script)
                .arg("--rjest-framed")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::inherit())
                .spawn()
                .context("Failed to respawn worker process")?;
            self.process = new_process;
            self.state = WorkerState::Spawning;
            self.ping()?;
            self.transition_to(WorkerState::Idle);
            debug!("Respawned worker {}", self.id);
        }
        Ok(())
    }

    /// Transition to a new state
    fn transition_to(&mut self, new_state: WorkerState) {
        if self.state != new_state {
            debug!("Worker {}: {:?} -> {:?}", self.id, self.state, new_state);
            self.state = new_state;
        }
    }

    fn run_test(
        &mut self,
        transform: &TransformResult,
        config: &WorkerConfig,
        transformer: &Transformer,
        mut registration: Option<cases::Registration>,
    ) -> Result<TestFileResult> {
        // Ensure worker is alive before running
        self.ensure_alive()?;

        // Transition to Running state
        self.transition_to(WorkerState::Running);
        self.current_test_path = Some(transform.original_path.clone());
        self.last_activity = Instant::now();

        let entry = &transform.original_path;
        let learn = !config.no_cache
            && registration.is_none()
            && self.tests_run == 0
            && config.coverage_dir.is_none()
            && std::env::var("RJEST_EXPERIMENTAL_PRELOAD").as_deref() == Ok("1");
        let request = RunRequest {
            req_type: "run",
            path: transform.original_path.to_string_lossy().to_string(),
            code: transform
                .code
                .as_deref()
                .context("Missing compiled test code")?,
            config,
            parallel_worker: registration.as_ref().map(|r| r.index),
            learn: learn.then_some(PRELOAD_LIMIT),
            lazy_imports: transformer.lazy_imports(),
            preload: if learn {
                transformer.preload(entry, &config.root_dir)
            } else {
                Vec::new()
            },
        };

        // Send request
        let stdin = self.process.stdin.as_mut().context("No stdin")?;
        let mut frame = Vec::new();
        write_frame(stdin, &mut frame, &request)?;
        drop(request);

        // A synchronous CommonJS require can ask the same daemon to compile
        // a dependency. Keep the request on this worker's private pipes.
        let stdout = self.process.stdout.as_mut().context("No stdout")?;
        let mut reader = BufReader::new(stdout);
        let mut line = Vec::new();
        let mut response = loop {
            let message = read_reply(&mut reader, &mut line)?;
            if message["type"] == "cases" {
                let assignment = registration
                    .take()
                    .context("Unexpected case registration")?
                    .assign(&message["cases"]);
                write_frame(stdin, &mut frame, &assignment)?;
                continue;
            }
            if message["type"] != "transform" {
                break message;
            }
            let path = Path::new(
                message["path"]
                    .as_str()
                    .context("Missing dependency path")?,
            );
            let reply = match message["source"].as_str() {
                Some(source) => crate::transform::compile_instrumented(path, source.to_string())
                    .map(|code| TransformReply::Code {
                        code,
                        revalidate: false,
                    }),
                None => {
                    let compiler = if message["eager"] == true {
                        transformer.eager()
                    } else {
                        transformer
                    };
                    compiler.transform(path).map(|result| TransformReply::Code {
                        code: result.code,
                        revalidate: !result.metadata_inputs.is_empty(),
                    })
                }
            }
            .unwrap_or_else(|error| TransformReply::Error {
                error: format!("{}: {error:#}", path.display()),
            });
            write_frame(stdin, &mut frame, &reply)?;
        };

        if response["type"] == "error" {
            anyhow::bail!(
                "Worker error: {}",
                response["message"].as_str().unwrap_or("Unknown error")
            );
        }
        anyhow::ensure!(
            response["type"] == "result"
                && response["path"].as_str() == Some(entry.to_string_lossy().as_ref()),
            "Worker returned an unexpected result"
        );
        self.tests_run += 1;
        self.last_rss_bytes = response["rss_bytes"].as_u64();
        self.current_test_path = None;
        self.transition_to(WorkerState::Idle);
        self.last_activity = Instant::now();

        // Parse response
        if learn && response["passed"] == true {
            if let Ok(paths) =
                serde_json::from_value::<Vec<PathBuf>>(response["dependencies"].take())
            {
                transformer.remember(entry, &paths);
            }
        }
        let result: TestFileResult = serde_json::from_value(response)?;
        Ok(result)
    }

    /// Gracefully terminate the worker process
    /// Transitions: Running/Idle/Spawning -> Terminating -> Dead
    fn kill(&mut self) {
        if matches!(self.state, WorkerState::Dead | WorkerState::Terminating) {
            return;
        }
        self.transition_to(WorkerState::Terminating);

        #[cfg(unix)]
        {
            let pid = self.process.id();

            // Try graceful shutdown with SIGTERM first
            unsafe {
                libc::kill(pid as libc::pid_t, libc::SIGTERM);
            }

            // Wait up to 2 seconds for graceful shutdown
            let timeout = std::time::Duration::from_secs(2);
            let start = std::time::Instant::now();

            loop {
                match self.process.try_wait() {
                    Ok(Some(_)) => {
                        self.transition_to(WorkerState::Dead);
                        return;
                    }
                    Ok(None) => {
                        if start.elapsed() > timeout {
                            unsafe {
                                libc::kill(pid as libc::pid_t, libc::SIGKILL);
                            }
                            let _ = self.process.wait();
                            self.transition_to(WorkerState::Dead);
                            return;
                        }
                        std::thread::sleep(std::time::Duration::from_millis(100));
                    }
                    Err(_) => {
                        self.transition_to(WorkerState::Dead);
                        return;
                    }
                }
            }
        }

        #[cfg(windows)]
        {
            let _ = self.process.kill();
            let _ = self.process.wait();
            self.transition_to(WorkerState::Dead);
        }
    }

    /// Send a warmup request to initialize the worker's Jest runtime
    fn ping(&mut self) -> Result<()> {
        let request = WarmupRequest {
            req_type: "warmup".to_string(),
        };

        let stdin = self.process.stdin.as_mut().context("No stdin")?;
        write_frame(stdin, &mut Vec::new(), &request)?;

        // Read pong response
        let stdout = self.process.stdout.as_mut().context("No stdout")?;
        let mut reader = BufReader::new(stdout);
        let reply = read_reply(&mut reader, &mut Vec::new())?;
        anyhow::ensure!(reply["type"] == "warmed", "Unexpected worker warmup reply");

        self.transition_to(WorkerState::Idle);
        self.last_activity = Instant::now();
        Ok(())
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        self.kill();
    }
}

/// Whether a run should stop scheduling new test files: `bail` is the number of
/// failed test suites to stop after, 0 means never stop early.
pub(crate) fn bail_reached(bail: u32, failed_suites: u32) -> bool {
    bail > 0 && failed_suites >= bail
}

/// Pool of worker processes with parallel execution support
pub struct WorkerPool {
    case_history: cases::History,
    /// Workers wrapped in `Arc<Mutex>` for thread-safe access
    workers: Vec<Arc<Mutex<Worker>>>,
    /// Maximum number of workers allowed (for defensive bounds checking)
    max_workers: usize,
    worker_script: PathBuf,
}

/// Warmup request to pre-initialize workers
#[derive(Debug, Serialize)]
struct WarmupRequest {
    #[serde(rename = "type")]
    req_type: String,
}

impl WorkerPool {
    pub fn limit(requested: usize) -> usize {
        requested.min(get_max_workers_from_env()).clamp(1, 16)
    }

    /// Create a new worker pool (workers are pre-spawned and warmed up)
    pub fn new(max_workers: usize, worker_script: PathBuf) -> Result<Self> {
        let effective_workers = Self::limit(max_workers);
        info!(
            "Creating worker pool with {} workers (requested: {}, env limit: {})",
            effective_workers,
            max_workers,
            get_max_workers_from_env()
        );

        let mut pool = Self {
            case_history: Default::default(),
            workers: Vec::with_capacity(effective_workers),
            max_workers: effective_workers,
            worker_script,
        };
        pool.grow_to(effective_workers);
        anyhow::ensure!(!pool.workers.is_empty(), "No Node workers could be started");
        Ok(pool)
    }

    /// Grow on demand without replacing an already warm worker.
    pub fn grow_to(&mut self, requested: usize) {
        use std::thread;

        let count = Self::limit(requested);
        let existing = self.workers.len();
        if existing >= count {
            return;
        }
        self.max_workers = self.max_workers.max(count);
        for id in existing..count {
            match Worker::spawn(&self.worker_script, id as u32) {
                Ok(worker) => self.workers.push(Arc::new(Mutex::new(worker))),
                Err(e) => {
                    warn!("Failed to spawn worker: {}", e);
                    break;
                }
            }
        }
        let handles: Vec<_> = self.workers[existing..]
            .iter()
            .map(|worker_arc| {
                let worker = Arc::clone(worker_arc);
                thread::spawn(move || {
                    if let Ok(mut w) = worker.lock() {
                        let _ = w.ping();
                    }
                })
            })
            .collect();

        for handle in handles {
            if let Err(e) = handle.join() {
                warn!("Worker warmup thread panicked: {:?}", e);
            }
        }

        debug!("All workers warmed up");
    }

    /// Remove idle workers to free memory
    pub fn cleanup_idle_workers(&mut self) {
        let initial_count = self.workers.len();

        // Serial runs always use the first worker. Keep its module cache and
        // trim idle workers at the tail so worker IDs stay contiguous.
        while self.workers.len() > 1
            && self
                .workers
                .last()
                .is_some_and(|worker| worker.lock().is_ok_and(|w| w.is_idle()))
        {
            self.workers.pop();
        }

        let removed = initial_count.saturating_sub(self.workers.len());
        if removed > 0 {
            info!(
                "Cleaned up {} idle workers, {} remaining (max: {})",
                removed,
                self.workers.len(),
                self.max_workers
            );
        }
    }

    /// Get current number of workers
    pub fn worker_count(&self) -> usize {
        self.workers.len()
    }

    /// Get maximum number of workers allowed
    pub fn max_workers(&self) -> usize {
        self.max_workers
    }

    /// Run a single test file (for compatibility)
    pub fn run_test(
        &mut self,
        transform: &TransformResult,
        config: &WorkerConfig,
        transformer: &Transformer,
    ) -> Result<TestFileResult> {
        debug!(
            "Running test {} in worker",
            transform.original_path.display()
        );

        // Use the first available worker
        if let Some(worker_arc) = self.workers.first() {
            let mut worker = worker_arc
                .lock()
                .map_err(|e| anyhow::anyhow!("Worker lock poisoned: {}", e))?;
            worker.run_test(transform, config, transformer, None)
        } else {
            anyhow::bail!("No workers available")
        }
    }

    /// Run multiple test files in parallel across all workers
    ///
    /// Returns one entry per transform, in order. With `bail` greater than 0, no
    /// new test file is started once `bail` files have failed (files that are
    /// already running finish); files that were never started are `None`.
    pub fn run_tests(
        &mut self,
        transforms: &[TransformResult],
        config: &WorkerConfig,
        bail: u32,
        transformer: &Transformer,
    ) -> Vec<Option<Result<TestFileResult>>> {
        if transforms.is_empty() {
            return vec![];
        }

        let num_tests = transforms.len();
        // Only use as many workers as we have tests to ensure consistent warmup
        let num_workers = self
            .workers
            .len()
            .min(num_tests)
            .min(config.worker_limit)
            .max(1);
        let mut failed: u32 = 0;
        let mut should_stop = |result: &Result<TestFileResult>| {
            if !matches!(result, Ok(r) if r.passed) {
                failed += 1;
            }
            bail_reached(bail, failed)
        };

        // For small number of tests, just run sequentially to avoid thread overhead
        if num_tests <= 1 || num_workers <= 1 {
            let mut results = Vec::with_capacity(num_tests);
            let mut stopped = false;
            for transform in transforms {
                if stopped {
                    results.push(None);
                    continue;
                }
                let result = self.run_test(transform, config, transformer);
                stopped = should_stop(&result);
                results.push(Some(result));
            }
            return results;
        }

        info!(
            "Running {} tests in parallel across {} workers",
            num_tests, num_workers
        );

        let workers = &self.workers[..num_workers];
        scheduler::run_jobs(
            transforms.iter().collect(),
            num_workers,
            |worker_index, transform: &TransformResult| match workers[worker_index].lock() {
                Ok(mut worker) => worker.run_test(transform, config, transformer, None),
                Err(e) => Err(anyhow::anyhow!("Worker lock poisoned: {}", e)),
            },
            || {
                warn!("Worker thread panicked");
                Err(anyhow::anyhow!("Worker thread panicked"))
            },
            &mut should_stop,
        )
    }

    /// Shutdown all workers
    pub fn shutdown(&mut self) {
        info!("Shutting down worker pool");
        for worker_arc in &self.workers {
            if let Ok(mut worker) = worker_arc.lock() {
                worker.kill();
            }
        }
        self.workers.clear();
    }

    /// Get health status of all workers
    pub fn health(&self) -> Vec<WorkerHealth> {
        self.workers
            .iter()
            .filter_map(|worker_arc| {
                match worker_arc.lock() {
                    Ok(mut worker) => {
                        let _ = worker.is_alive(); // Update state if process died
                        Some(WorkerHealth {
                            id: worker.id,
                            state: worker.state,
                            tests_run: worker.tests_run,
                            idle_secs: worker.last_activity.elapsed().as_secs(),
                        })
                    }
                    Err(_) => None,
                }
            })
            .collect()
    }
}

impl Drop for WorkerPool {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// Find the worker script bundled with jestd
pub fn find_worker_script() -> Result<PathBuf> {
    let script = "worker.js";
    // Check relative to executable
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            let candidates = [
                exe_dir.join("../lib/rjest-runtime/src").join(script),
                exe_dir.join("../../crates/rjest-runtime/src").join(script),
                exe_dir.join(script),
            ];

            for candidate in candidates {
                if candidate.exists() {
                    return Ok(candidate.canonicalize()?);
                }
            }
        }
    }

    // Fallback for development
    let manifest_dir = env!("CARGO_MANIFEST_DIR");
    let dev_path = PathBuf::from(manifest_dir)
        .join("../rjest-runtime/src")
        .join(script);
    if dev_path.exists() {
        return Ok(dev_path.canonicalize()?);
    }

    anyhow::bail!("Could not find worker script")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn protocol_ignores_raw_stdout_without_accepting_fake_results() {
        let mut input = BufReader::with_capacity(3, &b"[12:34:56] log\n{\"type\":\"result\"}\n\xffno newline\x1erjest:{\"type\":\"transform\"}\n\x1erjest:{\"type\":\"result\"}\n"[..]);
        let mut buf = Vec::new();
        assert_eq!(
            read_reply(&mut input, &mut buf).unwrap()["type"],
            "transform"
        );
        assert_eq!(read_reply(&mut input, &mut buf).unwrap()["type"], "result");
        assert!(read_reply(&mut input, &mut buf).is_err());
        let mut bad = &b"\x1erjest:broken\n\x1erjest:{}\n"[..];
        assert!(read_reply(&mut bad, &mut buf).is_err());
    }

    #[test]
    fn recycling_extends_only_healthy_workers_and_bounds_their_lifetime() {
        assert!(!recycle_after_file(MIN_FILES_PER_WORKER - 1, None));
        for bytes in [None, Some(0), Some(WORKER_RSS_LIMIT), Some(u64::MAX)] {
            assert!(recycle_after_file(MIN_FILES_PER_WORKER, bytes));
        }
        let small = Some(WORKER_RSS_LIMIT - 1);
        assert!(!recycle_after_file(MIN_FILES_PER_WORKER, small));
        assert!(recycle_after_file(
            MIN_FILES_PER_WORKER + 1,
            Some(WORKER_RSS_LIMIT)
        ));
        assert!(!recycle_after_file(MAX_FILES_PER_WORKER - 1, small));
        assert!(recycle_after_file(MAX_FILES_PER_WORKER, small));
    }

    #[test]
    fn transform_replies_write_one_complete_frame_and_reuse_the_buffer() {
        #[derive(Default)]
        struct Pipe(Vec<Vec<u8>>);
        impl Write for Pipe {
            fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
                self.0.push(data.to_vec());
                Ok(data.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }

        let mut pipe = Pipe::default();
        let mut buffer = Vec::new();
        let source = "let s = \"✓\\\\\";\r\n".repeat(8192);
        let replies = [
            TransformReply::Code {
                code: Some(source.clone()),
                revalidate: false,
            },
            TransformReply::Error {
                error: "bad input\nline 2".into(),
            },
            TransformReply::Code {
                code: None,
                revalidate: false,
            },
            TransformReply::Code {
                code: Some("dependent".into()),
                revalidate: true,
            },
        ];
        for reply in &replies {
            write_frame(&mut pipe, &mut buffer, reply).unwrap();
        }
        let expected = [
            serde_json::json!({"code": source}),
            serde_json::json!({"error": "bad input\nline 2"}),
            serde_json::json!({"code": null}),
            serde_json::json!({"code": "dependent", "revalidate": true}),
        ];
        assert_eq!(pipe.0.len(), expected.len());
        for (frame, value) in pipe.0.iter().zip(expected) {
            assert_eq!(frame.last(), Some(&b'\n'));
            assert_eq!(frame.iter().filter(|&&b| b == b'\n').count(), 1);
            assert_eq!(
                serde_json::from_slice::<serde_json::Value>(frame).unwrap(),
                value
            );
        }
    }

    #[test]
    fn bail_zero_never_stops() {
        assert!(!bail_reached(0, 0));
        assert!(!bail_reached(0, 100));
    }

    #[test]
    fn bail_stops_once_n_suites_have_failed() {
        assert!(!bail_reached(1, 0));
        assert!(bail_reached(1, 1));
        assert!(!bail_reached(3, 2));
        assert!(bail_reached(3, 3));
        assert!(bail_reached(3, 4));
    }

    #[test]
    fn test_worker_config_default_values() {
        let config = WorkerConfig {
            json_output: false,
            root_dir: PathBuf::from("/test"),
            ci: false,
            silent: false,
            no_cache: false,
            worker_limit: 1,
            coverage_dir: None,
            module_name_mapper: Default::default(),
            transform: Default::default(),
            setup_files: vec![],
            setup_files_after_env: vec![],
            test_timeout: 5000,
            clear_mocks: false,
            reset_mocks: false,
            restore_mocks: false,
            update_snapshots: false,
            test_name_pattern: None,
        };

        assert_eq!(config.test_timeout, 5000);
        assert!(!config.clear_mocks);
        assert!(!config.update_snapshots);
    }

    #[test]
    fn test_test_result_creation() {
        let result = TestResult {
            titles: vec![],
            name: "test example".to_string(),
            status: "passed".to_string(),
            duration_ms: 100,
            error: None,
        };

        assert_eq!(result.name, "test example");
        assert_eq!(result.status, "passed");
        assert_eq!(result.duration_ms, 100);
        assert!(result.error.is_none());
    }

    #[test]
    fn test_test_file_result_creation() {
        let result = TestFileResult {
            suite_errors: vec![],
            start_time_ms: None,
            path: "test/example.test.ts".to_string(),
            passed: true,
            duration_ms: 500,
            tests: vec![],
            snapshot_summary: None,
        };

        assert!(result.passed);
        assert_eq!(result.duration_ms, 500);
        assert!(result.tests.is_empty());
        assert!(result.snapshot_summary.is_none());
    }

    #[test]
    fn test_snapshot_summary_default() {
        let summary = SnapshotSummary::default();
        assert_eq!(summary.added, 0);
        assert_eq!(summary.updated, 0);
        assert_eq!(summary.matched, 0);
        assert_eq!(summary.unmatched, 0);
    }

    #[test]
    fn test_snapshot_summary_with_values() {
        let summary = SnapshotSummary {
            added: 2,
            updated: 1,
            matched: 5,
            unmatched: 1,
        };

        assert_eq!(summary.added, 2);
        assert_eq!(summary.updated, 1);
        assert_eq!(summary.matched, 5);
        assert_eq!(summary.unmatched, 1);
    }

    #[test]
    fn test_test_error_creation() {
        let error = TestError {
            location: None,
            message: "Expected 1 to equal 2".to_string(),
            stack: Some("at test (test/example.test.ts:10:5)".to_string()),
            diff: Some("  - Expected\n  + Received\n\n  1\n  2".to_string()),
        };

        assert!(error.message.contains("Expected"));
        assert!(error.stack.is_some());
        assert!(error.diff.is_some());
    }

    #[test]
    fn test_worker_config_with_test_pattern() {
        let config = WorkerConfig {
            json_output: false,
            root_dir: PathBuf::from("/test"),
            ci: false,
            silent: false,
            no_cache: false,
            worker_limit: 1,
            coverage_dir: None,
            module_name_mapper: Default::default(),
            transform: Default::default(),
            setup_files: vec![],
            setup_files_after_env: vec![],
            test_timeout: 5000,
            clear_mocks: false,
            reset_mocks: false,
            restore_mocks: false,
            update_snapshots: false,
            test_name_pattern: Some("skip.*".to_string()),
        };

        assert_eq!(config.test_name_pattern, Some("skip.*".to_string()));
    }
}
