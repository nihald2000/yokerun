import { spawnSync } from "node:child_process";

export type LifecycleHookEvent = "PreToolUse" | "PostToolUse" | "PreVerify" | "OnComplete";

export interface HookRule {
  command: string;
  matchTool?: string;
  timeoutMs?: number;
  blockOnFail?: boolean;
}

export type LifecycleHooksConfig = Partial<Record<LifecycleHookEvent, HookRule[]>>;

export interface HookExecutionResult {
  event: LifecycleHookEvent;
  command: string;
  passed: boolean;
  blocked: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
}

export function runLifecycleHooks(
  hooksConfig: LifecycleHooksConfig | undefined,
  event: LifecycleHookEvent,
  workspaceRoot: string,
  payload: Record<string, unknown> = {}
): { blocked: boolean; blockReason?: string; results: HookExecutionResult[] } {
  const rules = hooksConfig?.[event] ?? [];
  if (rules.length === 0) {
    return { blocked: false, results: [] };
  }

  const toolName = typeof payload.toolName === "string" ? payload.toolName : "";
  const results: HookExecutionResult[] = [];
  const serialized = JSON.stringify({ event, ...payload });

  for (const rule of rules) {
    if (rule.matchTool && toolName && !new RegExp(rule.matchTool).test(toolName)) {
      continue;
    }
    const res = spawnSync(rule.command, {
      cwd: workspaceRoot,
      shell: true,
      encoding: "utf8",
      input: serialized,
      timeout: Math.max(1000, rule.timeoutMs ?? 30_000),
      maxBuffer: 4 * 1024 * 1024,
      env: {
        ...process.env,
        YOKERUN_HOOK_EVENT: event,
        YOKERUN_HOOK_TOOL: toolName,
        YOKERUN_HOOK_PAYLOAD: serialized.slice(0, 8192),
      },
    });
    const exitCode = typeof res.status === "number" ? res.status : 1;
    const passed = !res.error && exitCode === 0;
    const blocked = !passed && Boolean(rule.blockOnFail ?? event === "PreToolUse");
    const stderr = (res.stderr ?? res.error?.message ?? "").trim();
    const stdout = (res.stdout ?? "").trim();

    results.push({
      event,
      command: rule.command,
      passed,
      blocked,
      exitCode,
      stdout,
      stderr,
    });

    if (blocked) {
      return {
        blocked: true,
        blockReason: stderr || stdout || `Hook failed (${event}: ${rule.command}, exit ${exitCode})`,
        results,
      };
    }
  }

  return { blocked: false, results };
}
