import type {
  CheckpointInfo,
  ConfirmationPolicy,
  FeatureItem,
  Message,
  YokerunEvent,
  PermissionReply,
  PermissionRequest,
  PlanData,
  RiskLevel,
  RunMode,
  RunPhase,
  RunRecord,
  Session,
  TodoItem,
  TokenUsage,
  ToolInfo,
} from "@yokerun/sdk";

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export interface BudgetState {
  maxIterations: number;
  maxTaskIterations?: number;
  maxRunDurationSec: number;
  maxOutputTokensPerCall: number;
  maxCostPerRun?: number;
  maxCostPerTask?: number;
  maxCommandSec: number;
  warnedResources: string[];
  extensionsCount: number;
}

export interface InFlightToolCall {
  callId: string;
  tool: string;
  input: unknown;
  idempotent: boolean;
  startedAt: number;
  partialOutput?: string;
}

export interface PendingQuestion {
  questionId: string;
  question: string;
  options?: string[];
  callId: string;
  askedAt: number;
  answeredAt?: number;
  answer?: string;
}

export interface StepCheckpoint {
  runId: string;
  sessionId: string;
  tenantId: string;
  stepIndex: number;
  state: RunState;
  transcriptCursor: number;
  usage: TokenUsage;
  cost: number;
  pendingApproval: PermissionRequest | null;
  pendingQuestion?: PendingQuestion | null;
  sandboxHandleId: string | null;
  lastCheckpointSha: string | null;
  inFlightToolCalls: InFlightToolCall[];
  completedToolCallIds: string[];
  savedAt: number;
}

export interface VerifyFailureRecord {
  iteration: number;
  signature: string;
  condensedError: string;
  failedCommands: string[];
  /** Full bounded output, read on demand through `unfold_attempt`. */
  detail?: string;
}

export interface RunState {
  runId: string;
  jobId?: string;
  sessionId: string;
  tenantId: string;
  agent: string;
  model: string;
  runtime?: string;
  mode: RunMode;
  phase: RunPhase;
  iteration: number;
  taskIteration: number;
  transcriptCursor: number;
  budgets: BudgetState;
  usage: TokenUsage;
  cost: number;
  plan: PlanData | null;
  todos: TodoItem[];
  features: FeatureItem[];
  featureId: string | null;
  pendingApproval: PermissionRequest | null;
  pendingQuestion?: PendingQuestion | null;
  questionsAsked?: number;
  lastCheckpoint: string | null;
  sandboxHandleId: string | null;
  sandboxSnapshotId?: string | null;
  inFlightToolCalls: InFlightToolCall[];
  completedToolCalls: Record<string, { output: unknown; error?: string; state: "completed" | "error" | "interrupted" }>;
  verifyFailures: VerifyFailureRecord[];
  malformedCallStreak: number;
  compactionStreak: number;
  stuckWarningsIssued: number;
  tainted: boolean;
  taintSources: string[];
  preTaintAllowedDomains: string[];
  startedAt: number;
  updatedAt: number;
  completedAt?: number;
  pauseReason?: string;
  error?: string;
  assistantMessageId?: string;
  attachmentIds?: string[];
  unattended?: boolean;
  onConfirm?: "deny" | "pause";
  confirmationPolicy?: ConfirmationPolicy;
  toolsDisabled?: boolean;
  verificationPassed?: boolean;
  changedFiles?: string[];
  previewUrl?: string;
  browserChecks?: BrowserCheck[];
  browserChecksHistory?: BrowserCheck[];
  browserCheckAttempts?: Record<string, number>;
  browserCheckTampering?: string[];
  takeoverPreviousPauseReason?: string;
  sandboxNotice?: string;
  initialPrompt?: string;
  webTools?: boolean;
  loadedGroups?: string[];
  workspaceOutlinePending?: boolean;
  lastInputTokens?: number;
  modelCalls?: number;
  toolCalls?: number;
  inputTokensThisRun?: number;
  budgetPauseRequested?: boolean;
  takeoverRequested?: boolean;
  takeover?: { reason: string; instructions?: string; requestedBy: "agent" | "user"; requestedAt: number };
}

export type BrowserCheckTarget = {
  role?: string;
  name?: string;
  label?: string;
  text?: string;
  css?: string;
  exact?: boolean;
};

export type BrowserCheckStep =
  | { goto: string }
  | { click: BrowserCheckTarget | string }
  | { fill: BrowserCheckTarget | string; value: string }
  | { press: string }
  | { expectText: BrowserCheckTarget | string; equals?: string; contains?: string; matches?: string }
  | { expectVisible: BrowserCheckTarget | string; timeoutMs?: number }
  | { expectHidden: BrowserCheckTarget | string; timeoutMs?: number }
  | { expectUrl: string }
  | { wait: number }
  | { waitMs: number };

