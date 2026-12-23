/**
 * Dynamic, window-proportional context budgeting and tool-output pruning planner.
 * Mirrors `crates/yokerun-sandboxd/src/context_engine.rs` 1:1 so the native Rust
 * engine and the pure-TypeScript fallback produce identical results across
 * 32k, 128k, 200k, 400k, 1M, and 2M+ context windows without hardcoding input caps.
 */

export const DEFAULT_RESERVE_SHARE = 0.15;
export const DEFAULT_PRUNE_PROTECT_SHARE = 0.2;
export const DEFAULT_PRUNE_MIN_RECLAIM_SHARE = 0.05;
export const DEFAULT_KEEP_RECENT_SHARE = 0.2;
export const DEFAULT_PRECOMPUTE_TRIGGER_RATIO = 0.85;

export const DEFAULT_PROTECTED_TOOLS: readonly string[] = [
  "write_file",
  "edit",
  "apply_patch",
  "verify",
  "skill",
  "todo_write",
  "update_plan",
  "browser_check_def",
] as const;

export interface ModelContextLimits {
  contextWindow: number;
  inputLimit?: number;
  workingCap?: number;
}

export interface ContextBudgetOptions {
  reserveShare?: number;
  bufferTokens?: number;
  bufferPercent?: number;
  pruneProtectShare?: number;
  pruneMinReclaimShare?: number;
  keepRecentShare?: number;
  protectedTools?: string[];
  forcePreCompaction?: boolean;
}

export interface ToolOutputBudgetItem {
  callId: string;
  tool: string;
  tokens: number;
  isError?: boolean;
  alreadyCleared?: boolean;
}

export interface ContextPlanRequest {
  limits: ModelContextLimits;
  options?: ContextBudgetOptions;
  measuredAnchorTokens?: number;
  unmeasuredDeltaTokens?: number;
  toolOutputs?: ToolOutputBudgetItem[];
}

export interface ContextPlanResponse {
  workingWindow: number;
  reserveTokens: number;
  compactionCeiling: number;
  precomputeTrigger: number;
  keepRecentTokens: number;
  pruneProtectBudget: number;
  pruneMinReclaim: number;
  anchoredTokens: number;
  shouldPrecompute: boolean;
  shouldCompact: boolean;
  pruneApplied: boolean;
  reclaimedTokens: number;
  pruneCallIds: string[];
}

export type ContextPlannerFn = (req: ContextPlanRequest) => ContextPlanResponse;

export function parseBufferSetting(buffer?: number | string): {
  bufferTokens?: number;
  bufferPercent?: number;
} {
  if (typeof buffer === "number" && Number.isFinite(buffer) && buffer > 0) {
    return { bufferTokens: Math.floor(buffer) };
  }
  if (typeof buffer === "string") {
    const trimmed = buffer.trim();
    if (trimmed.endsWith("%")) {
      const pct = Number.parseFloat(trimmed.slice(0, -1));
      if (Number.isFinite(pct) && pct > 0 && pct < 95) {
        return { bufferPercent: pct };
      }
    } else {
      const num = Number.parseFloat(trimmed);
      if (Number.isFinite(num) && num > 0) {
        return { bufferTokens: Math.floor(num) };
      }
    }
  }
  return {};
}

