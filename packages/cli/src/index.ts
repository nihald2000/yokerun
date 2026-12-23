import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { RunMode } from "@yokerun/sdk";
import {
  CHATGPT_AUTH_DEFAULTS,
  detectConfiguredProviders,
  initWorkspaceConfig,
  locateLandlockBinary,
  openSystemBrowser,
  runRustContextPlan,
  YokerunRuntime,
  type CodeModeSetting,
  type YokerunSandboxBackend,
} from "@yokerun/runtime";
import { runAcpStdioServer } from "./acp.ts";
import {
  createEventRenderer,
  createProcessIO,
  promptPermissionInteractive,
  promptQuestionInteractive,
  type TerminalIO,
} from "./render.ts";
import { runInteractiveRepl } from "./repl.ts";

export interface CliResult {
  exitCode: number;
  stdout: string;
  data?: unknown;
}

export interface CliExecutionContext {
  io?: TerminalIO;
  runtime?: YokerunRuntime;
  cwd?: string;
}

const VERSION = "1.4.0";

function getFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function getAllFlagValues(args: string[], flag: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === flag && args[i + 1]) {
      values.push(args[i + 1]!);
    }
  }
  return values;
}

function hasBinary(cmd: string): boolean {
  try {
    execSync(`which ${cmd}`, { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

export function buildHelpText(): string {
  return [
    `Yokerun CLI v${VERSION} (commands: yokerun, yoke)`,
    "Zero-server, CLI-first AI coding and verification harness.",
    "",
    "Usage:",
    '  yoke run "<objective>" [options]       Run an agent task directly in this workspace',
    '  yoke -p "<objective>" [options]        Shorthand for `yoke run`',
    "  yoke chat [options]                    Start interactive multi-turn terminal REPL",
    "  yoke auth [login|profiles|use|logout|usage|models] Sign in with ChatGPT (zero API key)",
    "  yoke diff [--file <path>] [--revert <path>] Inspect or selectively revert workspace changes",
    "  yoke worktree [ls|diff|apply|rm <id>]  Manage isolated git worktree runs",
    "  yoke codemode schema [--namespace <ns>] [--query <q>] Inspect generated Code Mode TS API",
    "  yoke context plan [--window <tokens>] [--measured <tokens>] Inspect Rust/TS dynamic context budget",
    "  yoke verify [--cmd <cmd>] [--json]     Run workspace verification & test-tamper check",
    "  yoke runs [ls|show|cancel <run-id>]    Inspect or cancel saved local runs",
    "  yoke sessions [ls|show|compact|delete|checkpoints|rewind|fork <id>]",
    "  yoke sandbox [ls|exec|destroy]         Inspect or manage active sandboxes",
    "  yoke model probe <provider/model>      Probe model wire format & capabilities",
    "  yoke skills [ls]                       List loaded workspace & global skills",
    "  yoke eval [smoke-20|long-horizon|model-compat|--live] [--file <jsonl>] [--k <n>]",
    "  yoke config [init|show]                Initialize or view .yokerun/config.json",
    "  yoke doctor                            Check local toolchain, Landlock binary & API keys",
    "  yoke acp                               Start stdio JSON-RPC 2.0 ACP v1 mode for editors",
    "",
    "Common flags for `yoke run` / `yoke chat`:",
    "  --mode chat|task|long_task|ask         Execution mode (default: task)",
    "  --model <provider/model>               Model ID (e.g. anthropic/claude-sonnet-4-5, mock/demo)",
    "  --sandbox local|landlock|srt-local|docker|modal",
    "  --budget-usd <num>                     Max spend per run in USD",
    "  --max-iterations <num>                 Max agent loop iterations",
    "  --session <session-id> | -c/--continue Continue a specific or latest local session",
    "  --worktree                             Run task in an isolated git worktree branch",
    "  --cwd <dir>                            Target workspace directory",
    "  --yes                                  Auto-approve interactive permission prompts",
    "  --strict                               Fail closed (deny) on any confirmation prompt",
    "  --mock                                 Use deterministic offline mock model",
    "  --json                                 Stream NDJSON events / JSON output",
  ].join("\n");
}

export async function runYokerunCli(
  argv: string[],
  ctx: CliExecutionContext = {}
): Promise<CliResult> {
  const effectiveArgv =
    argv[0] === "-p" || argv[0] === "--prompt"
      ? ["run", ...argv.slice(1)]
      : argv;
  const isJson = effectiveArgv.includes("--json");
  const isMock = effectiveArgv.includes("--mock");
  const autoApprove = effectiveArgv.includes("--yes") || effectiveArgv.includes("-y");
  const strict = effectiveArgv.includes("--strict");
  const showReasoning = effectiveArgv.includes("--reasoning");
  const cwdFlag = getFlagValue(effectiveArgv, "--cwd");
  const workspaceRoot = path.resolve(cwdFlag ?? ctx.cwd ?? process.cwd());

  const cmd = effectiveArgv[0] ?? "help";

  if (cmd === "--version" || cmd === "-v" || cmd === "version") {
    const out = isJson ? JSON.stringify({ name: "yokerun", version: VERSION }) : `yokerun ${VERSION}`;
    return { exitCode: 0, stdout: out, data: { version: VERSION } };
  }

  if (cmd === "help" || cmd === "--help" || cmd === "-h") {
    return { exitCode: 0, stdout: buildHelpText() };
  }

  // `yoke config init|show`
  if (cmd === "config") {
    const sub = effectiveArgv[1] ?? "show";
    if (sub === "init") {
      const res = initWorkspaceConfig(workspaceRoot, effectiveArgv.includes("--force"));
      const out = isJson
        ? JSON.stringify(res, null, 2)
        : res.created
          ? `Initialized Yokerun config at ${res.path}`
          : `Config already exists at ${res.path} (pass --force to overwrite)`;
      return { exitCode: 0, stdout: out, data: res };
    }
    const ownedRuntime = !ctx.runtime;
    const runtime = ctx.runtime ?? new YokerunRuntime({ workspaceRoot, mock: isMock });
    try {
      return {
        exitCode: 0,
        stdout: JSON.stringify(runtime.config, null, 2),
        data: runtime.config,
      };
    } finally {
      if (ownedRuntime) await runtime.dispose();
    }
  }

  // `yoke doctor`
  if (cmd === "doctor") {
    const landlockBin = locateLandlockBinary();
    const report = {
      version: VERSION,
      node: process.version,
      workspaceRoot,
      dataDir: path.join(workspaceRoot, ".yokerun"),
      configPresent: fs.existsSync(path.join(workspaceRoot, ".yokerun", "config.json")),
      binaries: {
        git: hasBinary("git"),
        docker: hasBinary("docker"),
        cargo: hasBinary("cargo"),
        yokerunSandboxd: Boolean(landlockBin) || hasBinary("yokerun-sandboxd"),
        landlockPath: landlockBin,
      },
      providers: detectConfiguredProviders(),
    };
    const out = isJson
      ? JSON.stringify(report, null, 2)
      : [
          `Yokerun Doctor (v${VERSION})`,
          `  Node:      ${report.node}`,
          `  Workspace: ${report.workspaceRoot}`,
          `  Config:    ${report.configPresent ? "found (.yokerun/config.json)" : "not initialized (run `yoke config init`)"}`,
          `  Binaries:  git=${report.binaries.git} docker=${report.binaries.docker} cargo=${report.binaries.cargo} yokerun-sandboxd=${report.binaries.yokerunSandboxd}`,
          ...(landlockBin ? [`  Landlock:  ${landlockBin}`] : []),
          "  Providers:",
          ...report.providers.map((p) => `    ${p.provider.padEnd(11)} ${p.configured ? "configured" : "missing"} (${p.detail ?? p.envVar})`),
        ].join("\n");
    return { exitCode: 0, stdout: out, data: report };
  }

  const ownedRuntime = !ctx.runtime;
  const runtime = ctx.runtime ?? new YokerunRuntime({ workspaceRoot, mock: isMock });
  const io = ctx.io ?? createProcessIO();

  try {
    // `yoke auth [login|profiles|use|logout|usage|models]`
    if (cmd === "auth") {
      const sub = effectiveArgv[1] ?? "profiles";
      if (sub === "login") {
        const profile = await runtime.chatgptAuth.signIn({
          newProfile: effectiveArgv.includes("--new-profile"),
          profileId: getFlagValue(effectiveArgv, "--profile"),
          noBrowser: effectiveArgv.includes("--no-browser"),
          onAuthorizeUrl: (url) => {
            if (!isJson) {
              io.stderr(`Opening ChatGPT sign-in in your browser...\nIf it does not open automatically, visit:\n  ${url}\n`);
            }
          },
        });
        const summary = {
          id: profile.id,
          email: profile.email,
          name: profile.name,
          clientId: profile.clientId,
          sharing: profile.sharing,
          usageUrl: CHATGPT_AUTH_DEFAULTS.usageUrl,
        };
        const out = isJson
          ? JSON.stringify(summary, null, 2)
          : `Signed in with ChatGPT (${profile.email ?? profile.id}) | ${profile.sharing ? "Using ChatGPT plan" : "Identity only (plan usage not enabled)"}\nManage usage: ${CHATGPT_AUTH_DEFAULTS.usageUrl}`;
        return { exitCode: 0, stdout: out, data: summary };
      }
      if (sub === "profiles" || sub === "ls" || sub === "status") {
        const profiles = runtime.chatgptAuth.listProfiles();
        const out = isJson
          ? JSON.stringify({ profiles, usageUrl: CHATGPT_AUTH_DEFAULTS.usageUrl }, null, 2)
          : profiles.length === 0
            ? "No ChatGPT profiles saved. Run `yoke auth login` to sign in with ChatGPT."
            : profiles
                .map(
                  (p) =>
                    `${p.active ? "*" : " "} ${p.id}\t${p.email ?? "(no email)"}\t${p.sharing ? "Using ChatGPT plan" : "identity-only"}`
                )
                .join("\n");
        return { exitCode: 0, stdout: out, data: { profiles } };
      }
      if (sub === "use") {
        const targetId = effectiveArgv[2];
        if (!targetId) return { exitCode: 1, stdout: "Error: profile ID required. Example: yoke auth use <id>" };
        const profile = runtime.chatgptAuth.selectProfile(targetId);
        const out = isJson
          ? JSON.stringify({ activeProfileId: profile.id, email: profile.email, sharing: profile.sharing }, null, 2)
          : `Active ChatGPT profile set to ${profile.id} (${profile.email ?? "connected"})`;
        return { exitCode: 0, stdout: out, data: { activeProfileId: profile.id, sharing: profile.sharing } };
      }
      if (sub === "logout") {
        const res = runtime.chatgptAuth.logout(effectiveArgv[2]);
        const out = isJson
          ? JSON.stringify(res, null, 2)
          : res.removed
            ? `Signed out ChatGPT profile ${res.removed} (registration preserved for reconnect).`
            : "No active ChatGPT profile to sign out.";
        return { exitCode: 0, stdout: out, data: res };
      }
      if (sub === "usage") {
        if (!effectiveArgv.includes("--no-browser")) {
          openSystemBrowser(CHATGPT_AUTH_DEFAULTS.usageUrl);
        }
        const out = isJson
          ? JSON.stringify({ usageUrl: CHATGPT_AUTH_DEFAULTS.usageUrl }, null, 2)
          : `Manage ChatGPT plan usage: ${CHATGPT_AUTH_DEFAULTS.usageUrl}`;
        return { exitCode: 0, stdout: out, data: { usageUrl: CHATGPT_AUTH_DEFAULTS.usageUrl } };
      }
      if (sub === "models") {
        const models = await runtime.chatgptAuth.discoverModels(getFlagValue(effectiveArgv, "--profile"));
        const out = isJson ? JSON.stringify({ models }, null, 2) : models.map((m) => `chatgpt/${m}`).join("\n");
        return { exitCode: 0, stdout: out, data: { models } };
      }
      return { exitCode: 1, stdout: `Unknown auth subcommand: "${sub}". Use login|profiles|use|logout|usage|models.` };
    }

    // `yoke diff [--file <path>] [--revert <path>]`
    if (cmd === "diff") {
      const revertTarget = getFlagValue(effectiveArgv, "--revert");
      if (revertTarget) {
        const res = runtime.revertFile(revertTarget);
        const out = isJson
          ? JSON.stringify({ file: revertTarget, ...res }, null, 2)
          : `Reverted ${revertTarget} (${res.action})`;
        return { exitCode: 0, stdout: out, data: { file: revertTarget, ...res } };
      }
      const fileTarget = getFlagValue(effectiveArgv, "--file");
      const diff = runtime.getDiff(fileTarget);
      const out = isJson
        ? JSON.stringify(diff, null, 2)
        : !diff.isGitRepo
          ? "Not a git repository."
          : diff.files.length === 0
            ? "Working tree clean."
            : [
                ...diff.files.map((f) => `  ${f.status.padEnd(2)} ${f.path}`),
                ...(diff.patch ? ["", diff.patch.trimEnd()] : []),
              ].join("\n");
      return { exitCode: 0, stdout: out, data: diff };
    }

    // `yoke worktree [ls|diff|apply|rm <id>]`
    if (cmd === "worktree" || cmd === "wt") {
      const sub = effectiveArgv[1] ?? "ls";
      const wtId = effectiveArgv[2];
      if (sub === "ls") {
        const worktrees = runtime.listWorktrees();
        const out = isJson
          ? JSON.stringify({ worktrees }, null, 2)
          : worktrees.length === 0
            ? "No Yokerun worktrees active."
            : worktrees.map((w) => `${w.id}\t${w.branch}\t${w.path}`).join("\n");
        return { exitCode: 0, stdout: out, data: { worktrees } };
      }
      if (!wtId) return { exitCode: 1, stdout: "Error: worktree ID required" };
      if (sub === "diff") {
        const patch = runtime.diffWorktree(wtId);
        return { exitCode: 0, stdout: isJson ? JSON.stringify({ id: wtId, patch }, null, 2) : patch || "(no diff)", data: { id: wtId, patch } };
      }
      if (sub === "apply") {
        const res = runtime.applyWorktree(wtId);
        return {
          exitCode: 0,
          stdout: isJson ? JSON.stringify({ id: wtId, ...res }, null, 2) : res.applied ? `Applied worktree ${wtId} (${res.bytes} bytes)` : `Worktree ${wtId} had no changes to apply.`,
          data: { id: wtId, ...res },
        };
      }
      if (sub === "rm" || sub === "remove" || sub === "delete") {
        const removed = runtime.removeWorktree(wtId);
        return {
          exitCode: removed ? 0 : 1,
          stdout: isJson ? JSON.stringify({ id: wtId, removed }, null, 2) : removed ? `Removed worktree ${wtId}` : `Worktree not found: ${wtId}`,
          data: { id: wtId, removed },
        };
      }
      return { exitCode: 1, stdout: `Unknown worktree subcommand: "${sub}". Use ls|diff|apply|rm.` };
    }

    // `yoke verify [--cmd "..."]`
    if (cmd === "codemode") {
      const sub = effectiveArgv[1] ?? "schema";
      if (sub === "schema") {
        await runtime.connectConfiguredMcpServers();
        const ns = getFlagValue(effectiveArgv, "--namespace") ?? getFlagValue(effectiveArgv, "--ns");
        const q = getFlagValue(effectiveArgv, "--query") ?? getFlagValue(effectiveArgv, "-q");
        const modeOverride = getFlagValue(effectiveArgv, "--mode") as CodeModeSetting | undefined;
        if (modeOverride === "off" || modeOverride === "mcp" || modeOverride === "all") {
          runtime.codeMode.setMode(modeOverride);
        }
        const api = runtime.codeMode.generateTypeScriptApi({ namespace: ns, query: q });
        const out = isJson
          ? JSON.stringify(api, null, 2)
          : [
              `Namespaces (${api.namespaces.length}): ${api.namespaces.join(", ") || "(none)"}`,
              `Matched tools: ${api.matchedCount}/${api.totalCount}`,
              "",
              api.typescript,
            ].join("\n");
        return { exitCode: 0, stdout: out, data: api };
      }
      return { exitCode: 1, stdout: `Unknown codemode subcommand: ${sub}. Use: yoke codemode schema` };
    }

    if (cmd === "context") {
      const sub = effectiveArgv[1] ?? "plan";
      if (sub === "plan") {
        const windowArg = getFlagValue(effectiveArgv, "--window") ?? getFlagValue(effectiveArgv, "-w");
        const measuredArg = getFlagValue(effectiveArgv, "--measured") ?? getFlagValue(effectiveArgv, "-m");
        const inputLimitArg = getFlagValue(effectiveArgv, "--input-limit");
        const workingCapArg = getFlagValue(effectiveArgv, "--working-cap");
        const activeModel = getFlagValue(effectiveArgv, "--model") ?? runtime.config.model;
        const contextWindow = windowArg
          ? Number.parseInt(windowArg, 10)
          : runtime.contextManager.resolveContextWindow(activeModel);
        const measured = measuredArg ? Number.parseInt(measuredArg, 10) : 0;
        const { plan, engine } = runRustContextPlan(
          {
            limits: {
              contextWindow,
              inputLimit: inputLimitArg ? Number.parseInt(inputLimitArg, 10) : undefined,
              workingCap: workingCapArg ? Number.parseInt(workingCapArg, 10) : runtime.config.context?.workingCap,
            },
            measuredAnchorTokens: Number.isFinite(measured) ? measured : 0,
          },
          runtime.workspaceRoot
        );
        const out = isJson
          ? JSON.stringify({ engine, model: activeModel, ...plan }, null, 2)
          : [
              `Context Engine: ${engine} (model: ${activeModel})`,
              `  Working Window:      ${plan.workingWindow.toLocaleString()} tokens`,
              `  Reserve (15%):       ${plan.reserveTokens.toLocaleString()} tokens`,
              `  Compaction Ceiling:  ${plan.compactionCeiling.toLocaleString()} tokens`,
              `  Precompute Trigger:  ${plan.precomputeTrigger.toLocaleString()} tokens`,
              `  Prune Protect (20%): ${plan.pruneProtectBudget.toLocaleString()} tokens`,
              `  Prune Min Reclaim:   ${plan.pruneMinReclaim.toLocaleString()} tokens`,
              `  Anchored Usage:      ${plan.anchoredTokens.toLocaleString()} tokens (compact=${plan.shouldCompact})`,
            ].join("\n");
        return { exitCode: 0, stdout: out, data: { engine, model: activeModel, ...plan } };
      }
      return { exitCode: 1, stdout: `Unknown context subcommand: ${sub}. Use: yoke context plan` };
    }

    if (cmd === "verify") {
      const cmds = getAllFlagValues(effectiveArgv, "--cmd");
      const res = runtime.verifyWorkspace(cmds.length > 0 ? cmds : undefined);
      const passed = res.verification.passed && !res.review.tamperingDetected;
      const out = isJson
        ? JSON.stringify({ passed, ...res }, null, 2)
        : [
            `Verification: ${res.verification.passed ? "PASS" : "FAIL"} (${res.verification.results.length} check(s))`,
            ...res.verification.results.map(
              (r) => `  [${r.passed ? "ok" : "FAIL"}] ${r.name}: ${r.command} (${r.durationMs ?? 0}ms)`
            ),
            `Tamper Guard: ${res.review.tamperingDetected ? `TAMPERING DETECTED (${res.review.issues.join("; ")})` : "CLEAN"}`,
          ].join("\n");
      return { exitCode: passed ? 0 : 1, stdout: out, data: { passed, ...res } };
    }

    // `yoke model probe <id>`
    if (cmd === "model") {
      const sub = effectiveArgv[1] ?? "probe";
      if (sub === "probe") {
        const modelId = effectiveArgv[2] ?? runtime.config.model;
        const profile = await runtime.probeModel(modelId);
        const out = isJson
          ? JSON.stringify({ modelId, profile }, null, 2)
          : [
              `Model Probe: ${modelId}`,
              `  wire:               ${profile.wire}`,
              `  contextWindow:      ${profile.contextWindow}`,
              `  outputParam:        ${profile.outputParam}`,
              `  toolCalling:        ${profile.toolCalling}`,
              `  streamingToolCalls: ${profile.streamingToolCalls}`,
              `  promptCaching:      ${profile.promptCaching}`,
            ].join("\n");
        return { exitCode: 0, stdout: out, data: profile };
      }
    }

    // `yoke eval [--live] [--file <jsonl>] [suite]`
    if (cmd === "eval") {
      const kStr = getFlagValue(effectiveArgv, "--k");
      const k = kStr ? Number.parseInt(kStr, 10) : 2;
      const filePath = getFlagValue(effectiveArgv, "--file");
      const isLive = effectiveArgv.includes("--live") || Boolean(filePath);

      if (isLive) {
        const model = getFlagValue(effectiveArgv, "--model") ?? (isMock ? "mock/demo" : runtime.config.model);
        const report = await runtime.runLiveEval({ model, k, filePath });
        return {
          exitCode: report.passHatKRate > 0 ? 0 : 1,
          stdout: JSON.stringify(report, null, 2),
          data: report,
        };
      }

      const suiteArg = effectiveArgv[1];
      const suiteName =
        suiteArg === "long-horizon" || suiteArg === "model-compat" ? suiteArg : "smoke-20";
      const enableLlmJudge = effectiveArgv.includes("--judge");
      const report = await runtime.runEval(suiteName, { k, enableLlmJudge });
      return {
        exitCode: report.passHatKRate > 0 ? 0 : 1,
        stdout: JSON.stringify(report, null, 2),
        data: report,
      };
    }

    // `yoke skills [ls]`
    if (cmd === "skills") {
      const skills = runtime.listSkills();
      const out = isJson
        ? JSON.stringify({ skills }, null, 2)
        : skills.length === 0
          ? "No skills loaded (add SKILL.md files under .yokerun/skills/)."
          : skills.map((s) => `${s.id}\t${s.name}\t${s.description ?? ""}`).join("\n");
      return { exitCode: 0, stdout: out, data: { skills } };
    }

    // `yoke runs [ls|show|cancel <id>]`
    if (cmd === "runs") {
      const sub = effectiveArgv[1] ?? "ls";
      if (sub === "show" && effectiveArgv[2]) {
        const run = await runtime.getRun(effectiveArgv[2]);
        if (!run) return { exitCode: 1, stdout: `Run not found: ${effectiveArgv[2]}` };
        return { exitCode: 0, stdout: JSON.stringify(run, null, 2), data: run };
      }
      if (sub === "cancel" && effectiveArgv[2]) {
        const run = await runtime.cancelRun(effectiveArgv[2]);
        if (!run) return { exitCode: 1, stdout: `Run not found: ${effectiveArgv[2]}` };
        return { exitCode: 0, stdout: JSON.stringify(run, null, 2), data: run };
      }
      const runs = await runtime.listRuns();
      const out = isJson
        ? JSON.stringify({ runs }, null, 2)
        : runs.length === 0
          ? "No runs recorded yet."
          : runs
              .map((r) => `${r.id}\t${r.phase}\t${r.mode}\titer=${r.iteration}\t$${(r.cost ?? 0).toFixed(4)}`)
              .join("\n");
      return { exitCode: 0, stdout: out, data: { runs } };
    }

    // `yoke sessions [ls|show|compact|delete|checkpoints|rewind|fork <id>]`
    if (cmd === "sessions" || cmd === "session") {
      const sub = effectiveArgv[1] ?? "ls";
      const sessionId = effectiveArgv[2];
      if (sub === "ls") {
        const sessions = await runtime.listSessions();
        const out = isJson
          ? JSON.stringify({ sessions }, null, 2)
          : sessions.length === 0
            ? "No sessions recorded yet."
            : sessions.map((s) => `${s.id}\t${s.title}`).join("\n");
        return { exitCode: 0, stdout: out, data: { sessions } };
      }
      if (!sessionId) {
        return { exitCode: 1, stdout: "Error: session ID required" };
      }
      if (sub === "show") {
        const session = await runtime.getSession(sessionId);
        if (!session) return { exitCode: 1, stdout: `Session not found: ${sessionId}` };
        const messages = await runtime.getMessages(sessionId);
        return { exitCode: 0, stdout: JSON.stringify({ session, messages }, null, 2), data: { session, messages } };
      }
      if (sub === "compact") {
        const res = await runtime.compactSession(sessionId);
        return { exitCode: 0, stdout: JSON.stringify(res, null, 2), data: res };
      }
      if (sub === "delete") {
        await runtime.deleteSession(sessionId);
        return { exitCode: 0, stdout: JSON.stringify({ deleted: sessionId }), data: { deleted: sessionId } };
      }
      if (sub === "checkpoints") {
        const checkpoints = await runtime.listCheckpoints(sessionId);
        return { exitCode: 0, stdout: JSON.stringify({ checkpoints }, null, 2), data: { checkpoints } };
      }
      if (sub === "rewind") {
        const cp = getFlagValue(effectiveArgv, "--checkpoint") ?? effectiveArgv[3];
        if (!cp) return { exitCode: 1, stdout: "Error: --checkpoint <sha> required" };
        const res = await runtime.rewindSession(sessionId, cp, {
          files: !effectiveArgv.includes("--no-files"),
          conversation: effectiveArgv.includes("--conversation"),
        });
        return { exitCode: 0, stdout: JSON.stringify(res, null, 2), data: res };
      }
      if (sub === "fork") {
        const res = await runtime.forkSession(sessionId, {
          checkpoint: getFlagValue(effectiveArgv, "--checkpoint"),
          atMessageId: getFlagValue(effectiveArgv, "--at-message"),
        });
        return { exitCode: 0, stdout: JSON.stringify(res, null, 2), data: res };
      }
    }

    // `yoke sandbox [ls|exec|destroy]`
    if (cmd === "sandbox") {
      const sub = effectiveArgv[1] ?? "ls";
      if (sub === "ls") {
        const sandboxes = runtime.listSandboxes();
        return { exitCode: 0, stdout: JSON.stringify({ sandboxes }, null, 2), data: { sandboxes } };
      }
      if (sub === "exec" && effectiveArgv[2]) {
        const command = getFlagValue(effectiveArgv, "--cmd") ?? "pwd";
        const res = await runtime.execInSandbox(effectiveArgv[2], command);
        return { exitCode: res.status === 200 ? 0 : 1, stdout: JSON.stringify(res.body, null, 2), data: res.body };
      }
      if (sub === "destroy" && effectiveArgv[2]) {
        const ok = await runtime.destroySandbox(effectiveArgv[2]);
        return { exitCode: ok ? 0 : 1, stdout: JSON.stringify({ destroyed: ok, sandboxId: effectiveArgv[2] }), data: { destroyed: ok } };
      }
    }

    // `yoke acp`
    if (cmd === "acp") {
      await runAcpStdioServer(runtime, { mock: isMock });
      return { exitCode: 0, stdout: "" };
    }

    // `yoke chat`
    if (cmd === "chat") {
      const code = await runInteractiveRepl(runtime, io, {
        sessionId: getFlagValue(effectiveArgv, "--session"),
        model: getFlagValue(effectiveArgv, "--model"),
        autoApprove,
        strict,
        showReasoning,
      });
      return { exitCode: code, stdout: "" };
    }

    // `yoke run "<objective>"`
    if (cmd === "run") {
      const flagsWithValues = new Set([
        "--mode",
        "--model",
        "--sandbox",
        "--budget-usd",
        "--max-iterations",
        "--session",
        "--cwd",
      ]);
      const positional: string[] = [];
      for (let i = 1; i < effectiveArgv.length; i++) {
        const a = effectiveArgv[i]!;
        if (flagsWithValues.has(a)) {
          i++;
          continue;
        }
        if (a.startsWith("-")) continue;
        positional.push(a);
      }
      const objective = positional.join(" ").trim();
      if (!objective) {
        return { exitCode: 1, stdout: 'Error: objective required. Example: yoke run "Fix failing tests"' };
      }

      const mode = (getFlagValue(effectiveArgv, "--mode") as RunMode | undefined) ?? runtime.config.mode;
      const model = getFlagValue(effectiveArgv, "--model") ?? (isMock ? "mock/demo" : runtime.config.model);
      const sandbox =
        (getFlagValue(effectiveArgv, "--sandbox") as YokerunSandboxBackend | undefined) ?? runtime.config.sandbox;
      const budgetStr = getFlagValue(effectiveArgv, "--budget-usd");
      const iterStr = getFlagValue(effectiveArgv, "--max-iterations");
      const continueLatest = effectiveArgv.includes("--continue") || effectiveArgv.includes("-c");
      const sessionId =
        getFlagValue(effectiveArgv, "--session") ??
        (continueLatest ? (await runtime.getLatestSession())?.id : undefined);

      const useWorktree = effectiveArgv.includes("--worktree");
      let activeRuntime = runtime;
      let wtInfo: { id: string; branch: string; path: string } | undefined;
      if (useWorktree) {
        wtInfo = runtime.createWorktree("run");
        activeRuntime = new YokerunRuntime({ workspaceRoot: wtInfo.path, mock: isMock });
      }
      const renderer = createEventRenderer(io, { json: isJson, showReasoning });
      let result: Awaited<ReturnType<YokerunRuntime["runObjective"]>>;
      try {
        result = await activeRuntime.runObjective({
        objective,
        sessionId,
        model,
        mode,
        sandbox,
        budgetUsd: budgetStr ? Number.parseFloat(budgetStr) : undefined,
        maxIterations: iterStr ? Number.parseInt(iterStr, 10) : undefined,
        autoApprove,
        strict,
        onEvent: (ev) => renderer.onEvent(ev),
        onTextDelta: (d) => renderer.onTextDelta(d),
        onReasoningDelta: (d) => renderer.onReasoningDelta(d),
        onPermissionRequest: (req) => promptPermissionInteractive(io, req),
        onQuestion: (q) => promptQuestionInteractive(io, q),
      });
      } finally {
        if (activeRuntime !== runtime) {
          await activeRuntime.dispose();
        }
      }
      renderer.finish(result.state, result.finalText);

      const summary = {
        type: "run.summary",
        runId: result.runId,
        sessionId: result.sessionId,
        phase: result.state.phase,
        model: result.state.model,
        mode: result.state.mode,
        iterations: result.state.iteration,
        usage: result.state.usage,
        cost: result.state.cost,
        finalText: result.finalText,
        ...(wtInfo ? { worktree: wtInfo } : {}),
      };
      if (isJson) {
        io.stdout(JSON.stringify(summary) + "\n");
      }
      return {
        exitCode: result.state.phase === "failed" || result.state.phase === "cancelled" ? 1 : 0,
        stdout: isJson ? JSON.stringify(summary) : result.finalText,
        data: summary,
      };
    }

    return {
      exitCode: 1,
      stdout: `Unknown command: "${cmd}". Run \`yoke help\` for usage.`,
    };
  } finally {
    if (ownedRuntime) {
      await runtime.dispose();
    }
  }
}
