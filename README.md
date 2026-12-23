# Yokerun (`yoke`)

**Zero-server, CLI-first AI coding and verification agent harness.**

Yokerun runs directly in-process against your local workspace with atomic `.yokerun/` state persistence, **Sign in with ChatGPT** (zero-API-key OAuth 2.0 PKCE using eligible ChatGPT Plus/Pro plans), autonomous verify-fix loops with test-tamper guards, git worktree isolation, lifecycle hooks, interactive diff/revert, risk-graded permission prompts, shadow-git checkpoints, parallel read-only subagent delegation, manual context compaction, multi-backend sandbox isolation (`local`, `landlock`, `srt-local`, `docker`, `modal`), MCP server auto-connect, deterministic live evals, and native ACP v1 stdio editor integration.

## Quickstart

```bash
npm install

# Optional: link `yoke` and `yokerun` globally on your PATH
npm link

# Sign in with your ChatGPT Plus/Pro plan (no API key required)
npm run yoke -- auth login

# Initialize .yokerun/config.json in your project
npm run yoke -- config init

# Verify local toolchain, Landlock binary, ChatGPT sign-in, and API keys
npm run yoke -- doctor

# Run an offline smoke test (no API key required)
npm run yoke -- run "Inspect repository structure" --mock --mode chat

# Run a real coding task using your ChatGPT plan or an API key
npm run yoke -- run "Fix the failing unit tests in src/" --model chatgpt/gpt-5 --mode task
```

## CLI Commands

| Command | Description |
| --- | --- |
| `yoke auth [login\|profiles\|use\|logout\|usage\|models]` | Sign in with ChatGPT (OAuth 2.0 PKCE + dynamic registration), switch profiles, or open Usage settings |
| `yoke run "<objective>"` / `yoke -p "<objective>"` | Execute an agent task (`-c` continues latest session, `--worktree` isolates changes in a git worktree) |
| `yoke chat` | Interactive terminal REPL (`/model`, `/compact`, `/verify`, `/diff`, `/auth`, `/checkpoints`, `/rewind`, `/fork`, `/skills`) |
| `yoke diff [--file <path>] [--revert <path>]` | Inspect workspace git diffs or selectively revert individual files |
| `yoke worktree [ls\|diff\|apply\|rm <id>]` | List, inspect, apply, or clean up isolated git worktree runs |
| `yoke verify [--cmd "..."]` | Run workspace verification plan (`.yokerun/verify.json` or auto-detected) + git diff tamper guard |
| `yoke runs [ls\|show\|cancel <id>]` | Inspect or cancel persisted local runs |
| `yoke sessions [ls\|show\|compact\|delete\|checkpoints\|rewind\|fork <id>]` | Manage local sessions, context compaction, and shadow-git checkpoints |
| `yoke sandbox [ls\|exec\|destroy]` | Inspect or manage active sandboxes |
| `yoke model probe <provider/model>` | Probe wire format, context window, and tool-calling profile |
| `yoke skills [ls]` | List loaded workspace (`.yokerun/skills/`) and global skills |
| `yoke eval [--live] [--file <suite.jsonl>] [--k N] [suite]` | Run deterministic live evals in isolated temp git workspaces or built-in suites |
| `yoke config [init\|show]` | Create or inspect `.yokerun/config.json` (including `mcpServers` and `hooks`) |
| `yoke doctor` | Check Node, Git, Docker, Cargo, compiled `yokerun-sandboxd`, ChatGPT plan sign-in, and API keys |
| `yoke acp` | Start ACP v1 stdio JSON-RPC 2.0 server (`initialize`, `session/new` with `mcpServers`, `session/load`, `session/prompt`, `session/close`) |

## Key Flags

- `--mode chat|task|long_task|ask` — Execution mode (default: `task`)
- `--model <provider/model>` — Model ID (e.g. `chatgpt/gpt-5`, `anthropic/claude-sonnet-4-5`, `openai/gpt-4.1`, `google/gemini-2.5-pro`, `ollama/qwen2.5-coder:32b`, `mock/demo`)
- `--sandbox local|landlock|srt-local|docker|modal` — Isolation backend (default: `local`; `landlock` spawns `crates/yokerun-sandboxd` on Linux)
- `--worktree` — Isolate edits inside a dedicated `git worktree` branch
- `--budget-usd <num>` — Hard spend cap per run
- `--yes` / `--strict` — Auto-approve prompts (CI) vs. fail-closed deny on confirmation
- `--json` — Stream NDJSON event envelopes and `run.summary` to stdout

## Verification & Testing

```bash
npm run typecheck
npm run test:cli
npm run sandboxd:build  # Optional: build Rust Linux Landlock sandbox daemon
npm run sandboxd:test   # Optional: run Rust Landlock confinement tests
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full system architecture.
