use anyhow::{Context, Result};
use rjest_protocol::{socket_path, Request, Response, WorkerState};
use std::process::{Command, Stdio};
use std::thread;
use std::time::Duration;

use crate::client;

const MAX_START_ATTEMPTS: u32 = 53;
const START_POLL_INTERVAL_MS: u64 = 100;
const MAX_STOP_ATTEMPTS: u32 = 30;
const STOP_POLL_INTERVAL_MS: u64 = 100;

/// Daemon manager lifecycle states
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DaemonManagerState {
    Checking,
    Stopping { attempt: u32 },
}

// The package sets a cache root for each daemon. A file lock is released
// even if the starter exits unexpectedly. Do not remove the file while
// another process may still have the same inode open.
fn launch_file() -> Option<std::fs::File> {
    let root = std::path::PathBuf::from(std::env::var_os("RJEST_CACHE_DIR")?).join("rjest");
    std::fs::create_dir_all(&root).ok()?;
    std::fs::File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(root.join("startup.lock"))
        .ok()
}

/// Coordinate cold clients only. If locking is unavailable, the daemon's
/// exclusive socket bind still prevents two listeners.
pub fn start_and_connect() -> Result<client::Client> {
    let file = launch_file();
    let mut started = false;
    for attempt in 0..MAX_START_ATTEMPTS {
        if !started
            && !file
                .as_ref()
                .is_some_and(|f| matches!(f.try_lock(), Err(std::fs::TryLockError::WouldBlock)))
        {
            // Another client may have finished startup just before this lock.
            if let Ok(client) = client::Client::new() {
                return Ok(client);
            }
            eprintln!("Starting rjest daemon...");
            start()?;
            started = true;
        }
        let delay = (10 << attempt.min(4)).min(START_POLL_INTERVAL_MS);
        thread::sleep(Duration::from_millis(delay));
        if let Ok(client) = client::Client::new() {
            return Ok(client);
        }
    }
    anyhow::bail!("Daemon failed to start within timeout")
}

/// Start the daemon as a background process
fn start() -> Result<()> {
    // Find the jestd binary - it should be alongside this binary
    let current_exe = std::env::current_exe()?;
    let bin_dir = current_exe.parent().context("No parent directory")?;
    let jestd_path = bin_dir.join(format!("jestd{}", std::env::consts::EXE_SUFFIX));

    if !jestd_path.exists() {
        anyhow::bail!(
            "jestd daemon not found at {}. Please ensure it's installed.",
            jestd_path.display()
        );
    }

    // Spawn daemon in background
    let mut command = Command::new(&jestd_path);
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
        // Even with null stdio, other inheritable handles can keep the
        // calling agent's redirected output pipes open until jestd exits.
        command
            .inherit_handles(false)
            .env_remove("RJEST_LOCAL_DAEMON");
        // pnpm can close its job on a nonzero script exit, including a normal
        // failed assertion. Ask for an independent lifetime only when bounded
        // by the package's idle timer. Outer supervisors can still retain ownership.
        if std::env::var("RJEST_LOCAL_DAEMON").as_deref() == Ok("1")
            && rjest_protocol::idle_timeout(
                std::env::var("RJEST_IDLE_TIMEOUT_SECS").ok().as_deref(),
            )
            .is_some()
        {
            command.creation_flags(CREATE_NO_WINDOW | CREATE_BREAKAWAY_FROM_JOB);
            match command.spawn() {
                Ok(_) => return Ok(()),
                Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => (),
                Err(e) => return Err(e).context("Failed to spawn daemon"),
            }
        }
        // A restrictive job may deny breakaway. Start normally inside it.
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command.spawn().context("Failed to spawn daemon")?;

    Ok(())
}

