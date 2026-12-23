import { execSync } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import type {
  CheckpointInfo,
  ConfirmationPolicy,
  Message,
  PermissionReply,
  PermissionRequest,
  RunMode,
  RunPhase,
  RunRecord,
  RunStatus,
  Session,
  YokerunEvent,
} from "@yokerun/sdk";
import {
  applyPermissionDecisionToState,
  applyQuestionAnswerToState,
  compileSandboxPolicy,
  createInitialRunState,
  InProcessEventBus,
  LayeredContextManager,
  LocalStateStore,
  probeModelCapabilities,
  RiskPolicyGate,
  runEvalSuite,
  runToStopOrWait,
  SessionCheckpointManager,
  StandardToolRouter,
  type EngineDeps,
  type EventEnvelope,
  type PendingQuestion,
  type ProviderAdapter,
  type ReviewerResult,
  type RunState,
  type ToolExecutionResult,
  type VerificationResult,
} from "@yokerun/core";
import {
  loadYokerunConfig,
  resolveDataDir,
  type McpServerEntry,
  type YokerunConfig,
} from "./config.ts";
import { runLiveEvalSuite, type LiveEvalReport } from "./eval-runner.ts";
import { createCliProviderAdapter } from "./provider.ts";
import {
  SandboxBackendRouter,
  type YokerunSandboxBackend,
} from "./sandbox-router.ts";
import { ChatGptAuthManager } from "./chatgpt-auth.ts";
import { CodeModeEngine, type CodeModeSetting } from "./codemode.ts";
import { createRustBackedContextPlanner } from "./rust-context-bridge.ts";
import { getWorkspaceDiff, revertWorkspaceFile, type WorkspaceDiffResult } from "./diff.ts";
import { runLifecycleHooks, type HookExecutionResult } from "./hooks.ts";
import { runWorkspaceReviewer, runWorkspaceVerification } from "./verifier.ts";
import {
  applyYokerunWorktree,
  createIsolatedWorktree,
  diffYokerunWorktree,
  listYokerunWorktrees,
  removeYokerunWorktree,
  type WorktreeInfo,
} from "./worktree.ts";

export const LOCAL_TENANT_ID = "local";

export interface YokerunRuntimeOptions {
  workspaceRoot?: string;
  dataDir?: string;
  configOverrides?: Partial<YokerunConfig>;
  mock?: boolean;
  provider?: ProviderAdapter;
}

export interface RunObjectiveOptions {
  objective: string;
  sessionId?: string;
  model?: string;
  mode?: RunMode;
  sandbox?: YokerunSandboxBackend;
  budgetUsd?: number;
  maxIterations?: number;
  confirmationPolicy?: ConfirmationPolicy;
  codeMode?: CodeModeSetting;
  autoApprove?: boolean;
  strict?: boolean;
  signal?: AbortSignal;
  onEvent?: (envelope: EventEnvelope) => void;
  onTextDelta?: (delta: string) => void;
  onReasoningDelta?: (delta: string) => void;
  onPermissionRequest?: (req: PermissionRequest) => Promise<PermissionReply>;
  onQuestion?: (q: PendingQuestion) => Promise<string>;
}

export interface RunObjectiveResult {
  runId: string;
  sessionId: string;
  state: RunState;
  finalText: string;
  events: YokerunEvent[];
}

function phaseToRunStatus(phase: RunPhase): RunStatus {
  if (phase === "completed") return "completed";
  if (phase === "failed") return "failed";
  if (phase === "cancelled") return "cancelled";
  if (phase === "paused" || phase === "stuck") return "idle";
  if (phase === "awaiting_permission") return "awaiting_permission";
  if (phase === "awaiting_input") return "awaiting_input";
  return "running";
}

