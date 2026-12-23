import {
  createHttpTransport,
  ModelAgnosticProviderAdapter,
  registerMeasuredProfile,
  resolveModelProfile,
  type CacheMetricsEvent,
  type ModelProfile,
  type ProviderAdapter,
  type ProviderRequestWirePayload,
  type RawProviderResponse,
} from "@yokerun/core";
import type { ChatGptAuthManager } from "./chatgpt-auth.ts";
import { createEnvEndpointResolver, type YokerunConfig } from "./config.ts";

export interface CliProviderOptions {
  config: YokerunConfig;
  chatgptAuth?: ChatGptAuthManager;
  mock?: boolean;
  onCacheMetrics?: (metrics: CacheMetricsEvent) => void;
  onModelSwitch?: (fromModel: string, toModel: string, reason: string) => void;
}

/**
 * Deterministic offline transport for `mock/*` models or `--mock` CLI invocations.
 * Useful for local harness smoke testing, CI, and zero-key development.
 */
function createMockTransport() {
  return async (
    payload: ProviderRequestWirePayload,
    _profile: ModelProfile,
    opts: { onDelta?: (delta: { text?: string; reasoning?: string; activity?: boolean }) => void }
  ): Promise<RawProviderResponse> => {
    const msgs = payload.messages ?? [];
    const lastUser = [...msgs].reverse().find((m) => m.role === "user");
    const lastTool = [...msgs].reverse().find((m) => m.role === "tool");
    const userText =
      typeof lastUser?.content === "string"
        ? lastUser.content
        : Array.isArray(lastUser?.content)
          ? lastUser.content.map((p: any) => p?.text ?? "").join(" ")
          : "";

    // If the prompt explicitly requests a shell/tool smoke test and no tool ran yet, emit a tool call.
    if (!lastTool && /\b(run shell|run bash|test permission|touch file)\b/i.test(userText)) {
      const cmd = /\btest permission\b/i.test(userText) ? "rm -rf /tmp/yokerun-noop-test" : "echo yokerun-ok";
      return {
        text: "",
        tool_calls: [
          {
            id: `mock_call_${Date.now()}`,
            name: "bash",
            arguments: JSON.stringify({ command: cmd }),
          },
        ],
        usage: { input: 120, output: 28, reasoning_tokens: 0 },
      };
    }

    const reply = lastTool
      ? `[yokerun:mock] Tool execution observed. Completed objective: ${userText.slice(0, 120)}`
      : `[yokerun:mock] Acknowledged objective in CLI runtime: ${userText.slice(0, 160)}`;

    opts.onDelta?.({ text: reply, activity: true });
    return {
      text: reply,
      tool_calls: [],
      usage: { input: 180, output: Math.max(16, Math.ceil(reply.length / 4)), reasoning_tokens: 0 },
    };
  };
}

export function createCliProviderAdapter(opts: CliProviderOptions): ProviderAdapter {
  const httpTransport = createHttpTransport(createEnvEndpointResolver(opts.config, opts.chatgptAuth));
  const mockTransport = createMockTransport();

  return new ModelAgnosticProviderAdapter({
    fallbackModels: opts.config.fallbackModels,
    onCacheMetrics: opts.onCacheMetrics,
    onModelSwitch: opts.onModelSwitch,
    transport: async (payload, profile, transportOpts) => {
      if (opts.mock || payload.model.startsWith("mock/")) {
        return mockTransport(payload, profile, transportOpts);
      }
      return httpTransport(payload, profile, transportOpts);
    },
  });
}

export interface DiscoveredContextLimits {
  modelId: string;
  contextWindow?: number;
  inputLimit?: number;
  maxOutputTokens?: number;
  source: string;
}

function firstPositiveNumber(...values: unknown[]): number | undefined {
  for (const v of values) {
    if (typeof v === "number" && Number.isFinite(v) && v > 0) return Math.floor(v);
  }
  return undefined;
}

/**
 * Dynamically discovers a model's live context/input token limits from the provider's
 * `/models` metadata endpoint (OpenAI-compatible / OpenRouter / Gemini) or Ollama `/api/show`,
 * and registers the measured limits via `registerMeasuredProfile` so Yokerun never hardcodes
 * input token limits for 200k, 400k, 1M, or 2M+ models.
 */
export async function discoverModelContextLimits(opts: {
  baseUrl: string;
  apiKey?: string;
  modelId: string;
  upstreamModel?: string;
  timeoutMs?: number;
}): Promise<DiscoveredContextLimits | null> {
  const base = opts.baseUrl.replace(/\/+$/, "");
  const target = (opts.upstreamModel ?? opts.modelId.replace(/^[^/]+\//, "")).trim();
  const headers: Record<string, string> = { Accept: "application/json" };
  if (opts.apiKey) headers.Authorization = `Bearer ${opts.apiKey}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 4_000);
  try {
    const res = await fetch(`${base}/models`, { headers, signal: controller.signal });
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: Array<Record<string, unknown>>; models?: Array<Record<string, unknown>> };
    const list = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : [];
    const match = list.find((m) => {
      const id = String(m.id ?? m.name ?? "");
      return id === target || id === opts.modelId || id.endsWith(`/${target}`);
    });
    if (!match) return null;
    const topProvider = (match.top_provider && typeof match.top_provider === "object"
      ? (match.top_provider as Record<string, unknown>)
      : {}) as Record<string, unknown>;
    const limits = (match.limits && typeof match.limits === "object"
      ? (match.limits as Record<string, unknown>)
      : {}) as Record<string, unknown>;

    const contextWindow = firstPositiveNumber(
      topProvider.context_length,
      match.context_length,
      match.context_window,
      limits.context,
      match.inputTokenLimit,
      match.input_token_limit
    );
    const inputLimit = firstPositiveNumber(
      match.max_input_tokens,
      match.input_token_limit,
      match.inputTokenLimit,
      limits.input
    );
    const maxOutputTokens = firstPositiveNumber(
      topProvider.max_completion_tokens,
      match.max_output_tokens,
      match.outputTokenLimit,
      limits.output
    );

    if (!contextWindow && !inputLimit) return null;
    const existing = resolveModelProfile(opts.modelId);
    registerMeasuredProfile(opts.modelId, {
      ...existing,
      contextWindow: contextWindow ?? existing.contextWindow,
      inputLimit: inputLimit ?? existing.inputLimit,
      maxOutputTokens: maxOutputTokens ?? existing.maxOutputTokens,
    });
    return {
      modelId: opts.modelId,
      contextWindow,
      inputLimit,
      maxOutputTokens,
      source: `${base}/models`,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
