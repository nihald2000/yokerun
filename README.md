# Yokerun (`yoke`)

**Zero-server, CLI-first AI coding and verification agent harness.**

Yokerun runs directly in-process against your local workspace with atomic `.yokerun/` state persistence, risk-graded permission prompts, shadow-git file checkpoints, multi-provider model routing, optional sandbox isolation (`local`, `srt-local`, `docker`, `modal`, or Linux Landlock via `crates/yokerun-sandboxd`), and native stdio ACP editor integration.

## Quickstart

```bash
npm install

# Optional: link `yoke` and `yokerun` globally on your PATH
npm link

# Initialize .yokerun/config.json in your project
npm run yoke -- config init

# Verify local toolchain and provider API keys
npm run yoke -- doctor

# Run an offline smoke test (no API key required)
npm run yoke -- run "Inspect repository structure" --mock --mode chat

# Run a real coding task
export ANTHROPIC_API_KEY=sk-ant-...
npm run yoke -- run "Fix the failing unit tests in src/" --model anthropic/claude-sonnet-4-5 --mode task
```

## CLI Commands

| Command | Description |
| --- | --- |
| `yoke run "<objective>"` | Execute an agent task directly in the workspace |
| `yoke chat` | Start an interactive multi-turn terminal REPL (`/model`, `/checkpoints`, `/rewind`, `/fork`, `/skills`) |
| `yoke runs [ls\|show\|cancel <id>]` | Inspect or cancel persisted local runs |
| `yoke sessions [ls\|show\|delete\|checkpoints\|rewind\|fork <id>]` | Manage local sessions and shadow-git checkpoints |
| `yoke sandbox [ls\|exec\|destroy]` | Inspect or manage active sandboxes |
| `yoke model probe <provider/model>` | Probe wire format, context window, and tool-calling profile |
| `yoke skills [ls]` | List loaded workspace (`.yokerun/skills/`) and global skills |
| `yoke eval [smoke-20\|long-horizon\|model-compat]` | Run built-in regression evaluation suites |
| `yoke config [init\|show]` | Create or inspect `.yokerun/config.json` |
| `yoke doctor` | Check Node, Git, Docker, Cargo, `yokerun-sandboxd`, and API keys |
| `yoke acp` | Start stdio JSON-RPC 2.0 Agent Client Protocol mode for editors |

## Key Flags

- `--mode chat|task|long_task|ask` — Execution mode (default: `task`)
- `--model <provider/model>` — Model ID (e.g. `anthropic/claude-sonnet-4-5`, `openai/gpt-4.1`, `google/gemini-2.5-pro`, `ollama/qwen2.5-coder:32b`, `mock/demo`)
- `--sandbox local|srt-local|docker|modal` — Isolation backend (default: `local`)
- `--budget-usd <num>` — Hard spend cap per run
- `--yes` / `--strict` — Auto-approve prompts (CI) vs. fail-closed deny on confirmation
- `--json` — Stream NDJSON event envelopes to stdout

## Verification & Testing

```bash
npm run typecheck
npm run test:cli
npm run sandboxd:test   # Optional: Rust Landlock confinement binary tests
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full system architecture.
