//! Experimental command executor and native Rust context budgeting engine for Yokerun.
//!
//! Subcommands:
//!   yokerun-sandboxd context-plan     reads ContextPlanRequest JSON on stdin, emits ContextPlanResponse JSON on stdout
//!
//! Daemon Environment:
//!   YOKERUN_SESSION_KEY               required, at least 16 characters; sent by clients as `X-Session-Key`
//!   YOKERUN_WORKSPACE_ROOT            default /workspace; must exist
//!   YOKERUN_SANDBOXD_HOST / PORT      default 127.0.0.1 / 8080 (PORT=0 picks a free port)
//!   YOKERUN_SANDBOXD_TMP              private tmp directory, default /tmp/yokerun
//!   YOKERUN_SANDBOXD_RUN_AS           "uid:gid" to run commands as, for example 1000:1000
//!   YOKERUN_SANDBOXD_EXTRA_READ_ONLY  colon-separated extra read-only paths (toolchains and the like)
//!   YOKERUN_SANDBOXD_MAX_CONCURRENT   default 8
//!   YOKERUN_SANDBOXD_ALLOW_UNCONFINED set to 1 to start without Landlock (development only)

mod app;
mod confine;
mod context_engine;
mod exec;

use std::{
    io::Read,
    net::TcpListener,
    path::{Path, PathBuf},
    process::ExitCode,
};
use tokio::sync::Semaphore;

fn fail(message: impl std::fmt::Display) -> ExitCode {
    eprintln!("yokerun-sandboxd: {message}");
    ExitCode::from(1)
}

fn parse_run_as(value: &str) -> Result<(u32, u32), String> {
    let (uid, gid) = value.split_once(':').ok_or("YOKERUN_SANDBOXD_RUN_AS must look like 1000:1000")?;
    let parse = |part: &str| part.parse::<u32>().map_err(|_| "YOKERUN_SANDBOXD_RUN_AS must look like 1000:1000".to_string());
    Ok((parse(uid)?, parse(gid)?))
}

fn run_context_plan_cli() -> ExitCode {
    let mut raw = String::new();
    if let Err(err) = std::io::stdin().read_to_string(&mut raw) {
        return fail(format!("failed to read stdin: {err}"));
    }
    match context_engine::plan_from_json(&raw) {
        Ok(json) => {
            println!("{json}");
            ExitCode::SUCCESS
        }
        Err(err) => fail(err),
    }
}

fn main() -> ExitCode {
    if std::env::args().nth(1).as_deref() == Some("context-plan") {
        return run_context_plan_cli();
    }

    tracing_subscriber::fmt().with_writer(std::io::stderr).init();

    let Ok(session_key) = std::env::var("YOKERUN_SESSION_KEY") else {
        return fail("YOKERUN_SESSION_KEY is required");
    };
    if session_key.len() < 16 {
        return fail("YOKERUN_SESSION_KEY must be at least 16 characters");
    }
    let workspace = match Path::new(&std::env::var("YOKERUN_WORKSPACE_ROOT").unwrap_or_else(|_| "/workspace".into())).canonicalize() {
        Ok(path) if path.is_dir() => path,
        _ => return fail("YOKERUN_WORKSPACE_ROOT must be an existing directory"),
    };
    let run_as = match std::env::var("YOKERUN_SANDBOXD_RUN_AS") {
        Ok(value) => match parse_run_as(&value) {
            Ok(pair) => Some(pair),
            Err(message) => return fail(message),
        },
        Err(_) => None,
    };
    let tmp = PathBuf::from(std::env::var("YOKERUN_SANDBOXD_TMP").unwrap_or_else(|_| "/tmp/yokerun".into()));
    if let Err(err) = std::fs::create_dir_all(&tmp) {
        return fail(format!("cannot create {}: {err}", tmp.display()));
    }
    let tmp = match tmp.canonicalize() {
        Ok(path) => path,
        Err(err) => return fail(format!("cannot resolve {}: {err}", tmp.display())),
    };
    if let Some((uid, gid)) = run_as {
        if let Err(err) = std::os::unix::fs::chown(&tmp, Some(uid), Some(gid)) {
            return fail(format!("cannot hand {} to {uid}:{gid}: {err}", tmp.display()));
        }
    } else if unsafe { libc::geteuid() } == 0 {
        tracing::warn!("commands run as root; set YOKERUN_SANDBOXD_RUN_AS so they cannot read this process's environment through /proc");
    }
    let extra: Vec<PathBuf> = std::env::var("YOKERUN_SANDBOXD_EXTRA_READ_ONLY")
        .unwrap_or_default()
        .split(':')
        .filter(|part| !part.is_empty())
        .map(PathBuf::from)
        .collect();
    let max_concurrent = std::env::var("YOKERUN_SANDBOXD_MAX_CONCURRENT").ok().and_then(|v| v.parse().ok()).unwrap_or(8usize).max(1);

    // Bind first: once confined, this process may still accept connections, but this keeps the order simple.
    let host = std::env::var("YOKERUN_SANDBOXD_HOST").unwrap_or_else(|_| "127.0.0.1".into());
    let port = std::env::var("PORT").ok().and_then(|v| v.parse::<u16>().ok()).unwrap_or(8080);
    let listener = match TcpListener::bind((host.as_str(), port)) {
        Ok(listener) => listener,
        Err(err) => return fail(format!("cannot listen on {host}:{port}: {err}")),
    };
    if let Err(err) = listener.set_nonblocking(true) {
        return fail(err);
    }

    // The key lives in this process only. Keep other processes from reading its memory or environment.
    std::env::remove_var("YOKERUN_SESSION_KEY");
    unsafe {
        libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0);
    }

    // Confine before any thread exists, so the async runtime's workers and every child inherit it.
    let confined = match confine::apply(&confine::Layout { workspace: &workspace, tmp: &tmp, extra_read_only: &extra }) {
        Ok(()) => true,
        Err(message) if std::env::var("YOKERUN_SANDBOXD_ALLOW_UNCONFINED").as_deref() == Ok("1") => {
            tracing::warn!("running WITHOUT confinement: {message}");
            false
        }
        Err(message) => return fail(format!("{message} (set YOKERUN_SANDBOXD_ALLOW_UNCONFINED=1 to run without it, for development only)")),
    };

    let runtime = match tokio::runtime::Builder::new_multi_thread().enable_all().build() {
        Ok(runtime) => runtime,
        Err(err) => return fail(err),
    };
    runtime.block_on(async move {
        let listener = tokio::net::TcpListener::from_std(listener).expect("listener is non-blocking");
        let address = listener.local_addr().expect("listener has an address");
        let router = app::router(app::State_ {
            session_key,
            workspace,
            tmp,
            run_as,
            confined,
            slots: Semaphore::new(max_concurrent),
        });
        println!("listening on http://{address}");
        let served = axum::serve(listener, router).with_graceful_shutdown(shutdown()).await;
        match served {
            Ok(()) => ExitCode::SUCCESS,
            Err(err) => fail(err),
        }
    })
}

async fn shutdown() {
    use tokio::signal::unix::{signal, SignalKind};
    let mut term = signal(SignalKind::terminate()).expect("SIGTERM handler");
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {}
        _ = term.recv() => {}
    }
}
