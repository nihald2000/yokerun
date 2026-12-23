//! Runs one shell command with a clean environment, bounded output and a hard timeout.

use std::io;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;
use tokio::sync::mpsc;

pub struct Job {
    pub command: String,
    pub cwd: PathBuf,
    pub home: PathBuf,
    pub tmp: PathBuf,
    pub timeout: Duration,
    /// Total bytes kept across stdout and stderr; the rest is read and discarded.
    pub max_output: usize,
    pub run_as: Option<(u32, u32)>,
}

pub enum Event {
    Stdout(String),
    Stderr(String),
    Exit { exit_code: i32, timed_out: bool, truncated: bool },
}

/// Turns a byte stream into valid UTF-8 without splitting a character across chunks.
#[derive(Default)]
struct Utf8Carry(Vec<u8>);

impl Utf8Carry {
    fn push(&mut self, bytes: &[u8]) -> String {
        self.0.extend_from_slice(bytes);
        let mut out = String::new();
        loop {
            match std::str::from_utf8(&self.0) {
                Ok(text) => {
                    out.push_str(text);
                    self.0.clear();
                    return out;
                }
                Err(err) => {
                    let valid = err.valid_up_to();
                    out.push_str(&String::from_utf8_lossy(&self.0[..valid]));
                    match err.error_len() {
                        Some(bad) => {
                            out.push('\u{FFFD}');
                            self.0.drain(..valid + bad);
                        }
                        None => {
                            self.0.drain(..valid);
                            return out;
                        }
                    }
                }
            }
        }
    }

    fn finish(&mut self) -> String {
        let rest = String::from_utf8_lossy(&self.0).into_owned();
        self.0.clear();
        rest
    }
}

/// Resolves `requested` and requires the result to stay inside `workspace` (already canonical).
pub fn resolve_cwd(workspace: &Path, requested: Option<&str>) -> Result<PathBuf, String> {
    let Some(requested) = requested.filter(|value| !value.is_empty()) else {
        return Ok(workspace.to_path_buf());
    };
    let joined = workspace.join(requested);
    let real = joined
        .canonicalize()
        .map_err(|_| "cwd does not exist".to_string())?;
    if !real.is_dir() {
        return Err("cwd is not a directory".into());
    }
    if !real.starts_with(workspace) {
        return Err("cwd must be inside the workspace".into());
    }
    Ok(real)
}

fn kill_group(pid: u32) {
    // The child leads its own process group, so this reaches everything it started.
    unsafe {
        libc::kill(-(pid as i32), libc::SIGKILL);
    }
}

async fn pump<R: AsyncRead + Unpin>(
    mut reader: R,
    stderr: bool,
    tx: mpsc::Sender<Event>,
    used: Arc<AtomicUsize>,
    max: usize,
    truncated: Arc<AtomicBool>,
) {
    let mut carry = Utf8Carry::default();
    let mut buf = [0u8; 8192];
    let wrap = |text: String| if stderr { Event::Stderr(text) } else { Event::Stdout(text) };
    loop {
        let n = match reader.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        // Reserve room first so that stdout and stderr share one budget.
        let before = used.fetch_add(n, Ordering::SeqCst);
        let keep = max.saturating_sub(before).min(n);
        if keep < n {
            truncated.store(true, Ordering::SeqCst);
        }
        // Keep reading after the cap so the command is never blocked on a full pipe.
        if keep == 0 {
            continue;
        }
        let text = carry.push(&buf[..keep]);
        if !text.is_empty() && tx.send(wrap(text)).await.is_err() {
            return;
        }
    }
    let rest = carry.finish();
    if !rest.is_empty() {
        let _ = tx.send(wrap(rest)).await;
    }
}

/// Runs the job and reports progress on `tx`. The last event sent is always `Event::Exit`,
/// unless the receiver went away, in which case the command is killed.
pub async fn run(job: Job, tx: mpsc::Sender<Event>) -> io::Result<()> {
    let mut command = Command::new("/bin/sh");
    command
        .arg("-c")
        .arg(&job.command)
        .current_dir(&job.cwd)
        .env_clear()
        .env("PATH", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin")
        .env("HOME", &job.home)
        .env("TMPDIR", &job.tmp)
        .env("LANG", "C.UTF-8")
        .env("TERM", "dumb")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0)
        .kill_on_drop(true);
    if let Some((uid, gid)) = job.run_as {
        command.uid(uid).gid(gid);
    }
    let mut child = command.spawn()?;
    let pid = child.id().unwrap_or(0);

    let used = Arc::new(AtomicUsize::new(0));
    let truncated = Arc::new(AtomicBool::new(false));
    let out = child.stdout.take().expect("stdout is piped");
    let err = child.stderr.take().expect("stderr is piped");
    let readers = [
        tokio::spawn(pump(out, false, tx.clone(), used.clone(), job.max_output, truncated.clone())),
        tokio::spawn(pump(err, true, tx.clone(), used.clone(), job.max_output, truncated.clone())),
    ];

    let mut timed_out = false;
    let status = tokio::select! {
        status = child.wait() => status?,
        _ = tokio::time::sleep(job.timeout) => {
            timed_out = true;
            kill_group(pid);
            child.wait().await?
        }
        _ = tx.closed() => {
            kill_group(pid);
            child.wait().await?;
            return Ok(());
        }
    };
    // Nothing started by the command outlives it; this also closes pipes a background job holds open.
    kill_group(pid);
    for reader in readers {
        let _ = tokio::time::timeout(Duration::from_secs(2), reader).await;
    }

    let exit_code = if timed_out {
        124
    } else {
        use std::os::unix::process::ExitStatusExt;
        status.code().unwrap_or_else(|| 128 + status.signal().unwrap_or(0))
    };
    let _ = tx
        .send(Event::Exit { exit_code, timed_out, truncated: truncated.load(Ordering::SeqCst) })
        .await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf8_carry_keeps_split_characters_together() {
        let bytes = "héllo ✓".as_bytes();
        let mut carry = Utf8Carry::default();
        let mut out = String::new();
        for byte in bytes {
            out.push_str(&carry.push(&[*byte]));
        }
        out.push_str(&carry.finish());
        assert_eq!(out, "héllo ✓");
    }

    #[test]
    fn utf8_carry_replaces_invalid_bytes() {
        let mut carry = Utf8Carry::default();
        assert_eq!(carry.push(b"a\xffb"), "a\u{FFFD}b");
    }

    #[test]
    fn cwd_must_stay_inside_workspace() {
        let root = std::env::temp_dir().join(format!("oh-cwd-{}", std::process::id()));
        std::fs::create_dir_all(root.join("sub")).unwrap();
        let root = root.canonicalize().unwrap();
        assert_eq!(resolve_cwd(&root, None).unwrap(), root);
        assert_eq!(resolve_cwd(&root, Some("sub")).unwrap(), root.join("sub"));
        assert!(resolve_cwd(&root, Some("..")).is_err());
        assert!(resolve_cwd(&root, Some("/")).is_err());
        assert!(resolve_cwd(&root, Some("missing")).is_err());
        std::os::unix::fs::symlink("/", root.join("link")).unwrap();
        assert!(resolve_cwd(&root, Some("link")).is_err());
        std::fs::remove_dir_all(&root).unwrap();
    }
}
