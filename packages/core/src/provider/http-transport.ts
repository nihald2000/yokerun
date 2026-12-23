import type { ModelProfile } from "./profiles.ts";
import type { ProviderRequestWirePayload, RawProviderResponse } from "./adapter.ts";
import { readResponsesStream, TERMINAL_ERROR_CODES, toResponsesRequest } from "./openai-responses.ts";

export class ProviderHttpError extends Error {
  status: number;
  headers: Record<string, string>;
  /** Set when the request must not be retried, whatever the status says. */
  terminal?: boolean;
  constructor(status: number, message: string, headers: Record<string, string> = {}) {
    super(message);
    this.name = "ProviderHttpError";
    this.status = status;
    this.headers = headers;
  }
}

export type Endpoint = {
  baseUrl: string;
  apiKey?: string;
  /** Model name to send upstream, when it differs from the harness model ID. */
  model?: string;
  /** The credential is a ChatGPT plan token (Responses API only). */
  subscription?: boolean;
};
export type ResolvedEndpoint = (profile: ModelProfile, model: string, tenantId?: string) => Promise<Endpoint>;
export type TransportOpts = {
  idleTimeoutMs?: number;
  tenantId?: string;
  signal?: AbortSignal;
  onDelta?: (delta: { text?: string; reasoning?: string; activity?: boolean }) => void;
};

const TRANSIENT_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const TRANSIENT_SOCKET_CODES = new Set(["ECONNRESET", "ETIMEDOUT", "UND_ERR_SOCKET"]);

function combineAbortSignals(signals: Array<AbortSignal | undefined>): AbortSignal {
  const active = signals.filter((s): s is AbortSignal => Boolean(s));
  if (typeof (AbortSignal as any).any === "function") {
    return (AbortSignal as any).any(active);
  }
  const ctrl = new AbortController();
  for (const s of active) {
    if (s.aborted) {
      ctrl.abort(s.reason);
      return ctrl.signal;
    }
    s.addEventListener("abort", () => ctrl.abort(s.reason), { once: true });
  }
  return ctrl.signal;
}

export function createHttpTransport(resolve: ResolvedEndpoint) {
  return async (
    payload: ProviderRequestWirePayload,
    profile: ModelProfile,
    opts: TransportOpts = {}
  ): Promise<RawProviderResponse> => {
    const ep = await resolve(profile, payload.model, opts.tenantId);
    if (!ep.baseUrl) {
      throw new ProviderHttpError(400, `no baseUrl configured for ${payload.model}`);
    }
    if (profile.wire === "openai-chat" || profile.wire === "gemini") {
      return openaiChat(ep, payload, profile, opts);
    }
    if (profile.wire === "anthropic") {
      return anthropic(ep, payload, opts);
    }
    if (profile.wire === "openai-responses") {
      return openaiResponses(ep, payload, opts);
    }
    throw new ProviderHttpError(400, `wire "${profile.wire}" is not implemented`);
  };
}

async function post(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  opts: TransportOpts
) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await postOnce(url, headers, body, opts);
    } catch (err) {
      if (attempt >= 3 || opts.signal?.aborted || !isRetryablePostError(err)) throw err;
      opts.onDelta?.({ activity: true });
      await delayBeforeRetry(1000 * 2 ** attempt, opts.signal);
    }
  }
}

async function postOnce(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  opts: TransportOpts
) {
  const idleAbort = new AbortController();
  const idleMs = opts.idleTimeoutMs ?? 90_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const touch = () => {
    clearTimeout(timer);
    timer = setTimeout(() => idleAbort.abort(new Error("idle timeout")), idleMs);
  };
  touch();
  const signal = combineAbortSignals([opts.signal, idleAbort.signal]);
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      signal,
      body: JSON.stringify(body),
      headers: { "content-type": "application/json", ...headers },
    });
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
  if (!res.ok) {
    clearTimeout(timer);
    const text = await res.text().catch(() => "");
    const hdrs: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      hdrs[k] = v;
    });
    const error = new ProviderHttpError(res.status, `HTTP ${res.status}: ${text}`, hdrs);
    if (TERMINAL_ERROR_CODES.some((code) => text.includes(code))) error.terminal = true;
    throw error;
  }
  return { res, touch, done: () => clearTimeout(timer) };
}

