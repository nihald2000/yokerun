/**
 * Prompt-cache controls layered onto the existing wire payload builder.
 *
 * Cache prefix order is tools -> static system -> append-only history -> volatile tail.
 * Anything that changes between turns must come after the last breakpoint.
 */
import crypto from "node:crypto";
import type { Message, TokenUsage } from "@yokerun/sdk";
import type { ModelProfile } from "./profiles.ts";
import { toWireMessages } from "./wire-messages.ts";

type Wire = Record<string, unknown>;
export type CacheControl = { type: "ephemeral"; ttl?: "1h" };

export const DEFAULT_MIN_HIT_RATE = 0.6;

export function cacheControlFor(ttl: string | undefined = process.env.YOKERUN_ANTHROPIC_CACHE_TTL): CacheControl {
  return ttl === "1h" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" };
}

/** Hashed so tenant and session IDs are not sent to the provider, and short enough for the API limit. */
export function buildPromptCacheKey(tenantId: string | undefined, sessionId: string): string {
  const digest = crypto.createHash("sha256").update(`${tenantId ?? "default"}\0${sessionId}`).digest("hex");
  return `oh:v1:${digest.slice(0, 32)}`;
}

/** Messages injected for one request only (recitation, budget notice); they are never persisted. */
export function isEphemeralMessage(m: Message): boolean {
  return m.parts.length > 0 && m.parts.every((p) => p.type === "text" && p.synthetic === true);
}

/**
 * Marks the content block that ends `prefix` inside `wire`. Re-converting the prefix finds the
 * exact block even when provider conversion splits or merges messages. Anthropic only accepts
 * `cache_control` on content blocks, never on the message object.
 */
export function markBreakpoint(
  wire: Wire[],
  prefix: Message[],
  profile: ModelProfile,
  control: CacheControl
): void {
  const converted = toWireMessages(prefix, profile);
  const index = converted.length - 1;
  const last = converted[index];
  const target = wire[index];
  if (!last || !target || !Array.isArray(last.content) || !Array.isArray(target.content)) return;
  const blockIndex = last.content.length - 1;
  if (blockIndex < 0 || blockIndex >= target.content.length) return;
  const content = [...(target.content as Wire[])];
  content[blockIndex] = { ...content[blockIndex], cache_control: control };
  wire[index] = { ...target, content };
}

/** Appends per-turn context after every cache breakpoint. */
export function appendVolatileTail(wire: Wire[], volatileContext: string, profile: ModelProfile): void {
  const text = `<runtime_context>\n${volatileContext}\n</runtime_context>`;
  const last = wire[wire.length - 1];
  if (profile.wire === "anthropic" && last?.role === "user" && Array.isArray(last.content)) {
    wire[wire.length - 1] = { ...last, content: [...last.content, { type: "text", text }] };
    return;
  }
  wire.push({ role: "user", content: profile.wire === "anthropic" ? [{ type: "text", text }] : text });
}

/**
 * Share of prompt tokens served from cache. Anthropic reports `input` excluding cached tokens;
 * OpenAI-style APIs report cached tokens as a subset of `input`.
 */
export function computeCacheHitRate(usage: TokenUsage, wire: ModelProfile["wire"]): number {
  const read = usage.cacheRead ?? 0;
  const total = wire === "anthropic" ? usage.input + read + (usage.cacheWrite ?? 0) : usage.input;
  return total > 0 ? Math.min(1, read / total) : 0;
}

/** Fingerprint of the part of the request that should never change within a session. */
export function prefixFingerprint(system: string, tools: unknown): string {
  return crypto.createHash("sha256").update(system).update(JSON.stringify(tools ?? [])).digest("hex").slice(0, 16);
}
