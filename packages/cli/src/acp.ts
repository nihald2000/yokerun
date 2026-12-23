import readline from "node:readline";
import type { McpServerEntry, YokerunRuntime } from "@yokerun/runtime";

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

/**
 * Native stdio JSON-RPC 2.0 Agent Client Protocol (ACP v1) adapter.
 * Lets editors (Zed, JetBrains, Neovim, VS Code) drive Yokerun over stdin/stdout with zero HTTP server.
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
            protocolVersion: 1,
            agentInfo: { name: "yokerun", version: "1.2.0" },
            agentCapabilities: {
              loadSession: true,
              mcpCapabilities: { http: true, stdio: true },
              streaming: true,
              checkpoints: true,
              sandboxes: ["local", "landlock", "srt-local", "docker", "modal"],
            },
          },
        });
        continue;
      }

      if (msg.method === "session/new") {
        const params = msg.params ?? {};
        const session = await runtime.createSession({
          title: typeof params.title === "string" ? params.title : "ACP Session",
          model: typeof params.model === "string" ? params.model : opts?.mock ? "mock/demo" : undefined,
        });

        // ACP v1 MCP server passthrough from editor
        const mcpStatus: Array<{ name: string; connected: boolean; error?: string }> = [];
        const rawServers = params.mcpServers;
        if (Array.isArray(rawServers)) {
          for (const srv of rawServers) {
            if (srv && typeof srv === "object" && typeof (srv as any).name === "string") {
              mcpStatus.push(await runtime.connectMcpServer((srv as any).name, srv as McpServerEntry));
            }
          }
        } else if (rawServers && typeof rawServers === "object") {
          for (const [name, cfg] of Object.entries(rawServers as Record<string, McpServerEntry>)) {
            mcpStatus.push(await runtime.connectMcpServer(name, cfg));
          }
        }

        send({ id, result: { sessionId: session.id, model: session.model, mcpServers: mcpStatus } });
        continue;
      }

      if (msg.method === "session/load") {
        const sessionId = typeof msg.params?.sessionId === "string" ? msg.params.sessionId : "";
        const session = sessionId ? await runtime.getSession(sessionId) : null;
        if (!session) {
          send({ id, error: { code: -32602, message: `Session not found: ${sessionId}` } });
          continue;
        }
        const messages = await runtime.getMessages(session.id);
        for (const m of messages) {
          const text = m.parts
            .filter((p): p is { type: "text"; text: string } => p.type === "text")
            .map((p) => p.text)
            .join("");
          send({
            method: "session/update",
            params: { sessionId: session.id, type: "history_message", role: m.info.role, text },
          });
        }
        send({ id, result: { sessionId: session.id, messageCount: messages.length } });
        continue;
      }

      if (msg.method === "session/prompt") {
        const params = msg.params ?? {};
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

        const requestedSessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
        const session = requestedSessionId
          ? (await runtime.getSession(requestedSessionId)) ??
            (await runtime.createSession({
              title: text.slice(0, 64),
              model: typeof params.model === "string" ? params.model : opts?.mock ? "mock/demo" : undefined,
            }))
          : await runtime.createSession({
              title: text.slice(0, 64),
              model: typeof params.model === "string" ? params.model : opts?.mock ? "mock/demo" : undefined,
            });

        const res = await runtime.runObjective({
          sessionId: session.id,
          objective: text,
          model: typeof params.model === "string" ? params.model : opts?.mock ? "mock/demo" : undefined,
          autoApprove: params.autoApprove === true,
          strict: params.strict === true,
          onTextDelta: (delta) => {
            send({
              method: "session/update",
              params: { sessionId: session.id, type: "text_delta", text: delta },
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

      if (msg.method === "session/cancel" || msg.method === "session/close") {
        const runId = typeof msg.params?.runId === "string" ? msg.params.runId : "";
        const cancelled = runId ? await runtime.cancelRun(runId) : null;
        send({ id, result: { cancelled: Boolean(cancelled), closed: msg.method === "session/close" } });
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
