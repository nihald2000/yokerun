import { execSync } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import type {
  CheckpointInfo,
  ConfirmationPolicy,
  Message,
  YokerunEvent,
  PermissionReply,
  PermissionRequest,
  RunMode,
  RunPhase,
  RunRecord,
  RunStatus,
  Session,
} from "@yokerun/sdk";
import {
  applyPermissionDecisionToState,
  applyQuestionAnswerToState,
  compileSandboxPolicy,
  createInitialRunState,
  getActiveSandboxDaemon,
  InProcessEventBus,
  LayeredContextManager,
  LocalSandboxProvider,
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
  type RunState,
  type SandboxHandle,
} from "@yokerun/core";
import {
  loadYokerunConfig,
  resolveDataDir,
  type YokerunConfig,
} from "./config.ts";
import { createCliProviderAdapter } from "./provider.ts";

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
  sandbox?: "local" | "srt-local" | "docker" | "modal";
  budgetUsd?: number;
  maxIterations?: number;
  confirmationPolicy?: ConfirmationPolicy;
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
 * Replaces the 176KB HTTP/SSE multi-tenant server monolith with direct
 * in-process wiring of AgentEngine, LocalStateStore, InProcessEventBus,
 * RiskPolicyGate, StandardToolRouter, and LocalSandboxProvider.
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

  private sandboxProvider = new LocalSandboxProvider();
  private activeSandboxes = new Map<string, SandboxHandle>();
  private activeAbortControllers = new Map<string, AbortController>();

  constructor(opts: YokerunRuntimeOptions = {}) {
    this.workspaceRoot = path.resolve(opts.workspaceRoot ?? process.cwd());
    this.config = loadYokerunConfig(this.workspaceRoot, opts.configOverrides);
    this.dataDir = resolveDataDir(this.workspaceRoot, opts.dataDir ?? this.config.dataDir);

    this.stateStore = new LocalStateStore({ dataDir: this.dataDir });
    this.eventBus = new InProcessEventBus();
    this.checkpointManager = new SessionCheckpointManager(this.stateStore);
    this.contextManager = new LayeredContextManager({
      workspaceRoot: this.workspaceRoot,
    });
    this.policyGate = new RiskPolicyGate({
      osEnforcedSandbox: this.config.sandbox === "docker" || this.config.sandbox === "modal",
      defaultConfirmationPolicy: this.config.confirmationPolicy,
    });
    this.toolRouter = new StandardToolRouter({
      workspaceRoot: this.workspaceRoot,
      dataDir: this.dataDir,
      sandboxEnabled: true,
      ensureSandbox: (state) => this.ensureSandbox(state),
      requestSandbox: (handleId, method, reqPath, body) =>
        this.requestSandbox(handleId, method, reqPath, body),
    });
    this.provider =
      opts.provider ??
      createCliProviderAdapter({
        config: this.config,
        mock: opts.mock,
      });
  }

  private async ensureSandbox(state: RunState): Promise<{ id: string; workspacePath: string }> {
    const existingId = state.sandboxHandleId;
    if (existingId && this.activeSandboxes.has(existingId)) {
      return { id: existingId, workspacePath: this.workspaceRoot };
    }
    const handle = await this.sandboxProvider.create({
      runId: state.runId,
      sessionId: state.sessionId,
      tenantId: LOCAL_TENANT_ID,
      workspace: { kind: "local", hostPath: this.workspaceRoot, path: this.workspaceRoot },
      policy: compileSandboxPolicy({
        runId: state.runId,
        workspacePath: this.workspaceRoot,
      }),
    });
    this.activeSandboxes.set(handle.id, handle);
    return { id: handle.id, workspacePath: this.workspaceRoot };
  }

  private async requestSandbox(
    handleId: string,
    method: string,
    reqPath: string,
    body?: Record<string, unknown>
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const daemon = getActiveSandboxDaemon(handleId);
    if (!daemon) {
      return { status: 404, body: { error: `Sandbox not found: ${handleId}` } };
    }
    const headers: Record<string, string | undefined> = daemon.config.sessionKey
      ? { "x-session-key": daemon.config.sessionKey }
      : {};
    return daemon.handleRequest(method, reqPath, headers, body);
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
      deferSandbox: () => true,
      requestSandbox: (handleId, method, reqPath, body) =>
        this.requestSandbox(handleId, method, reqPath, body),
      signalFor: (runId) => this.activeAbortControllers.get(runId)?.signal,
      onTextDelta: (_tenantId, _sessionId, _messageId, delta) => {
        opts?.onTextDelta?.(delta);
      },
      onReasoningDelta: (_tenantId, _sessionId, _messageId, delta) => {
        opts?.onReasoningDelta?.(delta);
      },
      onCreateCheckpoint: async (state, message, automatic) => {
        return this.createGitCheckpoint(state.sessionId, message, automatic);
      },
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
            // Non-interactive caller without handler: fail closed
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

  listSandboxes(): Array<{ id: string; provider: string; sessionId: string }> {
    return Array.from(this.activeSandboxes.values()).map((h) => ({
      id: h.id,
      provider: h.providerId,
      sessionId: h.sessionId,
    }));
  }

  async execInSandbox(sandboxId: string, command: string) {
    return this.requestSandbox(sandboxId, "POST", "/exec", { command });
  }

  async destroySandbox(sandboxId: string): Promise<boolean> {
    const handle = this.activeSandboxes.get(sandboxId);
    if (!handle) return false;
    await this.sandboxProvider.destroy(handle);
    this.activeSandboxes.delete(sandboxId);
    return true;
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

  async dispose(): Promise<void> {
    for (const ctrl of this.activeAbortControllers.values()) {
      ctrl.abort(new Error("Runtime disposed"));
    }
    this.activeAbortControllers.clear();
    for (const handle of this.activeSandboxes.values()) {
      try {
        await this.sandboxProvider.destroy(handle);
      } catch {
        // Best-effort cleanup
      }
    }
    this.activeSandboxes.clear();
  }
}