export interface BrowserCheck {
  name: string;
  port?: number;
  steps: BrowserCheckStep[];
  failOnConsoleErrors?: boolean;
  createdAt: number;
}

export interface ProviderToolCall {
  id?: string;
  name: string;
  arguments: string | Record<string, unknown>;
  risk?: RiskLevel;
}

export interface ProviderTurnRequest {
  runId: string;
  sessionId: string;
  /** Tenant scope for resolving tenant-owned provider credentials. */
  tenantId?: string;
  model: string;
  systemPrompt: string;
  /** Per-turn context kept out of the cacheable prefix. */
  volatileContext?: string;
  messages: Message[];
  tools: Array<{
    name: string;
    description: string;
    parameters: Record<string, unknown>;
    masked?: boolean;
  }>;
  maxOutputTokens?: number;
  signal?: AbortSignal;
  onDelta?: (delta: { text?: string; reasoning?: string; activity?: boolean }) => void;
}

export interface ProviderTurnResponse {
  text: string;
  reasoning?: string;
  toolCalls: ProviderToolCall[];
  usage?: TokenUsage;
  cost?: number;
  modelUsed?: string;
  rawTextToolCall?: boolean;
}

export interface ProviderAdapter {
  generateTurn(req: ProviderTurnRequest): Promise<ProviderTurnResponse>;
}

export interface ToolExecutionContext {
  runId: string;
  sessionId: string;
  tenantId: string;
  workspaceRoot: string;
  sandboxHandleId?: string | null;
  requestSandbox?: (method: string, path: string, body?: Record<string, unknown>) => Promise<{ status: number; body: Record<string, unknown> }>;
  signal?: AbortSignal;
  state: RunState;
}

export interface ToolExecutionResult {
  output: unknown;
  error?: string;
  truncated?: boolean;
  spillPath?: string;
  untrusted?: boolean;
  provenance?: string;
  metadata?: Record<string, unknown>;
}

export interface RegisteredTool extends ToolInfo {
  parameters: Record<string, unknown>;
  idempotent?: boolean;
  requiresSandbox?: boolean;
  execute(input: Record<string, unknown>, ctx: ToolExecutionContext): Promise<ToolExecutionResult>;
}

export interface ToolRouter {
  listTools(state: RunState): RegisteredTool[];
  getTool(name: string): RegisteredTool | undefined;
  executeTool(
    callId: string,
    name: string,
    input: Record<string, unknown>,
    ctx: ToolExecutionContext
  ): Promise<ToolExecutionResult>;
}

export interface PolicyDecision {
  action: "allow" | "ask" | "deny";
  risk: RiskLevel;
  reason?: string;
  pattern?: string;
}

export interface PolicyGate {
  evaluateToolCall(
    tool: RegisteredTool,
    input: Record<string, unknown>,
    state: RunState
  ): Promise<PolicyDecision>;
  recordPermissionReply(
    request: PermissionRequest,
    reply: PermissionReply
  ): Promise<void>;
}

export interface ContextPrepareResult {
  systemPrompt: string;
  volatileContext?: string;
  messages: Message[];
  estimatedTokens: number;
  compacted?: boolean;
  hardReset?: boolean;
  recitationText?: string;
  events: YokerunEvent[];
}

export interface ContextManager {
  prepareTurnContext(state: RunState, messages: Message[]): Promise<ContextPrepareResult>;
  handleContextOverflow(state: RunState, messages: Message[], attempt: number): Promise<Message[]>;
}

export interface EventEnvelope {
  seq: number;
  sessionId: string;
  tenantId: string;
  event: YokerunEvent;
  createdAt: number;
}

export interface EventBus {
  /**
   * True when events can come from other processes. Those may arrive out of order, so consumers read missing
   * lower sequence numbers from the state store before delivering a newer event.
   */
  readonly distributed?: boolean;
  publish(envelope: EventEnvelope): void;
  subscribe(
    filter: { tenantId?: string; sessionId?: string },
    listener: (envelope: EventEnvelope) => void
  ): () => void;
}

export interface StateStore {
  getTenantSetting(tenantId: string, key: string): Promise<unknown | null>;
  setTenantSetting(tenantId: string, key: string, value: unknown): Promise<void>;
  deleteTenantSetting(tenantId: string, key: string): Promise<void>;

  getSession(tenantId: string, sessionId: string): Promise<Session | null>;
  saveSession(tenantId: string, session: Session): Promise<void>;
  listSessions(tenantId: string, limit?: number): Promise<Session[]>;
  deleteSession(tenantId: string, sessionId: string): Promise<void>;