/**
 * Headless, zero-server, in-process runtime for the Yokerun CLI.
 * Wires AgentEngine, LocalStateStore, InProcessEventBus, RiskPolicyGate,
 * StandardToolRouter (with subagent delegation + verification + MCP),
 * LayeredContextManager (with manual compaction), and SandboxBackendRouter
 * (local, Linux Landlock, srt-local, docker, modal).
 */
export class YokerunRuntime {
  readonly workspaceRoot: string;
  readonly dataDir: string;
  readonly config: YokerunConfig;
  readonly stateStore: LocalStateStore;
  readonly eventBus: InProcessEventBus;
  readonly toolRouter: StandardToolRouter;
  readonly policyGate: RiskPolicyGate;
  readonly contextManager: LayeredContextManager;
  readonly checkpointManager: SessionCheckpointManager;
  readonly provider: ProviderAdapter;
  readonly sandboxRouter: SandboxBackendRouter;
  readonly chatgptAuth: ChatGptAuthManager;
  readonly codeMode: CodeModeEngine;

  private mockMode: boolean;
  private mcpBootstrapped = false;
  private activeAbortControllers = new Map<string, AbortController>();

  constructor(opts: YokerunRuntimeOptions = {}) {
    this.workspaceRoot = path.resolve(opts.workspaceRoot ?? process.cwd());
    this.config = loadYokerunConfig(this.workspaceRoot, opts.configOverrides);
    this.dataDir = resolveDataDir(this.workspaceRoot, opts.dataDir ?? this.config.dataDir);
    this.mockMode = Boolean(opts.mock);

    this.stateStore = new LocalStateStore({ dataDir: this.dataDir });
    this.eventBus = new InProcessEventBus();
    this.checkpointManager = new SessionCheckpointManager(this.stateStore);
    this.sandboxRouter = new SandboxBackendRouter();
    this.chatgptAuth = new ChatGptAuthManager();
    const ctxCfg = this.config.context ?? {};
    this.contextManager = new LayeredContextManager({
      workspaceRoot: this.workspaceRoot,
      workingCap: ctxCfg.workingCap,
      buffer: ctxCfg.buffer,
      reserveShare: ctxCfg.reserveShare,
      pruneProtectShare: ctxCfg.pruneProtectShare,
      pruneMinReclaimShare: ctxCfg.pruneMinReclaimShare,
      protectedTools: ctxCfg.protectedTools,
      enabled: ctxCfg.autoCompact,
      pruneBeforeCompact: ctxCfg.pruneBeforeCompact,
      contextPlanner: createRustBackedContextPlanner(this.workspaceRoot),
    });
    this.policyGate = new RiskPolicyGate({
      osEnforcedSandbox: this.sandboxRouter.isOsEnforced(this.config.sandbox),
      isOsEnforced: (state) => {
        const sb = (state.runtime as YokerunSandboxBackend | undefined) ?? this.config.sandbox;
        return this.sandboxRouter.isOsEnforced(sb);
      },
      defaultConfirmationPolicy: this.config.confirmationPolicy,
    });
    this.toolRouter = new StandardToolRouter({
      workspaceRoot: this.workspaceRoot,
      dataDir: this.dataDir,
      sandboxEnabled: true,
      ensureSandbox: (state) => this.ensureSandbox(state),
      requiresRemoteSandbox: (state) => state.runtime === "modal" || state.runtime === "docker" || state.runtime === "landlock",
      requestSandbox: (handleId, method, reqPath, body) =>
        this.requestSandbox(handleId, method, reqPath, body),
      onVerify: async (commands) => {
        const res = runWorkspaceVerification(this.workspaceRoot, { commands });
        return {
          output: res,
          error: res.passed ? undefined : res.condensedError,
        };
      },
      onDelegate: async (input, ctx): Promise<ToolExecutionResult> => {
        const prompt = String(input.prompt ?? input.objective ?? input.task ?? "").trim();
        if (!prompt) {
          return { output: null, error: "Delegation requires a non-empty prompt." };
        }
        const child = await this.runObjective({
          objective: prompt,
          model: ctx.state.model,
          mode: "ask",
          maxIterations: 10,
          strict: true,
          signal: ctx.signal,
        });
        return {
          output: {
            childSessionId: child.sessionId,
            childRunId: child.runId,
            phase: child.state.phase,
            summary: child.finalText,
            usage: child.state.usage,
          },
        };
      },
      onHandoff: async (brief, ctx): Promise<ToolExecutionResult> => {
        const now = Date.now();
        const handoffMsg: Message = {
          info: { id: `msg_handoff_${crypto.randomUUID().slice(0, 8)}`, role: "assistant", summary: true },
          createdAt: now,
          parts: [{ type: "compaction", summary: brief, compactedMessages: 0 }],
        };
        await this.stateStore.saveMessage(LOCAL_TENANT_ID, ctx.sessionId, handoffMsg);
        return { output: { handoffRecorded: true, length: brief.length } };
      },
    });
    this.codeMode = new CodeModeEngine({
      toolRouter: this.toolRouter,
      workspaceRoot: this.workspaceRoot,
      hooks: this.config.hooks,
      mode: this.config.codeMode ?? "off",
    });
    this.codeMode.registerTools();
    this.provider =
      opts.provider ??
      createCliProviderAdapter({
        config: this.config,
        mock: opts.mock,
      });
  }

