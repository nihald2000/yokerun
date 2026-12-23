# Yokerun Architecture

Yokerun is a zero-server, CLI-first AI coding and verification agent harness. The entire execution engine, policy gate, context manager, sandbox orchestrator, and local persistence layer run in-process behind the `yokerun` / `yoke` CLI binary.

## 1. Package Topology

```
yokerun/
├── packages/
│   ├── sdk/        # @yokerun/sdk      — Shared types, event schemas, run modes, policy & checkpoint contracts
│   ├── core/       # @yokerun/core     — Agent engine, layered context manager, RiskPolicyGate, tools, providers, checkpoints, evals
│   ├── sandboxd/   # @yokerun/sandboxd — Local in-process sandbox worker & browser/artifact bridges
│   ├── runtime/    # @yokerun/runtime  — Headless YokerunRuntime, config loader, env endpoint resolver
│   └── cli/        # @yokerun/cli      — `yokerun` / `yoke` CLI, ANSI renderer, interactive REPL, stdio ACP server
├── crates/
│   └── yokerun-sandboxd/               — Optional Rust Landlock confinement daemon
├── deploy/sandbox/                     — Dockerfiles for container-isolated sandboxes
└── tests/                              — CLI, runtime, policy, and ACP integration tests
```

## 2. Core Design Principles

- **Zero Web Server**: No HTTP daemon, no browser frontend, and no multi-tenant auth middleware. Every command instantiates `YokerunRuntime` directly in-process for the local operator.
- **Local-First Atomic Persistence**: Sessions, messages, runs, and step checkpoints persist to `.yokerun/state.json` and `.yokerun/events.jsonl` via atomic writes. Optional PostgreSQL/Redis adapters remain pluggable behind `StateStore` and `EventBus` in `@yokerun/core`.
- **Risk-Graded Fail-Closed Policy**: `RiskPolicyGate` evaluates every tool call by risk level and external-content taint status. Risky actions pause the engine (`phase: "awaiting_permission"`) and prompt the operator interactively (`[a]llow once / [A]lways / [d]eny`), or fail closed in `--strict` / non-TTY mode.
- **Prompt-Cache-Stable Context Management**: `LayeredContextManager` keeps tool definitions and static system prompts stable across turns while spilling oversized tool outputs to `.yokerun/outputs/`, compacting older turns, and supporting shadow-git checkpoints (`yoke sessions rewind` / `fork`).
- **Native Editor Integration**: `yoke acp` exposes JSON-RPC 2.0 Agent Client Protocol over stdin/stdout so editors (Zed, Neovim, VS Code) can drive Yokerun directly without a local HTTP port.

## 3. Execution Data Flow

1. **CLI Entry (`packages/cli/src/main.ts`)** parses flags (`--mode`, `--model`, `--sandbox`, `--budget-usd`, `--yes`, `--strict`, `--json`, `--mock`) and creates a `YokerunRuntime` bound to `--cwd` or `process.cwd()`.
2. **Configuration (`packages/runtime/src/config.ts`)** merges `~/.yokerun/config.json` -> `<workspace>/.yokerun/config.json` -> environment variables (`YOKERUN_MODEL`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `OLLAMA_BASE_URL`).
3. **Engine Loop (`@yokerun/core` `runToStopOrWait`)** executes steps directly in-process, lazily booting the configured sandbox (`deferSandbox: true`) only when a tool requires it.
4. **Streaming Output**: Interactive terminals render ANSI deltas, tool status lines, and token/cost footers; scripts and CI pass `--json` to consume line-delimited JSON (`NDJSON`) envelopes from stdout.
