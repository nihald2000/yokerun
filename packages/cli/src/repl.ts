import type { YokerunRuntime } from "@yokerun/runtime";
import {
  createEventRenderer,
  fmt,
  promptPermissionInteractive,
  promptQuestionInteractive,
  type TerminalIO,
} from "./render.ts";

export interface ReplOptions {
  sessionId?: string;
  model?: string;
  autoApprove?: boolean;
  strict?: boolean;
  showReasoning?: boolean;
}

export async function runInteractiveRepl(
  runtime: YokerunRuntime,
  io: TerminalIO,
  opts: ReplOptions = {}
): Promise<number> {
  if (!io.createReplReader && !io.promptLine) {
    io.stderr("Interactive chat requires a terminal input stream.\n");
    return 1;
  }

  let currentModel = opts.model ?? runtime.config.model;
  const session = opts.sessionId
    ? (await runtime.getSession(opts.sessionId)) ??
      (await runtime.createSession({ title: "Interactive CLI Chat", model: currentModel, mode: "chat" }))
    : await runtime.createSession({ title: "Interactive CLI Chat", model: currentModel, mode: "chat" });

  let sessionId = session.id;
  io.stderr(
    fmt(
      io,
      "36;1",
      `Yokerun CLI (${currentModel}) | session=${sessionId} | workspace=${runtime.workspaceRoot}\n`
    ) + fmt(io, "2", "Type a prompt or /help for commands. /exit to quit.\n\n")
  );

  const reader = io.createReplReader?.();
  try {
    while (true) {
      let rawLine: string | null;
      try {
        rawLine = reader
          ? await reader.question(fmt(io, "32;1", "yoke> "))
          : await io.promptLine!(fmt(io, "32;1", "yoke> "));
      } catch {
        break;
      }
      if (rawLine === null) break;

      const line = rawLine.trim();
      if (!line) continue;
      if (line === "/exit" || line === "/quit") break;

      if (line === "/help") {
        io.stdout(
          [
            "Slash commands:",
            "  /model <provider/model>  Switch active model",
            "  /compact                 Compact earlier conversation history",
            "  /verify                  Run workspace verification & tamper check",
            "  /diff                    Show current workspace git diff",
            "  /auth                    Show active Sign in with ChatGPT profile",
            "  /sessions                List saved local sessions",
            "  /checkpoints             List checkpoints for current session",
            "  /rewind <sha>            Rewind workspace files to checkpoint",
            "  /fork                    Fork current session",
            "  /skills                  List loaded skills",
            "  /exit                    Exit REPL",
            "",
          ].join("\n")
        );
        continue;
      }

      if (line.startsWith("/model ")) {
        currentModel = line.slice("/model ".length).trim();
        io.stdout(`Active model set to ${currentModel}\n`);
        continue;
      }

      if (line === "/compact") {
        const res = await runtime.compactSession(sessionId);
        io.stdout(
          res.compacted
            ? `Compacted session (${res.beforeCount} -> ${res.afterCount} messages)\n`
            : `${res.summary}\n`
        );
        continue;
      }

      if (line === "/diff") {
        const diff = runtime.getDiff();
        if (!diff.isGitRepo) {
          io.stdout("Not a git repository.\n");
        } else if (diff.files.length === 0) {
          io.stdout("Working tree clean.\n");
        } else {
          for (const f of diff.files) io.stdout(`  ${f.status.padEnd(2)} ${f.path}\n`);
          if (diff.patch) io.stdout(`\n${diff.patch.trimEnd()}\n`);
        }
        continue;
      }

      if (line === "/auth") {
        const prof = runtime.chatgptAuth.getActiveProfile();
        io.stdout(
          prof
            ? `ChatGPT: ${prof.email ?? prof.id} | ${prof.sharing ? "Using ChatGPT plan" : "identity-only"}\n`
            : "Not signed in with ChatGPT. Run `yoke auth login`.\n"
        );
        continue;
      }

      if (line === "/verify") {
        const res = runtime.verifyWorkspace();
        io.stdout(
          `Verification: ${res.verification.passed ? "PASS" : "FAIL"} | Tamper Guard: ${res.review.tamperingDetected ? "TAMPERING DETECTED" : "CLEAN"}\n`
        );
        continue;
      }

      if (line === "/sessions") {
        const list = await runtime.listSessions(20);
        for (const s of list) {
          io.stdout(`  ${s.id}  ${s.title}\n`);
        }
        continue;
      }

      if (line === "/checkpoints") {
        const cps = await runtime.listCheckpoints(sessionId);
        if (cps.length === 0) io.stdout("  (no checkpoints yet)\n");
        for (const cp of cps) {
          io.stdout(`  ${cp.sha}  ${cp.message}\n`);
        }
        continue;
      }

      if (line.startsWith("/rewind ")) {
        const sha = line.slice("/rewind ".length).trim();
        const res = await runtime.rewindSession(sessionId, sha, { files: true });
        io.stdout(`Rewound to ${sha}: ${JSON.stringify(res)}\n`);
        continue;
      }

      if (line === "/fork") {
        const forked = await runtime.forkSession(sessionId);
        sessionId = forked.session.id;
        io.stdout(`Forked into new session ${sessionId}\n`);
        continue;
      }

      if (line === "/skills") {
        const skills = runtime.listSkills();
        if (skills.length === 0) io.stdout("  (no skills loaded)\n");
        for (const sk of skills) {
          io.stdout(`  ${sk.id}  ${sk.name}\n`);
        }
        continue;
      }

      const renderer = createEventRenderer(io, { json: false, showReasoning: opts.showReasoning });
      const result = await runtime.runObjective({
        sessionId,
        objective: line,
        model: currentModel,
        mode: "chat",
        autoApprove: opts.autoApprove,
        strict: opts.strict,
        onEvent: (ev) => renderer.onEvent(ev),
        onTextDelta: (d) => renderer.onTextDelta(d),
        onReasoningDelta: (d) => renderer.onReasoningDelta(d),
        onPermissionRequest: (req) => promptPermissionInteractive(io, req),
        onQuestion: (q) => promptQuestionInteractive(io, q),
      });
      renderer.finish(result.state, result.finalText);
    }
  } finally {
    reader?.close();
  }

  return 0;
}