function isRetryablePostError(error: unknown): boolean {
  if (error instanceof ProviderHttpError) return !error.terminal && TRANSIENT_HTTP_STATUSES.has(error.status);
  let current: unknown = error;
  for (let depth = 0; current && depth < 5; depth++) {
    if (current instanceof Error) {
      const code = (current as Error & { code?: string }).code;
      if (code && TRANSIENT_SOCKET_CODES.has(code)) return true;
      if (/idle timeout|socket (?:hang up|closed|reset|timed? ?out)/i.test(current.message)) return true;
      current = (current as Error & { cause?: unknown }).cause;
    } else if (typeof current === "object") {
      const detail = current as { code?: unknown; cause?: unknown };
      if (typeof detail.code === "string" && TRANSIENT_SOCKET_CODES.has(detail.code)) return true;
      current = detail.cause;
    } else {
      break;
    }
  }
  return false;
}

function delayBeforeRetry(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"));
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(signal?.reason ?? new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function isOpenAiHost(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname === "api.openai.com";
  } catch {
    return false;
  }
}

async function* sse(res: Response, touch: () => void): AsyncGenerator<any> {
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    touch();
    buf += value;
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const line = buf.slice(0, i).replace(/\r$/, "");
      buf = buf.slice(i + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      try {
        yield JSON.parse(data);
      } catch {
        /* ignore keep-alive noise */
      }
    }
  }
}

async function openaiChat(
  ep: Endpoint,
  payload: any,
  profile: ModelProfile,
  opts: TransportOpts
): Promise<RawProviderResponse> {
  const stream = payload.tools?.length ? profile.streamingToolCalls : true;
  const { prompt_cache_key, ...rest } = payload;
  const body = {
    ...rest,
    ...(ep.model ? { model: ep.model } : {}),
    stream,
    ...(stream ? { stream_options: { include_usage: true } } : {}),
    // Other OpenAI-compatible servers may reject unknown fields.
    ...(prompt_cache_key && isOpenAiHost(ep.baseUrl) ? { prompt_cache_key } : {}),
  };
  const auth: Record<string, string> = ep.apiKey
    ? { authorization: `Bearer ${ep.apiKey}` }
    : {};
  const { res, touch, done } = await post(
    `${ep.baseUrl.replace(/\/$/, "")}/chat/completions`,
    auth,
    body,
    opts
  );
  opts.onDelta?.({ activity: true });
  try {
    if (!stream || !(res.headers.get("content-type") ?? "").includes("text/event-stream")) {
      const j: any = await res.json();
      const m = j.choices?.[0]?.message ?? {};
      return {
        text: m.content ?? "",
        reasoning_content: m.reasoning_content,
        tool_calls: m.tool_calls,
        usage: j.usage,
      };
    }
    let text = "";
    let reasoning = "";
    let usage: any;
    const calls = new Map<number, { id?: string; name: string; args: string }>();
    for await (const ev of sse(res, touch)) {
      if (ev.error) {
        throw new ProviderHttpError(
          Number(ev.error.code) || 502,
          String(ev.error.message ?? "stream error")
        );
      }
      if (ev.usage) usage = ev.usage;
      const d = ev.choices?.[0]?.delta ?? {};
      if (typeof d.content === "string") {
        text += d.content;
        if (d.content.length > 0) opts.onDelta?.({ text: d.content });
      }
      const r = d.reasoning_content ?? d.reasoning;
      if (typeof r === "string") {
        reasoning += r;
        if (r.length > 0) opts.onDelta?.({ reasoning: r });
      }
      for (const tc of d.tool_calls ?? []) {
        opts.onDelta?.({ activity: true });
        const k = tc.index ?? calls.size;
        const c = calls.get(k) ?? { name: "", args: "" };
        if (tc.id) c.id = tc.id;
        if (tc.function?.name) c.name += tc.function.name;
        if (tc.function?.arguments) c.args += tc.function.arguments;
        calls.set(k, c);
      }
    }
    const tool_calls = [...calls.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, c]) => ({ id: c.id, function: { name: c.name, arguments: c.args } }));
    return { text, reasoning: reasoning || undefined, tool_calls, usage };
  } finally {
    done();
  }
}

