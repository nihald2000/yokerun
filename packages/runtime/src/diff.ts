import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export interface DiffFileStat {
  path: string;
  status: string;
}

export interface WorkspaceDiffResult {
  isGitRepo: boolean;
  files: DiffFileStat[];
  patch: string;
}

function isInsideWorkspace(workspaceRoot: string, targetPath: string): boolean {
  const root = path.resolve(workspaceRoot);
  const resolved = path.resolve(workspaceRoot, targetPath);
  return resolved === root || resolved.startsWith(root + path.sep);
}

export function getWorkspaceDiff(workspaceRoot: string, filePath?: string): WorkspaceDiffResult {
  try {
    execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd: workspaceRoot,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return { isGitRepo: false, files: [], patch: "" };
  }

  const statusArgs = ["status", "--porcelain"];
  if (filePath) statusArgs.push("--", filePath);
  const statusOut = execFileSync("git", statusArgs, {
    cwd: workspaceRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });

  const files: DiffFileStat[] = statusOut
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((line) => ({
      status: line.slice(0, 2).trim() || "M",
      path: line.slice(3).trim(),
    }));

  const diffArgs = ["diff", "HEAD"];
  if (filePath) diffArgs.push("--", filePath);
  let patch = "";
  try {
    patch = execFileSync("git", diffArgs, {
      cwd: workspaceRoot,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    patch = "";
  }

  return { isGitRepo: true, files, patch };
}

export function revertWorkspaceFile(
  workspaceRoot: string,
  filePath: string
): { reverted: boolean; action: "git-checkout" | "removed-untracked" } {
  if (!filePath || !isInsideWorkspace(workspaceRoot, filePath)) {
    throw new Error(`Invalid file path outside workspace: ${filePath}`);
  }
  const abs = path.resolve(workspaceRoot, filePath);
  // Check if file is tracked in HEAD
  try {
    execFileSync("git", ["cat-file", "-e", `HEAD:${filePath}`], {
      cwd: workspaceRoot,
      stdio: ["ignore", "ignore", "ignore"],
    });
    execFileSync("git", ["checkout", "HEAD", "--", filePath], {
      cwd: workspaceRoot,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { reverted: true, action: "git-checkout" };
  } catch {
    if (fs.existsSync(abs)) {
      fs.rmSync(abs, { recursive: true, force: true });
      return { reverted: true, action: "removed-untracked" };
    }
    throw new Error(`File not found in HEAD or working tree: ${filePath}`);
  }
}
