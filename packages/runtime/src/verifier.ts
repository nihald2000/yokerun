import { execSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  condenseVerificationFailure,
  detectTestTamperingInDiff,
  resolveVerificationRecipe,
  type ReviewerResult,
  type VerificationCheckResult,
  type VerificationResult,
} from "@yokerun/core";

export interface VerifyConfig {
  commands?: string[];
  timeoutMs?: number;
}

export interface VerificationPlan {
  commands: Array<{
    name: string;
    command: string;
    timeoutSec: number;
    expectedExitCode?: number;
  }>;
}

/**
 * Loads `.yokerun/verify.json` if present, otherwise auto-detects verification
 * commands via `@yokerun/core` (`package.json`, `Cargo.toml`, `pyproject.toml`, `Makefile`).
 */
export function loadVerificationPlan(workspaceRoot: string): VerificationPlan {
  const verifyFile = path.join(workspaceRoot, ".yokerun", "verify.json");
  if (fs.existsSync(verifyFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(verifyFile, "utf8")) as Partial<VerifyConfig>;
      if (Array.isArray(parsed.commands) && parsed.commands.length > 0) {
        return {
          commands: parsed.commands.map((command, idx) => ({
            name: `verify-${idx + 1}`,
            command: String(command),
            timeoutSec: parsed.timeoutMs ? Math.max(5, Math.ceil(parsed.timeoutMs / 1000)) : 120,
            expectedExitCode: 0,
          })),
        };
      }
    } catch {
      // Fall through to auto-detection if verify.json is malformed.
    }
  }

  const recipe = resolveVerificationRecipe(workspaceRoot);
  return {
    commands: recipe.checks.map((c) => ({
      name: c.name,
      command: c.command,
      timeoutSec: c.timeoutSec ?? 120,
      expectedExitCode: c.expectedExitCode ?? 0,
    })),
  };
}

function normalizePlan(workspaceRoot: string, override?: VerifyConfig | VerificationPlan): VerificationPlan {
  if (!override || !Array.isArray(override.commands) || override.commands.length === 0) {
    return loadVerificationPlan(workspaceRoot);
  }
  const first = override.commands[0];
  if (typeof first === "string") {
    const cfg = override as VerifyConfig;
    const timeoutSec = cfg.timeoutMs ? Math.max(5, Math.ceil(cfg.timeoutMs / 1000)) : 120;
    return {
      commands: (cfg.commands ?? []).map((command, idx) => ({
        name: `verify-${idx + 1}`,
        command,
        timeoutSec,
        expectedExitCode: 0,
      })),
    };
  }
  return override as VerificationPlan;
}

export function runWorkspaceVerification(
  workspaceRoot: string,
  override?: VerifyConfig | VerificationPlan
): VerificationResult {
  const plan = normalizePlan(workspaceRoot, override);
  if (plan.commands.length === 0) {
    return {
      passed: true,
      signature: "no-verification-commands",
      condensedError: "",
      results: [],
    };
  }

  const results: VerificationCheckResult[] = [];
  for (const check of plan.commands) {
    const start = Date.now();
    const res = spawnSync(check.command, {
      cwd: workspaceRoot,
      shell: true,
      encoding: "utf8",
      timeout: Math.max(1000, check.timeoutSec * 1000),
      maxBuffer: 8 * 1024 * 1024,
    });
    const durationMs = Date.now() - start;
    const exitCode = typeof res.status === "number" ? res.status : 1;
    const expected = check.expectedExitCode ?? 0;
    const combinedOutput = [res.stdout ?? "", res.stderr ?? ""]
      .filter(Boolean)
      .join("\n")
      .trim();
    const passed = !res.error && exitCode === expected;
    results.push({
      name: check.name,
      command: check.command,
      passed,
      exitCode,
      output: res.error ? `${combinedOutput}\n${res.error.message}`.trim() : combinedOutput,
      durationMs,
    });
  }

  const allPassed = results.every((r) => r.passed);
  if (allPassed) {
    return {
      passed: true,
      signature: "passed",
      condensedError: "",
      results,
    };
  }

  const condensed = condenseVerificationFailure(results);
  return {
    passed: false,
    signature: condensed.signature,
    condensedError: condensed.condensedError,
    results,
  };
}

/**
 * Inspects `git diff HEAD` in the workspace for test tampering (weakened assertions,
 * skipped tests, or edits to `.yokerun/verify.json` / `.github/workflows/**`).
 */
export function runWorkspaceReviewer(workspaceRoot: string): ReviewerResult {
  let diffText = "";
  try {
    diffText = execSync("git diff HEAD", {
      cwd: workspaceRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 8 * 1024 * 1024,
    });
  } catch {
    return { verdict: "pass", issues: [], tamperingDetected: false };
  }

  const tamper = detectTestTamperingInDiff(diffText);
  if (tamper.tamperingDetected) {
    return {
      verdict: "fail",
      issues: tamper.issues,
      tamperingDetected: true,
    };
  }

  return {
    verdict: "pass",
    issues: [],
    tamperingDetected: false,
  };
}
