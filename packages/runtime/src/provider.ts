import {
  createHttpTransport,
  ModelAgnosticProviderAdapter,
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