async function openaiResponses(ep: Endpoint, payload: any, opts: TransportOpts): Promise<RawProviderResponse> {
  const body = {
    ...toResponsesRequest(payload, { model: ep.model, subscription: ep.subscription }),
    ...(payload.prompt_cache_key && isOpenAiHost(ep.baseUrl) ? { prompt_cache_key: payload.prompt_cache_key } : {}),
  };
  const auth: Record<string, string> = ep.apiKey ? { authorization: `Bearer ${ep.apiKey}` } : {};
  const { res, touch, done } = await post(`${ep.baseUrl.replace(/\/$/, "")}/responses`, auth, body, opts);
  opts.onDelta?.({ activity: true });
  try {
    const result = await readResponsesStream(sse(res, touch), opts.onDelta);
    if (result.ok) return result.response;
    const error = new ProviderHttpError(result.status, result.message);
    error.terminal = result.terminal;
    throw error;
  } finally {
    done();
  }
}

async function anthropic(
  ep: Endpoint,
  payload: any,
  opts: TransportOpts
): Promise<RawProviderResponse> {
  const headers = {
    "x-api-key": ep.apiKey ?? "",
    "anthropic-version": "2023-06-01",
  };
  const { res, touch, done } = await post(
    `${ep.baseUrl.replace(/\/$/, "")}/messages`,
    headers,
    { ...payload, ...(ep.model ? { model: ep.model } : {}), stream: true },
    opts
  );
  try {
    let text = "";
    let thinking = "";
    const usage = { input: 0, output: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    const tools = new Map<number, { id: string; name: string; json: string }>();
    for await (const ev of sse(res, touch)) {
      if (ev.type === "message_start") {
        opts.onDelta?.({ activity: true });
        usage.input = ev.message?.usage?.input_tokens ?? 0;
        usage.cache_read_input_tokens = ev.message?.usage?.cache_read_input_tokens ?? 0;
        usage.cache_creation_input_tokens = ev.message?.usage?.cache_creation_input_tokens ?? 0;
      } else if (ev.type === "content_block_start" && ev.content_block?.type === "tool_use") {
        tools.set(ev.index, {
          id: ev.content_block.id,
          name: ev.content_block.name,
          json: "",
        });
      } else if (ev.type === "content_block_delta") {
        if (ev.delta?.type === "text_delta") {
          text += ev.delta.text;
          if (ev.delta.text) opts.onDelta?.({ text: ev.delta.text });
        } else if (ev.delta?.type === "thinking_delta") {
          thinking += ev.delta.thinking;
          if (ev.delta.thinking) opts.onDelta?.({ reasoning: ev.delta.thinking });
        }
        else if (ev.delta?.type === "input_json_delta" && tools.has(ev.index)) {
          opts.onDelta?.({ activity: true });
          tools.get(ev.index)!.json += ev.delta.partial_json;
        }
      } else if (ev.type === "message_delta") {
        usage.output = ev.usage?.output_tokens ?? usage.output;
      } else if (ev.type === "error") {
        throw new ProviderHttpError(
          ev.error?.type === "overloaded_error" ? 529 : 502,
          ev.error?.message ?? "stream error"
        );
      }
    }
    return {
      text,
      thinking: thinking || undefined,
      usage,
      tool_calls: [...tools.values()].map((t) => ({
        id: t.id,
        name: t.name,
        arguments: t.json || "{}",
      })),
    };
  } finally {
    done();
  }
}
