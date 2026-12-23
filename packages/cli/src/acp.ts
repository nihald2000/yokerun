import readline from "node:readline";
import type { YokerunRuntime } from "@yokerun/runtime";

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

/**
 * Native stdio JSON-RPC 2.0 Agent Client Protocol (ACP) adapter.
 * Lets editors (Zed, Neovim, VS Code) drive Yokerun over stdin/stdout with zero HTTP server.
 */
export async function runAcpStdioServer(
  runtime: YokerunRuntime,
  opts?: {
    input?: NodeJS.ReadableStream;
    output?: NodeJS.WritableStream;
    mock?: boolean;
  }
): Promise<void> {
  const input = opts?.input ?? process.stdin;
  const output = opts?.output ?? process.stdout;
  const send = (payload: Record<string, unknown>) => {
    output.write(JSON.stringify({ jsonrpc: "2.0", ...payload }) + "\n");
  };

  const rl = readline.createInterface({ input, crlfDelay: Infinity });

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let msg: JsonRpcRequest;
    try {
      msg = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      send({ id: null, error: { code: -32700, message: "Parse error" } });
      continue;
    }

    const id = msg.id ?? null;
    try {
      if (msg.method === "initialize") {
        send({
          id,
          result: {
            protocolVersion: "2026-01",
            agentInfo: { name: "yokerun", version: "1.0.0" },
            capabilities: {
              streaming: true,
              checkpoints: true,
              sandboxes: ["local", "srt-local", "docker", "modal"],
            },
          },
        });
        continue;
      }

      if (msg.method === "session/new") {
        const params = msg.params ?? {};
        const session = await runtime.createSession({
          title: typeof params.title === "string" ? params.title : "ACP Session",
          model: typeof params.model === "string" ? params.model : undefined,
        });
        send({ id, result: { sessionId: session.id, model: session.model } });
        continue;
      }

      if (msg.method === "session/prompt") {
        const params = msg.params ?? {};
        const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
        const text =
          typeof params.text === "string"
            ? params.text
            : typeof params.prompt === "string"
              ? params.prompt
              : "";
        if (!text) {
          send({ id, error: { code: -32602, message: "Missing prompt text" } });
          continue;
        }
        const res = await runtime.runObjective({
          sessionId,
          objective: text,
          model: typeof params.model === "string" ? params.model : opts?.mock ? "mock/demo" : undefined,
          autoApprove: params.autoApprove === true,
          strict: params.strict === true,
          onTextDelta: (delta) => {
            send({
              method: "session/update",
              params: { sessionId: sessionId ?? "", type: "text_delta", text: delta },
            });
          },
        });
        send({
          id,
          result: {
            runId: res.runId,
            sessionId: res.sessionId,
            phase: res.state.phase,
            finalText: res.finalText,
            usage: res.state.usage,
            cost: res.state.cost,
          },
        });
        continue;
      }

      if (msg.method === "session/cancel") {
        const runId = typeof msg.params?.runId === "string" ? msg.params.runId : "";
        const cancelled = runId ? await runtime.cancelRun(runId) : null;
        send({ id, result: { cancelled: Boolean(cancelled) } });
        continue;
      }

      send({ id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
    } catch (err) {
      send({
        id,
        error: {
          code: -32000,
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
  }
}
