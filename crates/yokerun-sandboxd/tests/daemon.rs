//! Black-box tests: start the real binary and talk to it over HTTP.
//! Landlock is process-wide, so it cannot be exercised inside the test process.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

const KEY: &str = "test-session-key-0123456789";

struct Daemon {
    child: Child,
    port: u16,
    workspace: PathBuf,
    _root: PathBuf,
}

impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self._root);
    }
}

struct Reply {
    status: u16,
    body: String,
}

fn temp_root(label: &str) -> PathBuf {
    let root = std::env::temp_dir().join(format!("yokerun-sandboxd-{label}-{}-{:?}", std::process::id(), Instant::now()));
    let root = root.to_string_lossy().replace(['(', ')', ' ', '{', '}', ':'], "_");
    let root = PathBuf::from(root);
    std::fs::create_dir_all(root.join("workspace")).unwrap();
    root.canonicalize().unwrap()
}

/// Starts the daemon. Returns Err with its stderr when it refuses to start.
fn try_start(label: &str, confined: bool, extra_env: &[(&str, &str)], prepare: impl FnOnce(&Path)) -> Result<Daemon, String> {
    let root = temp_root(label);
    let workspace = root.join("workspace");
    prepare(&workspace);
    let mut command = Command::new(env!("CARGO_BIN_EXE_yokerun-sandboxd"));
    command
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("YOKERUN_SESSION_KEY", KEY)
        .env("YOKERUN_WORKSPACE_ROOT", &workspace)
        .env("YOKERUN_SANDBOXD_TMP", root.join("tmp"))
        .env("PORT", "0")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if !confined {
        command.env("YOKERUN_SANDBOXD_ALLOW_UNCONFINED", "1");
    }
    for (name, value) in extra_env {
        command.env(name, value);
    }
    let mut child = command.spawn().unwrap();
    let mut line = String::new();
    BufReader::new(child.stdout.as_mut().unwrap()).read_line(&mut line).unwrap();
    let Some(port) = line.trim().rsplit(':').next().and_then(|p| p.parse::<u16>().ok()) else {
        let mut stderr = String::new();
        let _ = child.stderr.take().unwrap().read_to_string(&mut stderr);
        let _ = child.wait();
        let _ = std::fs::remove_dir_all(&root);
        return Err(stderr);
    };
    Ok(Daemon { child, port, workspace, _root: root })
}

fn start(label: &str) -> Daemon {
    try_start(label, false, &[], |_| {}).expect("daemon starts")
}

fn dechunk(mut raw: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    loop {
        let Some(end) = raw.windows(2).position(|w| w == b"\r\n") else { return out };
        let size = usize::from_str_radix(std::str::from_utf8(&raw[..end]).unwrap().trim(), 16).unwrap_or(0);
        if size == 0 {
            return out;
        }
        out.extend_from_slice(&raw[end + 2..end + 2 + size]);
        raw = &raw[end + 2 + size + 2..];
    }
}

fn http(port: u16, method: &str, path: &str, key: Option<&str>, body: Option<&str>) -> Reply {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream.set_read_timeout(Some(Duration::from_secs(60))).unwrap();
    let body = body.unwrap_or("");
    let mut request = format!("{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n", body.len());
    if let Some(key) = key {
        request.push_str(&format!("X-Session-Key: {key}\r\n"));
    }
    request.push_str("\r\n");
    request.push_str(body);
    stream.write_all(request.as_bytes()).unwrap();
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).unwrap();
    let split = raw.windows(4).position(|w| w == b"\r\n\r\n").expect("complete response");
    let head = String::from_utf8_lossy(&raw[..split]).to_string();
    let status = head.split_whitespace().nth(1).unwrap().parse().unwrap();
    let payload = &raw[split + 4..];
    let payload = if head.to_ascii_lowercase().contains("transfer-encoding: chunked") { dechunk(payload) } else { payload.to_vec() };
    Reply { status, body: String::from_utf8_lossy(&payload).into_owned() }
}