  async connectMcpServer(name: string, cfg: McpServerEntry): Promise<{ name: string; connected: boolean; error?: string }> {
    try {
      if (cfg.url) {
        await this.toolRouter.mcpManager.connectHttpMcpServer(name, cfg.url, {
          headers: cfg.headers,
        });
        return { name, connected: true };
      }
      if (cfg.command) {
        await this.toolRouter.mcpManager.connectStdioMcpServer(name, cfg.command, cfg.args ?? [], {
          cwd: this.workspaceRoot,
          env: cfg.env,
        });
        return { name, connected: true };
      }
      return { name, connected: false, error: "MCP server config requires `command` or `url`." };
    } catch (err) {
      return { name, connected: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async connectConfiguredMcpServers(): Promise<Array<{ name: string; connected: boolean; error?: string }>> {
    if (this.mcpBootstrapped) return [];
    this.mcpBootstrapped = true;
    const entries = Object.entries(this.config.mcpServers ?? {});
    const results: Array<{ name: string; connected: boolean; error?: string }> = [];
    for (const [name, cfg] of entries) {
      results.push(await this.connectMcpServer(name, cfg));
    }
    return results;
  }

  private async ensureSandbox(state: RunState): Promise<{ id: string; workspacePath: string }> {
    const existingId = state.sandboxHandleId;
    if (existingId && this.sandboxRouter.list().some((s) => s.id === existingId)) {
      return { id: existingId, workspacePath: this.workspaceRoot };
    }
    const backend = (state.runtime as YokerunSandboxBackend | undefined) ?? this.config.sandbox;
    const created = await this.sandboxRouter.create(backend, {
      runId: state.runId,
      sessionId: state.sessionId,
      tenantId: LOCAL_TENANT_ID,
      workspace: { kind: "local", hostPath: this.workspaceRoot, path: this.workspaceRoot },
      policy: compileSandboxPolicy({
        runId: state.runId,
        workspacePath: this.workspaceRoot,
      }),
    });
    return { id: created.id, workspacePath: this.workspaceRoot };
  }

  private async requestSandbox(
    handleId: string,
    method: string,
    reqPath: string,
    body?: Record<string, unknown>
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    return this.sandboxRouter.request(handleId, method, reqPath, body);
  }

  private buildEngineDeps(opts?: {
    onTextDelta?: (delta: string) => void;
    onReasoningDelta?: (delta: string) => void;
  }): EngineDeps {
    return {
      clock: {
        now: () => Date.now(),
        sleep: (ms: number) => new Promise((r) => setTimeout(r, ms)),
      },
      stateStore: this.stateStore,
      eventBus: this.eventBus,
      provider: this.provider,
      toolRouter: this.toolRouter,
      policyGate: this.policyGate,
      contextManager: this.contextManager,
      workspaceRoot: this.workspaceRoot,
      resolveSessionWorkspace: () => this.workspaceRoot,
      ensureSandbox: (state) => this.ensureSandbox(state),
      deferSandbox: (state) => ((state.runtime as YokerunSandboxBackend | undefined) ?? this.config.sandbox) === "local",
      requestSandbox: (handleId, method, reqPath, body) =>
        this.requestSandbox(handleId, method, reqPath, body),
      signalFor: (runId) => this.activeAbortControllers.get(runId)?.signal,
      onTextDelta: (_tenantId, _sessionId, _messageId, delta) => {
        opts?.onTextDelta?.(delta);
      },
      onReasoningDelta: (_tenantId, _sessionId, _messageId, delta) => {
        opts?.onReasoningDelta?.(delta);
      },
      onRunVerification: async () => {
        const pre = runLifecycleHooks(this.config.hooks, "PreVerify", this.workspaceRoot);
        if (pre.blocked) {
          return { passed: false, signature: "pre-verify-hook-blocked", condensedError: pre.blockReason ?? "Blocked by PreVerify hook", results: [] };
        }
        return runWorkspaceVerification(this.workspaceRoot);
      },
      onRunReviewer: async () => runWorkspaceReviewer(this.workspaceRoot),
      onCreateCheckpoint: async (state, message, automatic) => {
        return this.createGitCheckpoint(state.sessionId, message, automatic);
      },
    };
  }

  verifyWorkspace(commands?: string[]): { verification: VerificationResult; review: ReviewerResult; hookResults?: HookExecutionResult[] } {
    const pre = runLifecycleHooks(this.config.hooks, "PreVerify", this.workspaceRoot);
    if (pre.blocked) {
      return {
        verification: { passed: false, signature: "pre-verify-hook-blocked", condensedError: pre.blockReason ?? "Blocked by PreVerify hook", results: [] },
        review: { verdict: "pass", issues: [], tamperingDetected: false },
        hookResults: pre.results,
      };
    }
    const verification = runWorkspaceVerification(this.workspaceRoot, { commands });
    const review = runWorkspaceReviewer(this.workspaceRoot);
    return { verification, review };
  }

  async compactSession(sessionId: string): Promise<{ compacted: boolean; beforeCount: number; afterCount: number; summary: string }> {
    const messages = await this.getMessages(sessionId);
    if (messages.length <= 2) {
      return {
        compacted: false,
        beforeCount: messages.length,
        afterCount: messages.length,
        summary: "Session has too few messages to compact.",
      };
    }

    const keepTail = messages.slice(-2);
    const toCompact = messages.slice(0, -2);
    const lines: string[] = [];
    for (const m of toCompact) {
      const text = m.parts
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text)
        .join(" ")
        .trim();
      if (text) lines.push(`${m.info.role}: ${text.slice(0, 180)}`);
    }
    const summary = `Compacted ${toCompact.length} earlier messages:\n${lines.slice(-12).join("\n")}`;
    const compactionMsg: Message = {
      info: { id: `msg_compact_${crypto.randomUUID().slice(0, 8)}`, role: "assistant", summary: true },
      createdAt: Date.now(),
      parts: [{ type: "compaction", summary, compactedMessages: toCompact.length }],
    };

    const nextMessages = [compactionMsg, ...keepTail];
    await this.stateStore.replaceMessages(LOCAL_TENANT_ID, sessionId, nextMessages);
    return {
      compacted: true,
      beforeCount: messages.length,
      afterCount: nextMessages.length,
      summary,
    };
  }

  async createGitCheckpoint(sessionId: string, message: string, automatic = true): Promise<CheckpointInfo | null> {
    try {
      const sha = execSync("git rev-parse HEAD", {
        cwd: this.workspaceRoot,
        stdio: ["ignore", "pipe", "ignore"],
      })
        .toString("utf8")
        .trim();
      if (!sha) return null;
      const cp: CheckpointInfo = {
        sha,
        message,
        createdAt: Date.now(),
        automatic,
      };
      await this.stateStore.saveCheckpointInfo(LOCAL_TENANT_ID, sessionId, cp);
      return cp;
    } catch {
      return null;
    }
  }

  async getLatestSession(): Promise<Session | null> {
    const sessions = await this.listSessions(50);
    if (sessions.length === 0) return null;
    sessions.sort((a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0));
    return sessions[0] ?? null;
  }

  async createSession(params?: {
    title?: string;
    model?: string;
    mode?: RunMode;
    runtime?: string;
  }): Promise<Session> {
    const now = Date.now();
    const session: Session = {
      id: `sess_${crypto.randomUUID().slice(0, 12)}`,
      title: params?.title || "CLI Session",
      agent: "assistant",
      status: "idle",
      updatedAt: now,
      model: params?.model ?? this.config.model,
      mode: params?.mode ?? this.config.mode,
      runtime: params?.runtime ?? this.config.sandbox,
    };
    await this.stateStore.saveSession(LOCAL_TENANT_ID, session);
    return session;
  }

  async getSession(sessionId: string): Promise<Session | null> {
    return this.stateStore.getSession(LOCAL_TENANT_ID, sessionId);
  }

  async listSessions(limit = 50): Promise<Session[]> {
    return this.stateStore.listSessions(LOCAL_TENANT_ID, limit);
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.stateStore.deleteSession(LOCAL_TENANT_ID, sessionId);
  }

  async getMessages(sessionId: string): Promise<Message[]> {
    const res = await this.stateStore.getMessages(LOCAL_TENANT_ID, sessionId);
    return res.messages;
  }

  async listRuns(): Promise<RunRecord[]> {
    return this.stateStore.listRuns(LOCAL_TENANT_ID);
  }

  async getRun(runId: string): Promise<RunRecord | null> {
    return this.stateStore.getRun(LOCAL_TENANT_ID, runId);
  }

  async cancelRun(runId: string): Promise<RunRecord | null> {
    const ctrl = this.activeAbortControllers.get(runId);
    if (ctrl) ctrl.abort(new Error("Cancelled by user"));
    const run = await this.stateStore.getRun(LOCAL_TENANT_ID, runId);
    if (!run) return null;
    const updated: RunRecord = {
      ...run,
      status: "cancelled",
      phase: "cancelled",
      updatedAt: Date.now(),
    };
    await this.stateStore.saveRun(LOCAL_TENANT_ID, updated);
    return updated;
  }

  async runObjective(opts: RunObjectiveOptions): Promise<RunObjectiveResult> {
    if (opts.codeMode) this.codeMode.setMode(opts.codeMode);
    await this.connectConfiguredMcpServers();

    const session = opts.sessionId
      ? (await this.getSession(opts.sessionId)) ??
        (await this.createSession({
          title: opts.objective.slice(0, 64),
          model: opts.model,
          mode: opts.mode,
          runtime: opts.sandbox,
        }))
      : await this.createSession({
          title: opts.objective.slice(0, 64),
          model: opts.model,
          mode: opts.mode,
          runtime: opts.sandbox,
        });

    const now = Date.now();
    const userMsg: Message = {
      info: {
        id: `msg_${crypto.randomUUID().slice(0, 12)}`,
        role: "user",
      },
      createdAt: now,
      parts: [{ type: "text", text: opts.objective }],
    };
    await this.stateStore.saveMessage(LOCAL_TENANT_ID, session.id, userMsg);

    const runId = `run_${crypto.randomUUID().slice(0, 12)}`;
    const mode = opts.mode ?? this.config.mode;
    const model = opts.model ?? this.config.model;
    const sandbox = opts.sandbox ?? this.config.sandbox;

    const abortCtrl = new AbortController();
    this.activeAbortControllers.set(runId, abortCtrl);
    if (opts.signal) {
      if (opts.signal.aborted) abortCtrl.abort(opts.signal.reason);
      else opts.signal.addEventListener("abort", () => abortCtrl.abort(opts.signal?.reason), { once: true });
    }

    const unsubscribe = opts.onEvent
      ? this.eventBus.subscribe({ tenantId: LOCAL_TENANT_ID, sessionId: session.id }, opts.onEvent)
      : () => {};

    const deps = this.buildEngineDeps({
      onTextDelta: opts.onTextDelta,
      onReasoningDelta: opts.onReasoningDelta,
    });

    let state = createInitialRunState({
      runId,
      sessionId: session.id,
      tenantId: LOCAL_TENANT_ID,
      model,
      runtime: sandbox,
      mode,
      budgets: {
        ...(opts.budgetUsd !== undefined ? { maxCostPerRun: opts.budgetUsd } : {}),
        ...(opts.maxIterations !== undefined ? { maxIterations: opts.maxIterations } : {}),
      },
      confirmationPolicy: opts.confirmationPolicy ?? this.config.confirmationPolicy,
      unattended: opts.strict ? true : undefined,
      onConfirm: opts.strict ? "deny" : "pause",
    });

    await this.saveRunSnapshot(state);
    if (mode === "task" || mode === "long_task") {
      await this.createGitCheckpoint(session.id, `Pre-run checkpoint: ${opts.objective.slice(0, 48)}`, true);
    }
    const collectedEvents: YokerunEvent[] = [];

    try {
      while (true) {
        const res = await runToStopOrWait(state, deps);
        state = res.state;
        collectedEvents.push(...res.events);
        await this.saveRunSnapshot(state);

        if (state.phase === "awaiting_permission" && state.pendingApproval) {
          let reply: PermissionReply;
          if (opts.autoApprove) {
            reply = "once";
          } else if (opts.strict) {
            reply = "reject";
          } else if (opts.onPermissionRequest) {
            reply = await opts.onPermissionRequest(state.pendingApproval);
          } else {
            reply = "reject";
          }
          const applied = await applyPermissionDecisionToState(state, reply, deps);
          state = applied.state;
          collectedEvents.push(...applied.events);
          await this.saveRunSnapshot(state);
          continue;
        }

        if (state.phase === "awaiting_input" && state.pendingQuestion) {
          if (!opts.onQuestion) {
            break;
          }
          const answer = await opts.onQuestion(state.pendingQuestion);
          const applied = await applyQuestionAnswerToState(state, answer, deps);
          state = applied.state;
          collectedEvents.push(...applied.events);
          await this.saveRunSnapshot(state);
          continue;
        }

        break;
      }
    } finally {
      unsubscribe();
      this.activeAbortControllers.delete(runId);
    }

    const messages = await this.getMessages(session.id);
    const lastAssistant = [...messages].reverse().find((m) => m.info.role === "assistant");
    const finalText = lastAssistant
      ? lastAssistant.parts
          .filter((p): p is { type: "text"; text: string } => p.type === "text")
          .map((p) => p.text)
          .join("")
      : "";

    runLifecycleHooks(this.config.hooks, "OnComplete", this.workspaceRoot, {
      runId,
      sessionId: session.id,
      phase: state.phase,
      cost: state.cost,
    });

    return {
      runId,
      sessionId: session.id,
      state,
      finalText,
      events: collectedEvents,
    };
  }

  private async saveRunSnapshot(state: RunState): Promise<void> {
    const record: RunRecord = {
      id: state.runId,
      sessionId: state.sessionId,
      tenantId: LOCAL_TENANT_ID,
      mode: state.mode,
      status: phaseToRunStatus(state.phase),
      phase: state.phase,
      iteration: state.iteration,
      maxIterations: state.budgets.maxIterations,
      cost: state.cost,
      usage: state.usage,
      startedAt: state.startedAt,
      updatedAt: Date.now(),
      completedAt: state.completedAt,
      error: state.error,
    };
    await this.stateStore.saveRun(LOCAL_TENANT_ID, record);
  }

  async listCheckpoints(sessionId: string): Promise<CheckpointInfo[]> {
    return this.checkpointManager.listCheckpoints(LOCAL_TENANT_ID, sessionId);
  }

  async rewindSession(sessionId: string, checkpoint: string, opts?: { files?: boolean; conversation?: boolean }) {
    return this.checkpointManager.rewindSession({
      tenantId: LOCAL_TENANT_ID,
      sessionId,
      checkpoint,
      files: opts?.files ?? true,
      conversation: opts?.conversation ?? false,
    });
  }

  async forkSession(sessionId: string, opts?: { checkpoint?: string; atMessageId?: string; title?: string }) {
    return this.checkpointManager.forkSession({
      tenantId: LOCAL_TENANT_ID,
      sessionId,
      checkpoint: opts?.checkpoint,
      atMessageId: opts?.atMessageId,
      newTitle: opts?.title,
    });
  }

  listSandboxes(): Array<{ id: string; provider: string; sessionId: string; osEnforced: boolean }> {
    return this.sandboxRouter.list();
  }

  async execInSandbox(sandboxId: string, command: string) {
    return this.requestSandbox(sandboxId, "POST", "/exec", { command });
  }

  async destroySandbox(sandboxId: string): Promise<boolean> {
    return this.sandboxRouter.destroy(sandboxId);
  }

  listSkills() {
    return this.toolRouter.skillsRegistry.listSkills();
  }

  async probeModel(modelId: string) {
    return probeModelCapabilities(modelId);
  }

  async runEval(suite: "smoke-20" | "long-horizon" | "model-compat", opts?: { k?: number; enableLlmJudge?: boolean }) {
    return runEvalSuite(suite, opts);
  }

  async runLiveEval(opts?: { model?: string; k?: number; filePath?: string }): Promise<LiveEvalReport> {
    const model = opts?.model ?? (this.mockMode ? "mock/demo" : this.config.model);
    return runLiveEvalSuite({
      createRuntime: (ws) => new YokerunRuntime({ workspaceRoot: ws, mock: this.mockMode || model.startsWith("mock/") }),
      model,
      k: opts?.k ?? 2,
      filePath: opts?.filePath,
    });
  }

  getDiff(filePath?: string): WorkspaceDiffResult {
    return getWorkspaceDiff(this.workspaceRoot, filePath);
  }

  revertFile(filePath: string) {
    return revertWorkspaceFile(this.workspaceRoot, filePath);
  }

  createWorktree(label?: string): WorktreeInfo {
    return createIsolatedWorktree(this.workspaceRoot, label);
  }

  listWorktrees(): WorktreeInfo[] {
    return listYokerunWorktrees(this.workspaceRoot);
  }

  diffWorktree(worktreeId: string): string {
    return diffYokerunWorktree(this.workspaceRoot, worktreeId);
  }

  applyWorktree(worktreeId: string) {
    return applyYokerunWorktree(this.workspaceRoot, worktreeId);
  }

  removeWorktree(worktreeId: string): boolean {
    return removeYokerunWorktree(this.workspaceRoot, worktreeId);
  }

  async dispose(): Promise<void> {
    for (const ctrl of this.activeAbortControllers.values()) {
      ctrl.abort(new Error("Runtime disposed"));
    }
    this.activeAbortControllers.clear();
    await this.sandboxRouter.destroyAll();
  }
}