  getMessages(tenantId: string, sessionId: string): Promise<{ messages: Message[]; lastSeq: number }>;
  saveMessage(tenantId: string, sessionId: string, message: Message): Promise<void>;
  replaceMessages(tenantId: string, sessionId: string, messages: Message[]): Promise<void>;

  appendEvent(tenantId: string, sessionId: string, event: YokerunEvent): Promise<EventEnvelope>;
  listEventsAfter(tenantId: string, afterSeq: number, sessionId?: string): Promise<EventEnvelope[]>;
  getLastSeq(tenantId: string, sessionId?: string): Promise<number>;

  saveStepCheckpoint(checkpoint: StepCheckpoint): Promise<void>;
  getStepCheckpoint(tenantId: string, runId: string): Promise<StepCheckpoint | null>;

  saveRun(tenantId: string, run: RunRecord): Promise<void>;
  getRun(tenantId: string, runId: string): Promise<RunRecord | null>;
  listRuns(tenantId: string): Promise<RunRecord[]>;

  savePermissionRequest(tenantId: string, request: PermissionRequest): Promise<void>;
  getPermissionRequest(tenantId: string, requestId: string): Promise<PermissionRequest | null>;
  listPermissionRequests(tenantId: string, sessionId?: string): Promise<PermissionRequest[]>;
  resolvePermissionRequest(
    tenantId: string,
    requestId: string,
    reply: PermissionReply
  ): Promise<PermissionRequest | null>;

  saveCheckpointInfo(tenantId: string, sessionId: string, checkpoint: CheckpointInfo): Promise<void>;
  listCheckpoints(tenantId: string, sessionId: string): Promise<CheckpointInfo[]>;

  saveSchedule(tenantId: string, schedule: import("@yokerun/sdk").ScheduleRecord): Promise<void>;
  getSchedule(tenantId: string, id: string): Promise<import("@yokerun/sdk").ScheduleRecord | null>;
  listSchedules(tenantId: string): Promise<import("@yokerun/sdk").ScheduleRecord[]>;
  deleteSchedule(tenantId: string, id: string): Promise<void>;
  /** Crosses tenants: only for admin callers. */
  listAllSchedules(): Promise<Array<import("@yokerun/sdk").ScheduleRecord & { tenantId: string }>>;
}

export interface VerificationCheckResult {
  name: string;
  command: string;
  passed: boolean;
  exitCode: number;
  output: string;
  durationMs?: number;
  screenshotJpegBase64?: string;
}

export interface VerificationResult {
  passed: boolean;
  signature: string;
  condensedError: string;
  results: VerificationCheckResult[];
}

export interface ReviewerResult {
  verdict: "pass" | "fail";
  issues: string[];
  tamperingDetected: boolean;
}

export interface EngineDeps {
  clock: Clock;
  stateStore: StateStore;
  eventBus: EventBus;
  provider: ProviderAdapter;
  toolRouter: ToolRouter;
  policyGate: PolicyGate;
  contextManager: ContextManager;
  workspaceRoot: string;
  resolveSessionWorkspace?: (tenantId: string, sessionId: string) => string;
  requestSandbox?: (handleId: string, method: string, path: string, body?: Record<string, unknown>) => Promise<{ status: number; body: Record<string, unknown> }>;
  onTextDelta?: (
    tenantId: string,
    sessionId: string,
    messageId: string,
    delta: string
  ) => void;
  onReasoningDelta?: (
    tenantId: string,
    sessionId: string,
    messageId: string,
    delta: string
  ) => void;
  onFlushDelta?: (sessionId: string) => Promise<void>;
  /** Returns the cancellation signal for a run so in-flight model and tool calls can be interrupted. */
  signalFor?: (runId: string) => AbortSignal | undefined;
  ensureSandbox?: (state: RunState) => Promise<{ id: string; workspacePath: string }>;
  /** When true, the sandbox boots before the first tool that needs it instead of at step start. */
  deferSandbox?: (state: RunState) => boolean;
  onPauseSandbox?: (state: RunState) => Promise<{ snapshotId?: string } | void>;
  onResumeSandbox?: (state: RunState) => Promise<{ sandboxHandleId: string }>;
  prepareAttachments?: (state: RunState, messages: Message[]) => Promise<Message[]>;
  onRunVerification?: (state: RunState) => Promise<VerificationResult>;
  onRunReviewer?: (state: RunState) => Promise<ReviewerResult>;
  onCreateCheckpoint?: (
    state: RunState,
    message: string,
    automatic: boolean
  ) => Promise<CheckpointInfo | null>;
  loadTakeoverRequest?: (state: RunState) => Promise<RunState["takeover"] | undefined>;
  setBrowserOwner?: (state: RunState, owner: "agent" | "human") => Promise<void>;
  takeTakeoverResumeMessage?: (state: RunState) => Promise<Message | undefined>;
}