fn exec(daemon: &Daemon, body: serde_json::Value) -> (u16, serde_json::Value) {
    let reply = http(daemon.port, "POST", "/exec", Some(KEY), Some(&body.to_string()));
    let json = serde_json::from_str(&reply.body).unwrap_or(serde_json::Value::Null);
    (reply.status, json)
}

fn process_is_gone(pid: u32) -> bool {
    match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
        Err(_) => true,
        Ok(stat) => stat.rsplit(") ").next().map(|rest| rest.starts_with('Z')).unwrap_or(true),
    }
}

#[test]
fn health_is_open_and_exec_needs_the_key() {
    let daemon = start("auth");
    assert_eq!(http(daemon.port, "GET", "/health", None, None).status, 200);
    let command = r#"{"command":"echo hi"}"#;
    assert_eq!(http(daemon.port, "POST", "/exec", None, Some(command)).status, 401);
    assert_eq!(http(daemon.port, "POST", "/exec", Some("wrong"), Some(command)).status, 401);
    assert_eq!(http(daemon.port, "POST", "/exec", Some(&KEY[..KEY.len() - 1]), Some(command)).status, 401);
    assert_eq!(http(daemon.port, "POST", "/exec/stream", None, Some(command)).status, 401);
    assert_eq!(http(daemon.port, "POST", "/exec", Some(KEY), Some(command)).status, 200);
}

#[test]
fn refuses_short_keys_and_missing_workspace() {
    let short = try_start("short", false, &[("YOKERUN_SESSION_KEY", "short")], |_| {});
    assert!(short.err().unwrap().contains("at least 16"));
    let missing = try_start("missing", false, &[("YOKERUN_WORKSPACE_ROOT", "/definitely/not/here")], |_| {});
    assert!(missing.err().unwrap().contains("YOKERUN_WORKSPACE_ROOT"));
}

#[test]
fn runs_commands_and_reports_exit_codes() {
    let daemon = start("run");
    let (status, out) = exec(&daemon, serde_json::json!({ "command": "echo out; echo err >&2; exit 3" }));
    assert_eq!(status, 200);
    assert_eq!(out["exitCode"], 3);
    assert_eq!(out["stdout"], "out\n");
    assert_eq!(out["stderr"], "err\n");
    assert_eq!(out["timedOut"], false);
    let (_, killed) = exec(&daemon, serde_json::json!({ "command": "kill -9 $$" }));
    assert_eq!(killed["exitCode"], 137);
}

#[test]
fn commands_get_a_clean_environment() {
    let daemon = try_start("env", false, &[("OPENAI_API_KEY", "leak-1"), ("MY_PRIVATE_TOKEN", "leak-2")], |_| {}).unwrap();
    let (_, out) = exec(&daemon, serde_json::json!({ "command": "env" }));
    let env = out["stdout"].as_str().unwrap();
    for secret in [KEY, "leak-1", "leak-2", "YOKERUN_SESSION_KEY", "MY_PRIVATE_TOKEN"] {
        assert!(!env.contains(secret), "{secret} leaked into the command environment:\n{env}");
    }
    assert!(env.contains("PATH="));
    assert!(env.contains("TMPDIR="));
}

#[test]
fn cwd_cannot_leave_the_workspace() {
    let daemon = try_start("cwd", false, &[], |workspace| {
        std::fs::create_dir(workspace.join("sub")).unwrap();
        std::os::unix::fs::symlink("/", workspace.join("rootlink")).unwrap();
    })
    .unwrap();
    let (ok, out) = exec(&daemon, serde_json::json!({ "command": "pwd", "cwd": "sub" }));
    assert_eq!(ok, 200);
    assert!(out["stdout"].as_str().unwrap().trim_end().ends_with("/workspace/sub"));
    for cwd in ["/", "..", "../..", "rootlink", "missing"] {
        let (status, _) = exec(&daemon, serde_json::json!({ "command": "pwd", "cwd": cwd }));
        assert_eq!(status, 400, "cwd {cwd:?} should be rejected");
    }
    assert!(daemon.workspace.exists());
}

