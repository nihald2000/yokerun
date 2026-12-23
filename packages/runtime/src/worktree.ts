import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface WorktreeInfo {
  id: string;
  branch: string;
  path: string;
  head?: string;
}

function isGitRepo(cwd: string): boolean {
  try {
    execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

export function createIsolatedWorktree(workspaceRoot: string, label?: string): WorktreeInfo {
  if (!isGitRepo(workspaceRoot)) {
    throw new Error("--worktree requires a git repository with at least one commit.");
  }
  const safeLabel = (label ?? "run").replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 24) || "run";
  const id = `${safeLabel}-${crypto.randomUUID().slice(0, 6)}`;
  const branch = `yokerun/wt-${id}`;
  const wtRoot = path.join(workspaceRoot, ".yokerun", "worktrees");
  const wtPath = path.join(wtRoot, id);
  fs.mkdirSync(wtRoot, { recursive: true });

  execFileSync("git", ["worktree", "add", "-b", branch, wtPath, "HEAD"], {
    cwd: workspaceRoot,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const head = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: wtPath,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();

  return { id, branch, path: wtPath, head };
}

export function listYokerunWorktrees(workspaceRoot: string): WorktreeInfo[] {
  if (!isGitRepo(workspaceRoot)) return [];
  const raw = execFileSync("git", ["worktree", "list", "--porcelain"], {
    cwd: workspaceRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  const wtRoot = path.resolve(workspaceRoot, ".yokerun", "worktrees");
  const entries: WorktreeInfo[] = [];
  let curPath = "";
  let curHead = "";
  let curBranch = "";

  const flush = () => {
    if (curPath && path.resolve(curPath).startsWith(wtRoot)) {
      entries.push({
        id: path.basename(curPath),
        path: curPath,
        branch: curBranch.replace(/^refs\/heads\//, ""),
        head: curHead || undefined,
      });
    }
    curPath = "";
    curHead = "";
    curBranch = "";
  };

  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) {
      flush();
      continue;
    }
    if (trimmed.startsWith("worktree ")) curPath = trimmed.slice(9).trim();
    else if (trimmed.startsWith("HEAD ")) curHead = trimmed.slice(5).trim();
    else if (trimmed.startsWith("branch ")) curBranch = trimmed.slice(7).trim();
  }
  flush();
  return entries;
}

export function diffYokerunWorktree(workspaceRoot: string, worktreeId: string): string {
  const wtPath = path.join(workspaceRoot, ".yokerun", "worktrees", worktreeId);
  if (!fs.existsSync(wtPath)) {
    throw new Error(`Worktree not found: ${worktreeId}`);
  }
  return execFileSync("git", ["diff", "HEAD"], {
    cwd: wtPath,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
}

export function applyYokerunWorktree(workspaceRoot: string, worktreeId: string): { applied: boolean; bytes: number } {
  const patch = diffYokerunWorktree(workspaceRoot, worktreeId);
  if (!patch.trim()) {
    return { applied: false, bytes: 0 };
  }
  execFileSync("git", ["apply", "--whitespace=nowarn"], {
    cwd: workspaceRoot,
    input: patch,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  });
  return { applied: true, bytes: Buffer.byteLength(patch, "utf8") };
}

export function removeYokerunWorktree(workspaceRoot: string, worktreeId: string): boolean {
  const wtPath = path.join(workspaceRoot, ".yokerun", "worktrees", worktreeId);
  const found = listYokerunWorktrees(workspaceRoot).find((w) => w.id === worktreeId);
  if (!fs.existsSync(wtPath) && !found) return false;
  try {
    execFileSync("git", ["worktree", "remove", "--force", wtPath], {
      cwd: workspaceRoot,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    fs.rmSync(wtPath, { recursive: true, force: true });
    execFileSync("git", ["worktree", "prune"], { cwd: workspaceRoot, stdio: ["ignore", "ignore", "ignore"] });
  }
  if (found?.branch) {
    try {
      execFileSync("git", ["branch", "-D", found.branch], {
        cwd: workspaceRoot,
        stdio: ["ignore", "ignore", "ignore"],
      });
    } catch {
      // branch may already be removed
    }
  }
  return true;
}
