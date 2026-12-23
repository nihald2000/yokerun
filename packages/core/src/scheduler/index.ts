import crypto from "node:crypto";
import type { RunMode, ScheduleRecord } from "@yokerun/sdk";
import { wrapUntrustedContent } from "../security/risk.ts";
import { InvalidCronError, nextCronRun, parseCron } from "./cron.ts";

export { InvalidCronError, nextCronRun, parseCron } from "./cron.ts";

/** The `X-Yokerun-Signature` value for a webhook call: `sha256=` plus HMAC-SHA256 of `<timestamp>.<body>`. */
export function signWebhook(secret: string, timestamp: string | number, body: Buffer | string): string {
  return `sha256=${crypto.createHmac("sha256", secret).update(`${timestamp}.`).update(body).digest("hex")}`;
}

export interface ScheduleHistoryEntry {
  runId: string;
  sessionId: string;
  startedAt: number;
  status: "running" | "completed" | "failed";
  workspaceKey?: string;
}

export interface ScheduleInfo extends ScheduleRecord {
  tenantId?: string;
  history: ScheduleHistoryEntry[];
  /** The secret itself is never returned. */
  hasWebhookSecret?: boolean;
}

export interface EnqueuedScheduledRun {
  runId: string;
  tenantId?: string;
  scheduleId?: string;
  mode: RunMode;
  agent: string;
  prompt: string;
  tainted: boolean;
  taintSources: string[];
  startedAt: number;
  requestedByAdmin?: boolean;
}

/** The part of `StateStore` that schedules need. */
export interface ScheduleStore {
  saveSchedule(tenantId: string, schedule: ScheduleRecord): Promise<void>;
  listSchedules(tenantId: string): Promise<ScheduleRecord[]>;
  listAllSchedules(): Promise<Array<ScheduleRecord & { tenantId: string }>>;
  deleteSchedule(tenantId: string, id: string): Promise<void>;
}

export interface ScheduleSecretCodec {
  encrypt(plaintext: string): string;
  decrypt(ciphertext: string): string;
}

type StoredSchedule = ScheduleRecord & {
  tenantId?: string;
  history?: ScheduleHistoryEntry[];
  webhookSecretEnc?: string;
};

/** Finished runs kept per schedule. Running entries are never trimmed. */
const MAX_FINISHED_HISTORY = 50;
/** A cron slot missed by more than this (the server was down, say) is skipped, not run late. */
const CRON_GRACE_MS = 5 * 60_000;
/** Webhook timestamps must be this close to the server clock, and a signature is accepted once. */
const WEBHOOK_TOLERANCE_SEC = 300;

class MemoryScheduleStore implements ScheduleStore {
  private records = new Map<string, ScheduleRecord & { tenantId: string }>();

  async saveSchedule(tenantId: string, schedule: ScheduleRecord): Promise<void> {
    this.records.set(`${tenantId}\0${schedule.id}`, structuredClone({ ...schedule, tenantId }));
  }
  async listSchedules(tenantId: string): Promise<ScheduleRecord[]> {
    return (await this.listAllSchedules()).filter((r) => r.tenantId === tenantId);
  }
  async listAllSchedules(): Promise<Array<ScheduleRecord & { tenantId: string }>> {
    return Array.from(this.records.values(), (r) => structuredClone(r));
  }
  async deleteSchedule(tenantId: string, id: string): Promise<void> {
    this.records.delete(`${tenantId}\0${id}`);
  }
}

/**
 * Scheduler & GitHub Issue-to-PR Workflow Manager (§10 Phase H).
 * Enforces per-schedule concurrency (default 1), workspace locking, run history,
 * and marks GitHub issue bodies as tainted untrusted input.
 *
 * Records are read from the store on every call, so they survive restarts. Concurrency checks are
 * serialized inside one process only; two API processes can still race on the same schedule, so
 * run `tick` on one node. `tick` fires `cron` schedules (UTC) and webhooks are checked by
 * `verifyWebhook`; both end in `triggerSchedule`.
 */
export class ScheduleManager {
  private readonly store: ScheduleStore;
  private readonly secrets?: ScheduleSecretCodec;
  private readonly onEnqueueRun?: (req: EnqueuedScheduledRun) => Promise<{ runId: string; sessionId: string }>;
  private readonly resolveRunStatus?: (tenantId: string, runId: string) => Promise<ScheduleHistoryEntry["status"]>;
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly seenWebhooks = new Map<string, number>();

  constructor(opts?: {
    store?: ScheduleStore;
    secrets?: ScheduleSecretCodec;
    onEnqueueRun?: (req: EnqueuedScheduledRun) => Promise<{ runId: string; sessionId: string }>;
    resolveRunStatus?: (tenantId: string, runId: string) => Promise<ScheduleHistoryEntry["status"]>;
  }) {
    this.store = opts?.store ?? new MemoryScheduleStore();
    this.secrets = opts?.secrets;
    this.onEnqueueRun = opts?.onEnqueueRun;
    this.resolveRunStatus = opts?.resolveRunStatus;
  }