#[test]
fn timeout_kills_the_whole_process_group() {
    let daemon = start("timeout");
    let started = Instant::now();
    let pid_file = daemon.workspace.join("child.pid");
    let command = format!("sh -c 'sleep 60 & echo $! > {}; wait'", pid_file.display());
    let (_, out) = exec(&daemon, serde_json::json!({ "command": command, "timeoutSec": 1 }));
    assert_eq!(out["timedOut"], true);
    assert_eq!(out["exitCode"], 124);
    assert!(started.elapsed() < Duration::from_secs(10), "took {:?}", started.elapsed());
    let pid: u32 = std::fs::read_to_string(&pid_file).unwrap().trim().parse().unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while !process_is_gone(pid) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(process_is_gone(pid), "grandchild {pid} survived the timeout");
}

#[test]
fn background_jobs_do_not_outlive_the_command_or_hang_the_reply() {
    let daemon = start("background");
    let started = Instant::now();
    let (_, out) = exec(&daemon, serde_json::json!({ "command": "sleep 60 & echo started" }));
    assert_eq!(out["stdout"], "started\n");
    assert!(started.elapsed() < Duration::from_secs(8), "reply waited for the background job");
}

#[test]
fn output_is_capped_but_the_command_still_finishes() {
    let daemon = start("cap");
    let (_, out) = exec(&daemon, serde_json::json!({ "command": "yes abcdefghij | head -c 5000000; echo done >&2", "maxOutputBytes": 1000 }));
    assert_eq!(out["truncated"], true);
    assert_eq!(out["exitCode"], 0);
    let kept = out["stdout"].as_str().unwrap().len() + out["stderr"].as_str().unwrap().len();
    assert!(kept <= 1000, "kept {kept} bytes");
}