/// Get daemon status
pub fn status() -> Result<()> {
    if !client::ping()? {
        println!("Daemon is not running");
        return Ok(());
    }

    let response = client::send_request(Request::Status)?;

    match response {
        Response::Status(status) => {
            println!("rjest daemon v{}", status.version);
            println!("Uptime: {}s", status.uptime_secs);
            println!("Projects tracked: {}", status.projects_count);
            println!();
            println!("Cache:");
            println!(
                "  Transforms: {} ({} bytes)",
                status.cache_stats.transform_count, status.cache_stats.transform_size_bytes
            );
            println!("  Graphs: {}", status.cache_stats.graph_count);
            println!("  Hit rate: {:.1}%", status.cache_stats.hit_rate * 100.0);
            println!();
            println!("Workers:");
            println!("  Active: {}", status.worker_stats.active);
            println!("  Idle: {}", status.worker_stats.idle);
            println!("  Total tests run: {}", status.worker_stats.total_tests_run);
        }
        Response::Error(err) => {
            eprintln!("Error getting status: {}", err.message);
        }
        _ => {
            eprintln!("Unexpected response");
        }
    }

    Ok(())
}

/// Stop the daemon
pub fn stop() -> Result<()> {
    let mut state = DaemonManagerState::Checking;

    loop {
        state = match state {
            DaemonManagerState::Checking => {
                if !client::ping()? {
                    println!("Daemon is not running");
                    return Ok(());
                }

                let response = match client::send_request(Request::Shutdown) {
                    // The Windows pipe may close before the final ACK is delivered.
                    Err(_) if !client::ping()? => return Ok(()),
                    result => result?,
                };
                match response {
                    Response::ShuttingDown => {
                        println!("Daemon stopping...");
                        DaemonManagerState::Stopping { attempt: 1 }
                    }
                    Response::Error(err) => {
                        eprintln!("Error stopping daemon: {}", err.message);
                        return Ok(());
                    }
                    _ => {
                        eprintln!("Unexpected response");
                        return Ok(());
                    }
                }
            }
            DaemonManagerState::Stopping { attempt } => {
                if attempt > MAX_STOP_ATTEMPTS {
                    anyhow::bail!("Timed out waiting for daemon shutdown");
                }

                thread::sleep(Duration::from_millis(STOP_POLL_INTERVAL_MS));
                let sock = socket_path();
                if !sock.exists() || !client::ping()? {
                    println!("Daemon stopped");
                    return Ok(());
                }
                DaemonManagerState::Stopping {
                    attempt: attempt + 1,
                }
            }
        };
    }
}

/// Health check - detailed diagnostics
pub fn health() -> Result<()> {
    if !client::ping()? {
        println!("Health: \x1b[31mUNHEALTHY\x1b[0m");
        println!("Status: Daemon is not running");
        std::process::exit(1);
    }

    let response = client::send_request(Request::Health)?;

    match response {
        Response::Health(health) => {
            // Health status
            if health.healthy {
                println!("Health: \x1b[32mHEALTHY\x1b[0m");
            } else {
                println!("Health: \x1b[31mUNHEALTHY\x1b[0m");
            }

            println!();
            println!("Version:         {}", health.version);
            println!("Uptime:          {}s", health.uptime_secs);
            println!("Response time:   {} us", health.latency_us);
            println!("Memory:          {} KB", health.memory_bytes / 1024);
            println!();
            println!("Resources:");
            println!("  Cached projects:  {}", health.cached_projects);
            println!("  Watch sessions:   {}", health.watch_sessions);

            if !health.workers.is_empty() {
                println!();
                println!("Workers:");
                for worker in &health.workers {
                    let status = match worker.state {
                        WorkerState::Dead => "\x1b[31mDEAD\x1b[0m",
                        WorkerState::Running => "\x1b[33mBUSY\x1b[0m",
                        WorkerState::Terminating => "\x1b[33mSTOPPING\x1b[0m",
                        WorkerState::Spawning | WorkerState::WarmingUp => "\x1b[36mWARMING\x1b[0m",
                        WorkerState::Idle | WorkerState::Recycling => "\x1b[32mIDLE\x1b[0m",
                    };
                    println!(
                        "  Worker {}: {} - {} tests run, idle {}s",
                        worker.id, status, worker.tests_run, worker.idle_secs
                    );
                }
            }

            if !health.issues.is_empty() {
                println!();
                println!("\x1b[31mIssues:\x1b[0m");
                for issue in &health.issues {
                    println!("  - {}", issue);
                }
            }

            if !health.healthy {
                std::process::exit(1);
            }
        }
        Response::Error(err) => {
            eprintln!("Error getting health: {}", err.message);
            std::process::exit(1);
        }
        _ => {
            eprintln!("Unexpected response");
            std::process::exit(1);
        }
    }

    Ok(())
}