  /** Omit `tenantId` only for admin callers. */
  async list(tenantId?: string): Promise<ScheduleInfo[]> {
    const records: StoredSchedule[] = tenantId
      ? (await this.store.listSchedules(tenantId)).map((r) => ({ ...r, tenantId }))
      : await this.store.listAllSchedules();
    return Promise.all(records.map((r) => this.present(r, r.tenantId ?? "default")));
  }

  async get(id: string, tenantId?: string): Promise<ScheduleInfo | null> {
    const found = await this.find(id, tenantId);
    return found ? this.present(found.record, found.tenantId) : null;
  }

  async create(input: Omit<ScheduleInfo, "id" | "history"> & { id?: string }): Promise<ScheduleInfo> {
    const id = input.id ?? `sched_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const tenantId = input.tenantId ?? "default";
    const enabled = input.enabled ?? true;
    const record: StoredSchedule = {
      id,
      tenantId,
      name: input.name,
      cron: input.cron || undefined,
      enabled,
      mode: input.mode ?? "task",
      agent: input.agent ?? "assistant",
      prompt: input.prompt,
      sandboxSpec: input.sandboxSpec,
      budget: input.budget,
      concurrency: input.concurrency ?? 1,
      history: [],
      ...this.sealSecret(input.webhookSecret),
    };
    const nextRunAt = this.planNextRun(record, Date.now());
    if (nextRunAt !== undefined) record.nextRunAt = nextRunAt;
    await this.store.saveSchedule(tenantId, record);
    return this.present(record, tenantId);
  }

  async update(id: string, patch: Partial<ScheduleInfo>, tenantId?: string): Promise<ScheduleInfo | null> {
    const found = await this.find(id, tenantId);
    if (!found) return null;
    return this.exclusive(found.tenantId, async () => {
      const current = await this.find(id, found.tenantId);
      if (!current) return null;
      // Identity, run history and the encrypted secret are server-owned.
      const {
        id: _id,
        tenantId: _tenant,
        history: _history,
        webhookSecretEnc: _enc,
        webhookSecret,
        // Run bookkeeping belongs to the server.
        nextRunAt: _next,
        lastRunAt: _last,
        activeRunId: _active,
        hasWebhookSecret: _has,
        ...changes
      } = patch as Partial<StoredSchedule> & { hasWebhookSecret?: boolean };
      const next: StoredSchedule = { ...current.record, ...changes, id };
      if (typeof next.cron === "string" && !next.cron.trim()) delete next.cron;
      if ("cron" in changes || "enabled" in changes) {
        const nextRunAt = this.planNextRun(next, Date.now());
        if (nextRunAt === undefined) delete next.nextRunAt;
        else next.nextRunAt = nextRunAt;
      }
      if (webhookSecret !== undefined) {
        delete next.webhookSecret;
        delete next.webhookSecretEnc;
        Object.assign(next, this.sealSecret(webhookSecret));
      }
      await this.store.saveSchedule(current.tenantId, next);
      return this.present(next, current.tenantId);
    });
  }

  async delete(id: string, tenantId?: string): Promise<boolean> {
    const found = await this.find(id, tenantId);
    if (!found) return false;
    await this.exclusive(found.tenantId, () => this.store.deleteSchedule(found.tenantId, id));
    return true;
  }

  /**
   * Triggers a schedule (via cron tick or webhook), enforcing concurrency limits (default 1) and workspace lock.
   */
  async triggerSchedule(
    id: string,
    workspaceKey = "default",
    context: { tenantId?: string; admin?: boolean } = {}
  ): Promise<{ triggered: boolean; runId?: string; reason?: string }> {
    const found = await this.find(id, context.tenantId);
    if (!found) return { triggered: false, reason: "Schedule not found" };
    const tenantId = found.tenantId;

    return this.exclusive(tenantId, async () => {
      const current = await this.find(id, tenantId);
      if (!current) return { triggered: false, reason: "Schedule not found" };
      const sched = current.record;
      if (!sched.enabled) return { triggered: false, reason: "Schedule is disabled" };

      const history = await this.refresh(tenantId, sched.history ?? []);
      const active = history.filter((h) => h.status === "running").length;
      if (active >= sched.concurrency) {
        return { triggered: false, reason: `Schedule concurrency limit (${sched.concurrency}) reached` };
      }

      for (const other of await this.store.listSchedules(tenantId)) {
        if (other.id === id) continue;
        const otherHistory = await this.refresh(tenantId, (other as StoredSchedule).history ?? []);
        if (otherHistory.some((h) => h.status === "running" && (h.workspaceKey ?? "default") === workspaceKey)) {
          return {
            triggered: false,
            reason: `Workspace "${workspaceKey}" is currently locked by schedule "${other.id}"`,
          };
        }
      }

      const now = Date.now();
      let runId = `run_${id}_${now}`;
      let sessionId = `sess_${runId}`;
      if (this.onEnqueueRun) {
        ({ runId, sessionId } = await this.onEnqueueRun({
          runId,
          tenantId,
          scheduleId: id,
          mode: sched.mode,
          agent: sched.agent,
          prompt: sched.prompt,
          tainted: false,
          taintSources: [],
          startedAt: now,
          requestedByAdmin: context.admin === true,
        }));
      }

      await this.store.saveSchedule(tenantId, {
        ...sched,
        lastRunAt: now,
        history: trimHistory([{ runId, sessionId, startedAt: now, status: "running", workspaceKey }, ...history]),
      } as StoredSchedule);

      return { triggered: true, runId };
    });
  }

  /**
   * Checks a webhook call: `signature` must be `sha256=` plus the hex HMAC-SHA256, keyed with the schedule's
   * secret, of `<timestamp>.<raw body>`, where `timestamp` is Unix seconds within five minutes of now.
   * Returns the owning tenant, or null for every kind of failure so callers cannot tell them apart.
   */
  async verifyWebhook(
    id: string,
    input: { timestamp?: string; signature?: string; body: Buffer | string; now?: number }
  ): Promise<{ tenantId: string } | null> {
    const now = input.now ?? Date.now();
    for (const [key, expires] of this.seenWebhooks) if (expires <= now) this.seenWebhooks.delete(key);
    const found = await this.find(id);
    const secret = found ? this.readSecret(found.record) : undefined;
    // Compute the MAC even when there is nothing to compare, so timing does not reveal which schedules exist.
    const timestamp = input.timestamp ?? "";
    const expected = crypto
      .createHmac("sha256", secret ?? crypto.randomBytes(32))
      .update(`${timestamp}.`)
      .update(input.body)
      .digest();
    const match = /^sha256=([0-9a-f]{64})$/i.exec(input.signature ?? "");
    const given = match ? Buffer.from(match[1]!, "hex") : Buffer.alloc(32);
    const signatureOk = crypto.timingSafeEqual(expected, given) && Boolean(match);
    const fresh = /^\d{9,12}$/.test(timestamp) && Math.abs(now / 1000 - Number(timestamp)) <= WEBHOOK_TOLERANCE_SEC;
    if (!found || !secret || !signatureOk || !fresh || !found.record.enabled) return null;
    const replayKey = `${id}:${match![1]!.toLowerCase()}`;
    if (this.seenWebhooks.has(replayKey)) return null;
    this.seenWebhooks.set(replayKey, now + 2 * WEBHOOK_TOLERANCE_SEC * 1000);
    return { tenantId: found.tenantId };
  }

  /**
   * Starts every cron schedule whose slot has arrived. A slot is claimed (by moving `nextRunAt`) before the run is
   * started, so one process never fires a slot twice. Slots missed by more than five minutes are skipped.
   */
  async tick(now = Date.now()): Promise<{
    fired: Array<{ scheduleId: string; runId: string }>;
    skipped: Array<{ scheduleId: string; reason: string }>;
  }> {
    const fired: Array<{ scheduleId: string; runId: string }> = [];
    const skipped: Array<{ scheduleId: string; reason: string }> = [];
    for (const candidate of await this.store.listAllSchedules()) {
      if (!candidate.enabled || !candidate.cron) continue;
      const { tenantId, id } = candidate;
      try {
        const due = await this.exclusive(tenantId, async () => {
          const current = await this.find(id, tenantId);
          const record = current?.record;
          if (!record || !record.enabled || !record.cron) return false;
          const upcoming = nextCronRun(record.cron, now) ?? undefined;
          const scheduled = record.nextRunAt;
          if (scheduled === undefined || scheduled > now) {
            if (scheduled === undefined && upcoming !== undefined) {
              await this.store.saveSchedule(tenantId, { ...record, nextRunAt: upcoming } as StoredSchedule);
            }
            return false;
          }
          const next: StoredSchedule = { ...record };
          if (upcoming === undefined) delete next.nextRunAt;
          else next.nextRunAt = upcoming;
          await this.store.saveSchedule(tenantId, next);
          return now - scheduled <= CRON_GRACE_MS;
        });
        if (!due) continue;
        const result = await this.triggerSchedule(id, `${tenantId}:default`, { tenantId });
        if (result.triggered && result.runId) fired.push({ scheduleId: id, runId: result.runId });
        else skipped.push({ scheduleId: id, reason: result.reason ?? "not triggered" });
      } catch (error) {
        skipped.push({ scheduleId: id, reason: (error as Error).message });
      }
    }
    return { fired, skipped };
  }

  async completeScheduledRun(id: string, runId: string, status: "completed" | "failed"): Promise<void> {
    const found = await this.find(id);
    if (!found) return;
    await this.exclusive(found.tenantId, async () => {
      const current = await this.find(id, found.tenantId);
      if (!current) return;
      const history = (current.record.history ?? []).map((h) => (h.runId === runId ? { ...h, status } : h));
      await this.store.saveSchedule(found.tenantId, { ...current.record, history } as StoredSchedule);
    });
  }

  private async find(id: string, tenantId?: string): Promise<{ tenantId: string; record: StoredSchedule } | null> {
    if (tenantId) {
      const record = (await this.store.listSchedules(tenantId)).find((s) => s.id === id);
      return record ? { tenantId, record } : null;
    }
    const record = (await this.store.listAllSchedules()).find((s) => s.id === id);
    return record ? { tenantId: record.tenantId, record } : null;
  }

  private async refresh(tenantId: string, history: ScheduleHistoryEntry[]): Promise<ScheduleHistoryEntry[]> {
    if (!this.resolveRunStatus) return history;
    return Promise.all(
      history.map(async (h) =>
        h.status === "running" ? { ...h, status: await this.resolveRunStatus!(tenantId, h.runId) } : h
      )
    );
  }

  /** Validates the schedule's cron and returns its next slot, or undefined when it has none. */
  private planNextRun(record: StoredSchedule, from: number): number | undefined {
    if (!record.cron) return undefined;
    parseCron(record.cron);
    const next = nextCronRun(record.cron, from);
    if (next === null) throw new InvalidCronError("This cron expression never matches a real date");
    return record.enabled ? next : undefined;
  }

  private readSecret(record: StoredSchedule): string | undefined {
    if (record.webhookSecretEnc && this.secrets) {
      try {
        return this.secrets.decrypt(record.webhookSecretEnc);
      } catch {
        return undefined; // The server key changed. The stored value is left untouched.
      }
    }
    return record.webhookSecret || undefined;
  }

  private sealSecret(secret: string | undefined): Pick<StoredSchedule, "webhookSecret" | "webhookSecretEnc"> {
    if (!secret) return {};
    return this.secrets ? { webhookSecretEnc: this.secrets.encrypt(secret) } : { webhookSecret: secret };
  }

  private async present(record: StoredSchedule, tenantId: string): Promise<ScheduleInfo> {
    const { webhookSecretEnc: _enc, webhookSecret: _secret, history, ...rest } = record;
    return structuredClone({
      ...rest,
      tenantId,
      hasWebhookSecret: Boolean(this.readSecret(record)),
      history: await this.refresh(tenantId, history ?? []),
    });
  }

  /** Serializes read-modify-write cycles per tenant within this process. */
  private exclusive<T>(tenantId: string, task: () => Promise<T>): Promise<T> {
    const next = (this.queues.get(tenantId) ?? Promise.resolve()).then(task);
    this.queues.set(tenantId, next.catch(() => {}));
    return next;
  }

  /**
   * GitHub issue -> sandbox clone -> task/long_task -> verification -> reviewer -> brokered github_pr workflow (§10 Phase H).
   * Marks the issue body as tainted input (`tainted: true`) so exfiltration guards apply.
   */
  async triggerGithubIssueWorkflow(issue: {
    repoUrl: string;
    issueNumber: number;
    title: string;
    body: string;
    mode?: RunMode;
  }): Promise<EnqueuedScheduledRun> {
    const provenance = `github_issue:${issue.repoUrl}#${issue.issueNumber}`;
    const delimitedBody = wrapUntrustedContent(
      `Issue #${issue.issueNumber}: ${issue.title}\n\n${issue.body}`,
      provenance
    );
    const prompt = [
      `Resolve GitHub Issue #${issue.issueNumber} in repository ${issue.repoUrl}.`,
      "Follow the Plan -> Build -> Test -> Fix -> Review loop, then create a pull request via brokered `github_pr`.",
      "",
      delimitedBody,
    ].join("\n");

    const runReq: EnqueuedScheduledRun = {
      runId: `run_gh_issue_${issue.issueNumber}_${Date.now()}`,
      mode: issue.mode ?? "task",
      agent: "assistant",
      prompt,
      tainted: true,
      taintSources: [provenance],
      startedAt: Date.now(),
      requestedByAdmin: true, // Server-side entry point; the global run limit still applies.
    };

    if (this.onEnqueueRun) {
      await this.onEnqueueRun(runReq);
    }
    return runReq;
  }
}

function trimHistory(history: ScheduleHistoryEntry[]): ScheduleHistoryEntry[] {
  let finished = 0;
  return history.filter((h) => h.status === "running" || finished++ < MAX_FINISHED_HISTORY);
}
