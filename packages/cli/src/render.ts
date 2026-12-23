import readline from "node:readline";
import readlinePromises from "node:readline/promises";
import type { PermissionReply, PermissionRequest } from "@yokerun/sdk";
import type { EventEnvelope, PendingQuestion, RunState } from "@yokerun/core";

export interface TerminalIO {
  stdout: (chunk: string) => void;
  stderr: (chunk: string) => void;
  isTTY: boolean;
  promptLine?: (question: string) => Promise<string>;
  /** Persistent line reader for multi-turn REPLs (works for both TTY and piped stdin). */
  createReplReader?: () => {
    question(prompt: string): Promise<string | null>;
    close(): void;
  };
}

export function createProcessIO(): TerminalIO {
  return {
    stdout: (chunk) => process.stdout.write(chunk),
    stderr: (chunk) => process.stderr.write(chunk),
    isTTY: Boolean(process.stdout.isTTY && process.stdin.isTTY),
    promptLine: async (question: string) => {
      const rl = readlinePromises.createInterface({
        input: process.stdin,
        output: process.stderr,
      });
      try {
        return await rl.question(question);
      } finally {
        rl.close();
      }
    },
    createReplReader: () => {
      const isTTY = Boolean(process.stdin.isTTY);
      const rl = readline.createInterface({
        input: process.stdin,
        output: isTTY ? process.stderr : undefined,
        terminal: isTTY,
      });
      const queue: string[] = [];
      let closed = false;
      let waiting: ((val: string | null) => void) | null = null;

      rl.on("line", (line) => {
        if (waiting) {
          const resolve = waiting;
          waiting = null;
          resolve(line);
        } else {
          queue.push(line);
        }
      });
      rl.on("close", () => {
        closed = true;
        if (waiting) {
          const resolve = waiting;
          waiting = null;
          resolve(null);
        }
      });

      return {
        question(prompt: string): Promise<string | null> {
          if (queue.length > 0) {
            if (isTTY) process.stderr.write(prompt);
            return Promise.resolve(queue.shift()!);
          }
          if (closed) return Promise.resolve(null);
          if (isTTY) process.stderr.write(prompt);
          return new Promise<string | null>((resolve) => {
            waiting = resolve;
          });
        },
        close() {
          rl.close();
        },
      };
    },
  };
}

const useColor = (io: TerminalIO) => io.isTTY && !process.env.NO_COLOR;

export function fmt(io: TerminalIO, code: string, text: string): string {
  return useColor(io) ? `\x1b[${code}m${text}\x1b[0m` : text;
}

export function createEventRenderer(io: TerminalIO, opts: { json: boolean; showReasoning?: boolean }) {
  let streamedAnyText = false;
  const seenToolStates = new Map<string, string>();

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
      const ev = envelope.event;
      if (!ev || typeof ev !== "object") return;
      switch (ev.type) {
        case "run.phase":
          io.stderr(fmt(io, "36", `\n[yokerun] phase -> ${ev.phase}\n`));
          break;
        case "message.updated": {
          for (const part of ev.message.parts) {
            if (part.type !== "tool") continue;
            const prev = seenToolStates.get(part.callId);
            if (prev !== part.state) {
              seenToolStates.set(part.callId, part.state);
              if (part.state === "running" || part.state === "pending") {
                io.stderr(fmt(io, "33", `\n[tool] ${part.tool} running...\n`));
              } else if (part.state === "completed") {
                io.stderr(fmt(io, "32", `[tool] ${part.tool} done\n`));
              } else if (part.state === "error") {
                io.stderr(fmt(io, "31", `[tool] ${part.tool} error${part.error ? `: ${part.error}` : ""}\n`));
              }
            }
          }
          break;
        }
        case "part.updated": {
          const part = ev.part;
          if (part.type === "tool") {
            const prev = seenToolStates.get(part.callId);
            if (prev !== part.state) {
              seenToolStates.set(part.callId, part.state);
              if (part.state === "running" || part.state === "pending") {
                io.stderr(fmt(io, "33", `\n[tool] ${part.tool} running...\n`));
              } else if (part.state === "completed") {
                io.stderr(fmt(io, "32", `[tool] ${part.tool} done\n`));
              } else if (part.state === "error") {
                io.stderr(fmt(io, "31", `[tool] ${part.tool} error${part.error ? `: ${part.error}` : ""}\n`));
              }
            }
          }
          break;
        }
        case "permission.asked":
          io.stderr(
            fmt(
              io,
              "35",
              `\n[policy] approval required for ${ev.request.permission} (risk: ${ev.request.risk ?? "unknown"})\n`
            )
          );
          break;
        case "permission.replied":
          io.stderr(
            fmt(
              io,
              ev.reply === "reject" ? "31" : "32",
              `[policy] decision -> ${ev.reply ?? "unknown"}\n`
            )
          );
          break;
        case "checkpoint.created":
          io.stderr(fmt(io, "34", `[checkpoint] ${ev.checkpoint.sha.slice(0, 10)} ${ev.checkpoint.message}\n`));
          break;
        case "run.error":
          io.stderr(fmt(io, "31", `[error] ${ev.message ?? ev.error?.message ?? "run error"}\n`));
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
