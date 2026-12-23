/**
 * Context folding and task-local skill pruning, after arXiv:2611.28244
 * ("Demystifying the Autoresearch Harness").
 *
 * Folding: every failed verification or review attempt stays addressable on RunState. The prompt
 * carries a one-line digest per attempt and the agent reads a full record with `unfold_attempt`.
 * Records live on RunState (not in memory) so they survive worker restarts and checkpoints.
 */
import type { VerifyFailureRecord } from "../agent/deps.ts";

export const MAX_ATTEMPT_DETAIL_CHARS = 12_000;
const DIGEST_CHARS = 160;

export function attemptId(record: Pick<VerifyFailureRecord, "iteration">): string {
  return `attempt-${record.iteration}`;
}

/** Bounded full record. Keeps the end of the output, where test and compiler errors usually are. */
export function buildAttemptDetail(
  results: Array<{ command: string; passed: boolean; exitCode: number; output: string }>
): string {
  const failed = results.filter((r) => !r.passed);
  if (failed.length === 0) return "";
  const perCommand = Math.floor(MAX_ATTEMPT_DETAIL_CHARS / failed.length);
  return failed
    .map((r) => {
      const header = `$ ${r.command} (exit ${r.exitCode})\n`;
      const room = Math.max(0, perCommand - header.length);
      const body = r.output.length > room ? `[earlier output trimmed]\n${r.output.slice(-room)}` : r.output;
      return header + body;
    })
    .join("\n\n");
}

export function renderAttemptDigests(records: VerifyFailureRecord[]): string | undefined {
  if (records.length === 0) return undefined;
  const lines = records.map((r) => {
    const digest = r.condensedError.replace(/\s+/g, " ").trim().slice(0, DIGEST_CHARS);
    return `- [${attemptId(r)}] FAIL (${r.failedCommands.join(", ")}): ${digest}`;
  });
  return `## Prior Attempts\nCall unfold_attempt with an attempt_id to read the full output.\n${lines.join("\n")}`;
}

export function unfoldAttempt(records: VerifyFailureRecord[], id: string): { attemptId: string; detail: string } | null {
  // Newest first: attempt numbers restart if the failure list is reset between features.
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i]!;
    if (attemptId(record) === id) return { attemptId: id, detail: record.detail || record.condensedError };
  }
  return null;
}

export interface TaskLocalSkill {
  id: string;
  title: string;
  rule: string;
  createdAtTurn: number;
  lastUsedAtTurn: number;
}

/**
 * Task-local lesson buffer that drops lessons unused for `unusedTtlTurns` turns (paper: tau_d = 5).
 * NOT wired into the agent loop: the harness has no lesson writer or lesson selector yet,
 * so there is nothing to feed it and no signal for "used".
 */
export class TaskLocalSkillBuffer {
  private skills = new Map<string, TaskLocalSkill>();
  private readonly unusedTtlTurns: number;

  constructor(unusedTtlTurns = 5) {
    this.unusedTtlTurns = unusedTtlTurns;
  }

  addSkill(skill: Omit<TaskLocalSkill, "lastUsedAtTurn">): void {
    this.skills.set(skill.id, { ...skill, lastUsedAtTurn: skill.createdAtTurn });
  }

  markUsed(skillId: string, currentTurn: number): void {
    const skill = this.skills.get(skillId);
    if (skill) skill.lastUsedAtTurn = currentTurn;
  }

  pruneUnused(currentTurn: number): string[] {
    const removed: string[] = [];
    for (const [id, skill] of this.skills) {
      if (currentTurn - skill.lastUsedAtTurn >= this.unusedTtlTurns) {
        this.skills.delete(id);
        removed.push(id);
      }
    }
    return removed;
  }

  listActive(): TaskLocalSkill[] {
    return [...this.skills.values()];
  }
}
