import readline from "node:readline/promises";
import type { PermissionReply, PermissionRequest } from "@yokerun/sdk";
import type { EventEnvelope, PendingQuestion, RunState } from "@yokerun/core";

export interface TerminalIO {
  stdout: (chunk: string) => void;
  stderr: (chunk: string) => void;
  isTTY: boolean;
  promptLine?: (question: string) => Promise<string>;
}

export function createProcessIO(): TerminalIO {
  return {
    stdout: (chunk) => process.stdout.write(chunk),
    stderr: (chunk) => process.stderr.write(chunk),
    isTTY: Boolean(process.stdout.isTTY && process.stdin.isTTY),
    promptLine: async (question: string) => {
      const rl = readline.createInterface({
        input: process.stdin,
        output: process.stderr,
      });
      try {
        return await rl.question(question);
      } finally {
        rl.close();
      }
    },
  };
}

const useColor = (io: TerminalIO) => io.isTTY && !process.env.NO_COLOR;

export function fmt(io: TerminalIO, code: string, text: string): string {
  return useColor(io) ? `\x1b[${code}m${text}\x1b[0m` : text;
}

export function createEventRenderer(io: TerminalIO, opts: { json: boolean; showReasoning?: boolean }) {
  let streamedAnyText = false;

  return {
    onTextDelta(delta: string) {
      if (opts.json) return;
      streamedAnyText = true;
      io.stdout(delta);
    },
    onReasoningDelta(delta: string) {
      if (opts.json || !opts.showReasoning) return;
      io.stderr(fmt(io, "2", delta));
    },
    onEvent(envelope: EventEnvelope) {
      if (opts.json) {
        io.stdout(JSON.stringify(envelope) + "\n");
        return;
      }
      const ev = envelope.event as any;
      if (!ev || typeof ev !== "object") return;
      switch (ev.type) {
        case "run.phase":
        case "run.phase_changed":
          io.stderr(fmt(io, "36", `\n[yokerun] phase -> ${ev.phase ?? ev.to ?? "unknown"}\n`));
          break;
        case "tool.started":
        case "tool.call":
          io.stderr(fmt(io, "33", `\n[tool] ${ev.tool ?? ev.name ?? "tool"} running...\n`));
          break;
        case "tool.completed":
        case "tool.result":
          io.stderr(
            fmt(
              io,
              ev.error ? "31" : "32",
              `[tool] ${ev.tool ?? ev.name ?? "tool"} ${ev.error ? `error: ${ev.error}` : "done"}\n`
            )
          );
          break;
        case "permission.requested":
          io.stderr(fmt(io, "35", `\n[policy] approval required for ${ev.request?.permission ?? "tool"}\n`));
          break;
        default:
          break;
      }
    },
    finish(state: RunState, finalText: string) {
      if (opts.json) return;
      if (!streamedAnyText && finalText) {
        io.stdout(finalText + "\n");
      } else if (streamedAnyText) {
        io.stdout("\n");
      }
      const usage = state.usage ?? { input: 0, output: 0, reasoning: 0, cacheRead: 0 };
      const costStr = typeof state.cost === "number" ? `$${state.cost.toFixed(4)}` : "$0.0000";
      io.stderr(
        fmt(
          io,
          "2",
          `[yokerun] ${state.phase} | run=${state.runId} | session=${state.sessionId} | iter=${state.iteration} | tokens=${usage.input}in/${usage.output}out | cost=${costStr}\n`
        )
      );
    },
  };
}

export async function promptPermissionInteractive(
  io: TerminalIO,
  req: PermissionRequest
): Promise<PermissionReply> {
  const risk = req.risk ?? req.metadata?.risk ?? "unknown";
  if (!io.promptLine || !io.isTTY) {
    io.stderr(fmt(io, "31", `[policy] non-interactive session: denying ${req.permission} (${risk})\n`));
    return "reject";
  }
  io.stderr(
    fmt(
      io,
      "35;1",
      `\nApprove "${req.permission}" (risk: ${risk})?${req.title ? `\n  Detail: ${req.title}` : ""}${req.pattern ? `\n  Pattern: ${req.pattern}` : ""}\n`
    )
  );
  const answer = (
    await io.promptLine("  [a]llow once / [A]lways allow / [d]eny (default: d): ")
  ).trim();
  if (answer === "A" || answer.toLowerCase() === "always") return "always";
  if (answer === "a" || answer.toLowerCase() === "y" || answer.toLowerCase() === "yes" || answer.toLowerCase() === "once") {
    return "once";
  }
  return "reject";
}

export async function promptQuestionInteractive(
  io: TerminalIO,
  q: PendingQuestion
): Promise<string> {
  if (!io.promptLine || !io.isTTY) return "";
  io.stderr(fmt(io, "36;1", `\n[agent asks] ${q.question}\n`));
  if (q.options && q.options.length > 0) {
    q.options.forEach((opt, i) => io.stderr(`  ${i + 1}. ${opt}\n`));
  }
  return (await io.promptLine("  > ")).trim();
}