export function resolveWorkingWindow(limits: ModelContextLimits): number {
  const candidates = [limits.contextWindow, limits.inputLimit, limits.workingCap].filter(
    (v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0
  );
  if (candidates.length === 0) return 0;
  return Math.floor(Math.min(...candidates));
}

export function computeCeiling(
  workingWindow: number,
  opts: ContextBudgetOptions = {}
): { reserveTokens: number; compactionCeiling: number } {
  if (workingWindow <= 0) {
    return { reserveTokens: 0, compactionCeiling: 0 };
  }

  let explicitBuffer: number | undefined;
  if (
    typeof opts.bufferPercent === "number" &&
    Number.isFinite(opts.bufferPercent) &&
    opts.bufferPercent > 0 &&
    opts.bufferPercent < 95
  ) {
    explicitBuffer = Math.round((workingWindow * opts.bufferPercent) / 100);
  } else if (
    typeof opts.bufferTokens === "number" &&
    Number.isFinite(opts.bufferTokens) &&
    opts.bufferTokens > 0
  ) {
    explicitBuffer = Math.floor(opts.bufferTokens);
  }

  if (explicitBuffer !== undefined && explicitBuffer > 0 && explicitBuffer < workingWindow) {
    return {
      reserveTokens: explicitBuffer,
      compactionCeiling: workingWindow - explicitBuffer,
    };
  }

  const share =
    typeof opts.reserveShare === "number" &&
    Number.isFinite(opts.reserveShare) &&
    opts.reserveShare > 0.01 &&
    opts.reserveShare < 0.75
      ? opts.reserveShare
      : DEFAULT_RESERVE_SHARE;
  const proportional = Math.floor(workingWindow * share);
  const reserveTokens = Math.min(Math.max(1, proportional), Math.max(0, workingWindow - 1));
  return {
    reserveTokens,
    compactionCeiling: Math.max(0, workingWindow - reserveTokens),
  };
}

export function planContextBudget(req: ContextPlanRequest): ContextPlanResponse {
  const opts = req.options ?? {};
  const workingWindow = resolveWorkingWindow(req.limits);
  const { reserveTokens, compactionCeiling } = computeCeiling(workingWindow, opts);

  const precomputeTrigger = Math.floor(compactionCeiling * DEFAULT_PRECOMPUTE_TRIGGER_RATIO);
  const keepRecentShare =
    typeof opts.keepRecentShare === "number" &&
    Number.isFinite(opts.keepRecentShare) &&
    opts.keepRecentShare > 0.05 &&
    opts.keepRecentShare <= 0.45
      ? opts.keepRecentShare
      : DEFAULT_KEEP_RECENT_SHARE;
  const keepRecentTokens = Math.floor(workingWindow * keepRecentShare);

  const protectShare =
    typeof opts.pruneProtectShare === "number" &&
    Number.isFinite(opts.pruneProtectShare) &&
    opts.pruneProtectShare > 0.02 &&
    opts.pruneProtectShare <= 0.6
      ? opts.pruneProtectShare
      : DEFAULT_PRUNE_PROTECT_SHARE;
  const minReclaimShare =
    typeof opts.pruneMinReclaimShare === "number" &&
    Number.isFinite(opts.pruneMinReclaimShare) &&
    opts.pruneMinReclaimShare >= 0 &&
    opts.pruneMinReclaimShare <= 0.5
      ? opts.pruneMinReclaimShare
      : DEFAULT_PRUNE_MIN_RECLAIM_SHARE;

  const pruneProtectBudget = Math.floor(workingWindow * protectShare);
  const protectedClassBudget = pruneProtectBudget * 2;
  const pruneMinReclaim = Math.floor(workingWindow * minReclaimShare);

  const protectedSet = new Set<string>(DEFAULT_PROTECTED_TOOLS);
  for (const extra of opts.protectedTools ?? []) {
    protectedSet.add(extra);
  }

  let seenTokens = 0;
  let recentErrorsKept = 0;
  const candidates: Array<{ callId: string; tokens: number }> = [];
  let candidateTokens = 0;
  const items = req.toolOutputs ?? [];

  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (item.alreadyCleared || item.tokens <= 0) continue;

    const isProtectedTool = protectedSet.has(item.tool);
    const protectLimit = isProtectedTool ? protectedClassBudget : pruneProtectBudget;

    if (item.isError && recentErrorsKept < 3) {
      recentErrorsKept += 1;
      seenTokens += item.tokens;
      continue;
    }

    if (seenTokens < protectLimit) {
      seenTokens += item.tokens;
      continue;
    }

    candidates.push({ callId: item.callId, tokens: item.tokens });
    candidateTokens += item.tokens;
  }

  const pruneApplied =
    candidates.length > 0 &&
    (Boolean(opts.forcePreCompaction) || candidateTokens >= pruneMinReclaim);

  const pruneCallIds = pruneApplied ? candidates.reverse().map((c) => c.callId) : [];
  const reclaimedTokens = pruneApplied ? candidateTokens : 0;

  const rawAnchored = Math.max(0, req.measuredAnchorTokens ?? 0) + Math.max(0, req.unmeasuredDeltaTokens ?? 0);
  const anchoredTokens = Math.max(0, rawAnchored - reclaimedTokens);

  const shouldCompact = workingWindow > 0 && anchoredTokens >= compactionCeiling;
  const shouldPrecompute = workingWindow > 0 && !shouldCompact && anchoredTokens >= precomputeTrigger;

  return {
    workingWindow,
    reserveTokens,
    compactionCeiling,
    precomputeTrigger,
    keepRecentTokens,
    pruneProtectBudget,
    pruneMinReclaim,
    anchoredTokens,
    shouldPrecompute,
    shouldCompact,
    pruneApplied,
    reclaimedTokens,
    pruneCallIds,
  };
}