#[test]
fn streaming_sends_output_before_the_command_ends() {
    let daemon = start("stream");
    let mut stream = TcpStream::connect(("127.0.0.1", daemon.port)).unwrap();
    stream.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
    let body = r#"{"command":"echo first; sleep 2; echo second"}"#;
    write!(stream, "POST /exec/stream HTTP/1.1\r\nHost: x\r\nConnection: close\r\nX-Session-Key: {KEY}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}", body.len()).unwrap();
    let started = Instant::now();
    let mut seen = String::new();
    let mut first_at = None;
    let mut chunk = [0u8; 4096];
    loop {
        let n = stream.read(&mut chunk).unwrap();
        if n == 0 {
            break;
        }
        seen.push_str(&String::from_utf8_lossy(&chunk[..n]));
        if first_at.is_none() && seen.contains("first") {
            first_at = Some(started.elapsed());
        }
    }
    let first_at = first_at.expect("first line arrived");
    assert!(first_at < Duration::from_millis(1500), "first output took {first_at:?}; it was not streamed");
    assert!(seen.contains(r#""type":"exit""#) && seen.contains("second"));
    assert!(seen.to_ascii_lowercase().contains("application/x-ndjson"));
}

#[test]
fn too_many_running_commands_are_rejected() {
    let daemon = try_start("limit", false, &[("YOKERUN_SANDBOXD_MAX_CONCURRENT", "1")], |_| {}).unwrap();
    let port = daemon.port;
    let busy = std::thread::spawn(move || http(port, "POST", "/exec", Some(KEY), Some(r#"{"command":"sleep 2"}"#)));
    std::thread::sleep(Duration::from_millis(500));
    assert_eq!(http(port, "POST", "/exec", Some(KEY), Some(r#"{"command":"echo x"}"#)).status, 429);
    assert_eq!(busy.join().unwrap().status, 200);
    assert_eq!(http(port, "POST", "/exec", Some(KEY), Some(r#"{"command":"echo x"}"#)).status, 200);
}

/// Starts a confined daemon, or returns None when this kernel cannot enforce Landlock.
fn confined(label: &str, extra_env: &[(&str, &str)]) -> Option<Daemon> {
    match try_start(label, true, extra_env, |_| {}) {
        Ok(daemon) => Some(daemon),
        Err(stderr) => {
            assert!(stderr.contains("Landlock"), "unexpected startup failure: {stderr}");
            eprintln!("skipping: {stderr}");
            None
        }
    }
}

#[test]
fn confinement_limits_where_commands_can_write_and_read() {
    let Some(daemon) = confined("landlock", &[]) else { return };
    assert_eq!(serde_json::from_str::<serde_json::Value>(&http(daemon.port, "GET", "/health", None, None).body).unwrap()["osEnforced"], true);

    let outside = std::env::temp_dir().join(format!("oh-escape-{}", std::process::id()));
    let command = format!(
        "echo inside > note.txt && echo wrote-inside; \
         echo x > {outside} 2>/dev/null || echo blocked-outside-write; \
         echo x > /etc/oh-escape 2>/dev/null || echo blocked-etc-write; \
         echo x > \"$TMPDIR/scratch\" && echo wrote-tmpdir; \
         echo x > /dev/null && echo wrote-devnull; \
         cat /etc/hostname >/dev/null 2>&1 && echo read-etc; \
         ls /root >/dev/null 2>&1 || echo blocked-root-read; \
         ls /home >/dev/null 2>&1 || echo blocked-home-read",
        outside = outside.display()
    );
    let (_, out) = exec(&daemon, serde_json::json!({ "command": command }));
    let stdout = out["stdout"].as_str().unwrap();
    for expected in ["wrote-inside", "blocked-outside-write", "blocked-etc-write", "wrote-tmpdir", "wrote-devnull", "blocked-root-read", "blocked-home-read"] {
        assert!(stdout.contains(expected), "missing {expected:?} in:\n{stdout}\nstderr: {}", out["stderr"]);
    }
    assert!(!outside.exists(), "a confined command wrote outside the workspace");
    assert_eq!(std::fs::read_to_string(daemon.workspace.join("note.txt")).unwrap(), "inside\n");
}

#[test]
fn confinement_is_inherited_by_every_worker_thread() {
    // Several requests are served by different runtime threads; every one of them must be confined.
    let Some(daemon) = confined("threads", &[("YOKERUN_SANDBOXD_MAX_CONCURRENT", "64")]) else { return };
    let outside = std::env::temp_dir().join(format!("oh-escape-threads-{}", std::process::id()));
    let command = format!("echo x > {} 2>/dev/null && echo ESCAPED || echo blocked", outside.display());
    let handles: Vec<_> = (0..24)
        .map(|_| {
            let (port, command) = (daemon.port, command.clone());
            std::thread::spawn(move || http(port, "POST", "/exec", Some(KEY), Some(&serde_json::json!({ "command": command }).to_string())).body)
        })
        .collect();
    for handle in handles {
        let body = handle.join().unwrap();
        assert!(body.contains("blocked") && !body.contains("ESCAPED"), "{body}");
    }
    assert!(!outside.exists());
}

#[test]
fn commands_run_as_another_user_cannot_read_the_daemon_environment() {
    if unsafe { libc_geteuid() } != 0 {
        eprintln!("skipping: needs root to switch users");
        return;
    }
    let Some(daemon) = confined("runas", &[("YOKERUN_SANDBOXD_RUN_AS", "1000:1000")]) else { return };
    std::os::unix::fs::chown(&daemon.workspace, Some(1000), Some(1000)).unwrap();
    let (_, out) = exec(&daemon, serde_json::json!({ "command": "id -u; cat /proc/$PPID/environ 2>&1 | head -c 200; echo; echo can-write > f && echo wrote" }));
    let stdout = out["stdout"].as_str().unwrap();
    assert!(stdout.starts_with("1000\n"), "{stdout}");
    assert!(!stdout.contains(KEY), "the session key is readable through /proc");
    assert!(stdout.contains("wrote"), "{stdout} / {}", out["stderr"]);
}

extern "C" {
    #[link_name = "geteuid"]
    fn libc_geteuid() -> u32;
}
