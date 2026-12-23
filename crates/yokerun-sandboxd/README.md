# yokerun-sandboxd (experimental)

A small Rust daemon that runs one shell command at a time under Linux Landlock. **It is not wired into
Yokerun and is not a replacement for `packages/sandboxd`.** That daemon also provides file APIs,
persistent shell sessions, background processes and services, git checkpoints, and a network policy through
`srt`. This crate has none of those. Treat it as a starting point for a smaller executor.

## Interface

Authenticated routes need the header `X-Session-Key: $YOKERUN_SESSION_KEY`, as `packages/sandboxd` does.

| Route | Purpose |
| --- | --- |
| `GET /health` | `{ok, osEnforced, confinement}`; no key needed |
| `POST /exec` | `{command, cwd?, timeoutSec?, maxOutputBytes?}` returns `{exitCode, stdout, stderr, timedOut, truncated, cwd}` |
| `POST /exec/stream` | Same request; replies with newline-delimited JSON events `stdout`, `stderr`, then one `exit` |

Differences from `packages/sandboxd`: the exec response shape is not the same (`stdout`/`stderr` rather than one
`output` string), and shell state does not persist between commands.

## Behaviour

- **Fails closed.** If Landlock cannot be fully enforced (kernel older than 6.2, LSM disabled, or a sandbox such
  as gVisor that does not implement it) the daemon exits. `YOKERUN_SANDBOXD_ALLOW_UNCONFINED=1` overrides this for
  development and `/health` then reports `osEnforced: false`. Whether Modal sandboxes support Landlock has not
  been tested.
- **Confinement is applied before the async runtime starts**, so worker threads and every command inherit it.
- Commands can read `/usr /bin /sbin /lib* /etc /proc` and a few device files, and can read and write the workspace
  and a private tmp directory. Everything else is denied. `no_new_privs` is set.
- **Not covered:** the network, and anything inside the workspace. Landlock rules only add access, so
  `.git/hooks` and similar paths stay writable.
- Commands start with an empty environment (`PATH`, `HOME`, `TMPDIR`, `LANG`, `TERM` only), no stdin, and their own
  process group. A timeout, a finished command, or a closed connection kills the whole group, so nothing a command
  starts outlives it.
- Output is capped (1 MiB by default, 16 MiB at most). The command keeps running past the cap and the response
  sets `truncated`.
- `cwd` must resolve inside the workspace (symlinks are followed before the check).
- At most `YOKERUN_SANDBOXD_MAX_CONCURRENT` commands run at once; more get `429`.
- Run it as root with `YOKERUN_SANDBOXD_RUN_AS=1000:1000`. Otherwise commands share the daemon's user and, as root,
  can read the session key from `/proc/<daemon>/environ`. The daemon also clears `PR_SET_DUMPABLE`, which stops
  that for non-root users.

Configuration is listed at the top of `src/main.rs`.

## Tests

```sh
cargo test
```

The suite starts the real binary and checks authentication, environment scrubbing, `cwd` escapes, timeouts killing
grandchildren, output caps, streaming, the concurrency limit, and Landlock itself: writes outside the workspace
fail, every worker thread is confined, and a command running as another user cannot read the daemon's
environment. The Landlock tests skip themselves on kernels that cannot enforce it.
