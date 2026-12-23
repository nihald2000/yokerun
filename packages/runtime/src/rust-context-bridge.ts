import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  planContextBudget,
  type ContextPlannerFn,
  type ContextPlanRequest,
  type ContextPlanResponse,
} from "@yokerun/core";

export function resolveRustSandboxdBinary(workspaceRoot?: string): string | null {
  const ext = process.platform === "win32" ? ".exe" : "";
  const candidates = [
    process.env.YOKERUN_SANDBOXD_BIN?.trim(),
    workspaceRoot
      ? path.join(workspaceRoot, "crates", "yokerun-sandboxd", "target", "release", `yokerun-sandboxd${ext}`)
      : undefined,
    workspaceRoot
      ? path.join(workspaceRoot, "crates", "yokerun-sandboxd", "target", "debug", `yokerun-sandboxd${ext}`)
      : undefined,
    path.resolve(process.cwd(), "crates", "yokerun-sandboxd", "target", "release", `yokerun-sandboxd${ext}`),
    path.resolve(process.cwd(), "crates", "yokerun-sandboxd", "target", "debug", `yokerun-sandboxd${ext}`),
  ].filter((p): p is string => Boolean(p));

  for (const bin of candidates) {
    try {
      if (fs.existsSync(bin) && fs.statSync(bin).isFile()) {
        return bin;
      }
    } catch {
      // ignore inaccessible candidate
    }
  }
  return null;
}

/**
 * Executes the native Rust `yokerun-sandboxd context-plan` engine when the binary
 * is available, falling back transparently to the 1:1 TypeScript implementation.
 */
export function runRustContextPlan(
  req: ContextPlanRequest,
  workspaceRoot?: string
): { plan: ContextPlanResponse; engine: "rust" | "typescript" } {
  const bin = resolveRustSandboxdBinary(workspaceRoot);
  if (bin) {
    try {
      const stdout = execFileSync(bin, ["context-plan"], {
        input: JSON.stringify(req),
        encoding: "utf8",
        timeout: 1500,
        maxBuffer: 2 * 1024 * 1024,
        stdio: ["pipe", "pipe", "pipe"],
      });
      const parsed = JSON.parse(stdout) as ContextPlanResponse;
      if (parsed && typeof parsed.workingWindow === "number") {
        return { plan: parsed, engine: "rust" };
      }
    } catch {
      // Fall back cleanly to deterministic TS implementation
    }
  }
  return { plan: planContextBudget(req), engine: "typescript" };
}

export function createRustBackedContextPlanner(workspaceRoot?: string): ContextPlannerFn {
  return (req: ContextPlanRequest) => runRustContextPlan(req, workspaceRoot).plan;
}
