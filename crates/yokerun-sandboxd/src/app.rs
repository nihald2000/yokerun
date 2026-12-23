//! HTTP surface. Routes and the `X-Session-Key` header follow packages/sandboxd where they overlap.

use crate::context_engine::{self, ContextPlanRequest};
use crate::exec::{self, Event, Job};
use axum::{
    body::Body,
    extract::{DefaultBodyLimit, Request, State},
    http::{header, HeaderValue, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde::Deserialize;
use serde_json::json;
use std::{path::PathBuf, sync::Arc, time::Duration};
use subtle::ConstantTimeEq;
use tokio::sync::{mpsc, Semaphore};
use tokio_stream::{wrappers::ReceiverStream, StreamExt};

const MAX_COMMAND_BYTES: usize = 128 * 1024;
const DEFAULT_TIMEOUT_SEC: u64 = 120;
const MAX_TIMEOUT_SEC: u64 = 600;
const DEFAULT_OUTPUT_BYTES: usize = 1024 * 1024;
const MAX_OUTPUT_BYTES: usize = 16 * 1024 * 1024;

pub struct State_ {
    pub session_key: String,
    pub workspace: PathBuf,
    pub tmp: PathBuf,
    pub run_as: Option<(u32, u32)>,
    pub confined: bool,
    pub slots: Semaphore,
}

type Shared = Arc<State_>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExecRequest {
    command: String,
    cwd: Option<String>,
    timeout_sec: Option<u64>,
    max_output_bytes: Option<usize>,
}

pub fn router(state: State_) -> Router {
    let state: Shared = Arc::new(state);
    let protected = Router::new()
        .route("/exec", post(exec_buffered))
        .route("/exec/stream", post(exec_stream))
        .route("/context/plan", post(context_plan_handler))
        .layer(middleware::from_fn_with_state(state.clone(), require_key))
        .layer(DefaultBodyLimit::max(MAX_COMMAND_BYTES + 4096));
    Router::new()
        .route("/health", get(health))
        .merge(protected)
        .with_state(state)
}

async fn context_plan_handler(Json(request): Json<ContextPlanRequest>) -> Response {
    let plan = context_engine::plan_context(&request);
    (StatusCode::OK, Json(plan)).into_response()
}

fn error(status: StatusCode, message: &str) -> Response {
    (status, Json(json!({ "error": message }))).into_response()
}

pub fn keys_match(provided: &[u8], expected: &[u8]) -> bool {
    provided.len() == expected.len() && bool::from(provided.ct_eq(expected))
}

async fn require_key(State(state): State<Shared>, request: Request, next: Next) -> Response {
    let provided = request
        .headers()
        .get("x-session-key")
        .map(HeaderValue::as_bytes)
        .unwrap_or_default();
    if provided.is_empty() || !keys_match(provided, state.session_key.as_bytes()) {
        return error(StatusCode::UNAUTHORIZED, "Unauthorized: invalid or missing X-Session-Key");
    }
    next.run(request).await
}

async fn health(State(state): State<Shared>) -> Response {
    let body = json!({ "ok": true, "osEnforced": state.confined, "confinement": if state.confined { "landlock" } else { "none" } });
    (StatusCode::OK, Json(body)).into_response()
}

/// Validates the request and starts the job. The returned receiver yields its events.
fn start(state: &Shared, request: ExecRequest) -> Result<mpsc::Receiver<Event>, Response> {
    if request.command.trim().is_empty() || request.command.len() > MAX_COMMAND_BYTES {
        return Err(error(StatusCode::BAD_REQUEST, "command must be 1 byte to 128 KiB"));
    }
    let cwd = exec::resolve_cwd(&state.workspace, request.cwd.as_deref())
        .map_err(|message| error(StatusCode::BAD_REQUEST, &message))?;
    let permit = state
        .slots
        .try_acquire()
        .map_err(|_| error(StatusCode::TOO_MANY_REQUESTS, "too many commands are running"))?;
    permit.forget();

    let job = Job {
        command: request.command,
        cwd,
        home: state.workspace.clone(),
        tmp: state.tmp.clone(),
        timeout: Duration::from_secs(request.timeout_sec.unwrap_or(DEFAULT_TIMEOUT_SEC).clamp(1, MAX_TIMEOUT_SEC)),
        max_output: request.max_output_bytes.unwrap_or(DEFAULT_OUTPUT_BYTES).min(MAX_OUTPUT_BYTES),
        run_as: state.run_as,
    };
    let (tx, rx) = mpsc::channel(64);
    let state = state.clone();
    tokio::spawn(async move {
        let failed = tx.clone();
        if let Err(err) = exec::run(job, tx).await {
            tracing::warn!("command could not run: {err}");
            let _ = failed.send(Event::Stderr(format!("could not start command: {err}\n"))).await;
            let _ = failed.send(Event::Exit { exit_code: 127, timed_out: false, truncated: false }).await;
        }
        state.slots.add_permits(1);
    });
    Ok(rx)
}

async fn exec_buffered(State(state): State<Shared>, Json(request): Json<ExecRequest>) -> Response {
    let cwd = request.cwd.clone().unwrap_or_default();
    let mut events = match start(&state, request) {
        Ok(events) => events,
        Err(response) => return response,
    };
    let (mut stdout, mut stderr) = (String::new(), String::new());
    while let Some(event) = events.recv().await {
        match event {
            Event::Stdout(text) => stdout.push_str(&text),
            Event::Stderr(text) => stderr.push_str(&text),
            Event::Exit { exit_code, timed_out, truncated } => {
                let body = json!({
                    "exitCode": exit_code, "stdout": stdout, "stderr": stderr,
                    "timedOut": timed_out, "truncated": truncated, "cwd": cwd,
                });
                return (StatusCode::OK, Json(body)).into_response();
            }
        }
    }
    error(StatusCode::INTERNAL_SERVER_ERROR, "command ended without a result")
}

/// Newline-delimited JSON: `{"type":"stdout","data":..}`, `{"type":"stderr",..}`, then one `{"type":"exit",..}`.
async fn exec_stream(State(state): State<Shared>, Json(request): Json<ExecRequest>) -> Response {
    let events = match start(&state, request) {
        Ok(events) => events,
        Err(response) => return response,
    };
    let lines = ReceiverStream::new(events).map(|event| {
        let value = match event {
            Event::Stdout(data) => json!({ "type": "stdout", "data": data }),
            Event::Stderr(data) => json!({ "type": "stderr", "data": data }),
            Event::Exit { exit_code, timed_out, truncated } => {
                json!({ "type": "exit", "exitCode": exit_code, "timedOut": timed_out, "truncated": truncated })
            }
        };
        Ok::<_, std::convert::Infallible>(format!("{value}\n"))
    });
    let mut response = Response::new(Body::from_stream(lines));
    response
        .headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static("application/x-ndjson"));
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

#[cfg(test)]
mod tests {
    use super::keys_match;

    #[test]
    fn key_comparison_requires_an_exact_match() {
        assert!(keys_match(b"abcdefghijklmnop", b"abcdefghijklmnop"));
        assert!(!keys_match(b"abcdefghijklmnoq", b"abcdefghijklmnop"));
        assert!(!keys_match(b"abc", b"abcdefghijklmnop"));
        assert!(!keys_match(b"", b"abcdefghijklmnop"));
    }
}
