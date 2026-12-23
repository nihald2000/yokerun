/**
 * OpenAI Responses API wire: converts the chat-shaped payload and reads the event stream.
 */
import type { RawProviderResponse } from "./adapter.ts";

type Json = Record<string, any>;

export const TOOL_NAMESPACE = "yokerun";

export interface ResponsesRequestOptions {
  /** Model slug to send, when it differs from the harness model ID. */
  model?: string;
  /**
   * ChatGPT plan usage: function tools must sit in a namespace and `max_output_tokens` is rejected.
   * https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations
   */
  subscription?: boolean;
}

function contentParts(content: unknown, textType: "input_text" | "output_text"): Json[] {
  if (typeof content === "string") return content ? [{ type: textType, text: content }] : [];
  if (!Array.isArray(content)) return [];
  return content.flatMap((part: Json): Json[] => {
    if (part.type === "text") return [{ type: textType, text: part.text }];
    if (part.type === "image_url") return [{ type: "input_image", image_url: part.image_url?.url }];
    return [];
  });
}

export function toResponsesRequest(payload: Json, opts: ResponsesRequestOptions = {}): Json {
  const messages: Json[] = Array.isArray(payload.messages) ? payload.messages : [];
  const system = messages[0]?.role === "system" ? messages[0] : undefined;
  const input: Json[] = [];

  for (const message of system ? messages.slice(1) : messages) {
    if (message.role === "tool") {
      input.push({ type: "function_call_output", call_id: message.tool_call_id, output: String(message.content ?? "") });
      continue;
    }
    const role = message.role === "assistant" ? "assistant" : message.role === "system" ? "developer" : "user";
    const content = contentParts(message.content, role === "assistant" ? "output_text" : "input_text");
    if (content.length) input.push({ type: "message", role, content });
    for (const call of message.tool_calls ?? []) {
      // No `id`: item IDs belong to stored responses, and nothing is stored.
      input.push({
        type: "function_call",
        call_id: call.id,
        name: call.function.name,
        arguments: call.function.arguments,
        ...(opts.subscription ? { namespace: TOOL_NAMESPACE } : {}),
      });
    }
  }

  const functions = (payload.tools ?? []).map((tool: Json) => ({
    type: "function",
    name: tool.function.name,
    description: tool.function.description,
    parameters: tool.function.parameters,
    // Harness schemas have optional properties, which strict mode does not accept.
    strict: false,
  }));
  const maxOutput = payload.max_completion_tokens ?? payload.max_tokens;

  return {
    model: opts.model ?? payload.model,
    ...(system ? { instructions: String(system.content ?? "") } : {}),
    input,
    ...(functions.length
      ? {
          tools: opts.subscription
            ? [{ type: "namespace", name: TOOL_NAMESPACE, description: "Tools provided by Yokerun.", tools: functions }]
            : functions,
        }
      : {}),
    ...(payload.parallel_tool_calls ? { parallel_tool_calls: true } : {}),
    ...(!opts.subscription && maxOutput ? { max_output_tokens: maxOutput } : {}),
    store: false,
    stream: true,
  };
}

export type ResponsesResult =
  | { ok: true; response: RawProviderResponse }
  | { ok: false; status: number; message: string; terminal: boolean };

const STATUS_BY_CODE: Record<string, number> = {
  subscription_sharing_usage_limit_exceeded: 429,
  subscription_sharing_usage_unavailable: 503,
  subscription_sharing_user_unavailable: 503,
  subscription_sharing_user_not_eligible: 403,
  rate_limit_exceeded: 429,
  server_error: 500,
};

/** Errors that must not be retried even though their status usually is. */
export const TERMINAL_ERROR_CODES = ["subscription_sharing_usage_limit_exceeded"];

function failure(error: Json | undefined, fallback: string): ResponsesResult {
  const code = String(error?.code ?? "");
  const status = STATUS_BY_CODE[code] ?? (code ? 400 : 502);
  return {
    ok: false,
    status,
    message: `HTTP ${status}: ${code ? `${code}: ` : ""}${error?.message ?? fallback}`,
    terminal: TERMINAL_ERROR_CODES.includes(code),
  };
}

/** Success requires `response.completed`; a stream that just stops is an error. */
export async function readResponsesStream(
  events: AsyncIterable<Json>,
  onDelta?: (delta: { text?: string; reasoning?: string; activity?: boolean }) => void
): Promise<ResponsesResult> {
  let text = "";
  let reasoning = "";
  const toolCalls: NonNullable<RawProviderResponse["tool_calls"]> = [];

  for await (const event of events) {
    switch (event.type) {
      case "response.output_text.delta":
        text += event.delta ?? "";
        if (event.delta) onDelta?.({ text: event.delta });
        break;
      case "response.reasoning_summary_text.delta":
      case "response.reasoning_text.delta":
        reasoning += event.delta ?? "";
        if (event.delta) onDelta?.({ reasoning: event.delta });
        break;
      case "response.function_call_arguments.delta":
        onDelta?.({ activity: true });
        break;
      case "response.output_item.done":
        if (event.item?.type === "function_call") {
          toolCalls.push({ id: event.item.call_id, name: event.item.name, arguments: event.item.arguments });
        }
        break;
      case "response.completed": {
        const usage = event.response?.usage;
        return {
          ok: true,
          response: {
            text,
            reasoning: reasoning || undefined,
            tool_calls: toolCalls,
            usage: usage
              ? {
                  prompt_tokens: usage.input_tokens,
                  completion_tokens: usage.output_tokens,
                  reasoning_tokens: usage.output_tokens_details?.reasoning_tokens,
                  prompt_tokens_details: { cached_tokens: usage.input_tokens_details?.cached_tokens },
                }
              : undefined,
          },
        };
      }
      case "response.failed":
        return failure(event.response?.error, "response failed");
      case "response.incomplete":
        return {
          ok: false,
          status: 400,
          message: `HTTP 400: response incomplete: ${event.response?.incomplete_details?.reason ?? "unknown reason"}`,
          terminal: true,
        };
      case "error":
        return failure(event.error ?? event, "stream error");
    }
  }
  return failure(undefined, "stream ended before response.completed");
}
