import module from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type { RegisteredTool, StandardToolRouter, ToolExecutionContext, ToolExecutionResult } from "@yokerun/core";
import { runLifecycleHooks, type LifecycleHooksConfig } from "./hooks.ts";

export type CodeModeSetting = "off" | "mcp" | "all";

export interface CodeModeBinding {
  namespace: string;
  methodName: string;
  fullToolName: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface CodeModeExecuteResult {
  ok: boolean;
  logs: string[];
  result?: unknown;
  error?: string;
  rpcCalls: Array<{ namespace: string; tool: string; ok: boolean; error?: string }>;
  durationMs: number;
}

function sanitizeIdent(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_$]/g, "_");
  return /^[0-9]/.test(cleaned) ? `_${cleaned}` : cleaned || "tool";
}

function jsonSchemaToTsType(schema: unknown, depth = 0): string {
  if (!schema || typeof schema !== "object" || depth > 4) return "unknown";
  const s = schema as Record<string, unknown>;
  if (Array.isArray(s.enum) && s.enum.length > 0) {
    return s.enum.map((v) => JSON.stringify(v)).join(" | ");
  }
  const type = s.type;
  if (type === "string") return "string";
  if (type === "number" || type === "integer") return "number";
  if (type === "boolean") return "boolean";
  if (type === "null") return "null";
  if (type === "array") {
    return `Array<${jsonSchemaToTsType(s.items, depth + 1)}>`;
  }
  if (type === "object" || s.properties) {
    const props = (s.properties && typeof s.properties === "object" ? s.properties : {}) as Record<string, unknown>;
    const required = new Set<string>(Array.isArray(s.required) ? s.required.map(String) : []);
    const entries = Object.entries(props);
    if (entries.length === 0) return "Record<string, unknown>";
    const fields = entries.map(([k, v]) => {
      const opt = required.has(k) ? "" : "?";
      const propKey = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? k : JSON.stringify(k);
      const desc =
        v && typeof v === "object" && typeof (v as { description?: unknown }).description === "string"
          ? ` /** ${(v as { description: string }).description.replace(/\*\//g, "* /").slice(0, 120)} */ `
          : "";
      return `${desc}${propKey}${opt}: ${jsonSchemaToTsType(v, depth + 1)}`;
    });
    return `{ ${fields.join("; ")} }`;
  }
  return "unknown";
}

async function transpileTsIfNeeded(code: string): Promise<string> {
  const wrapped = `async function __yokerun_cm__() {\n${code}\n}`;
  const unwrap = (src: string): string => {
    const openIdx = src.indexOf("{");
    const closeIdx = src.lastIndexOf("}");
    return openIdx !== -1 && closeIdx > openIdx ? src.slice(openIdx + 1, closeIdx) : code;
  };
  const stripFn = (module as unknown as { stripTypeScriptTypes?: (src: string, opts?: { mode?: string }) => string })
    .stripTypeScriptTypes;
  if (typeof stripFn === "function") {
    try {
      return unwrap(stripFn(wrapped, { mode: "strip" }));
    } catch {
      // fall through to TypeScript compiler API
    }
  }
  try {
    const ts = await import("typescript");
    const out = ts.default.transpileModule(wrapped, {
      compilerOptions: {
        target: ts.default.ScriptTarget.ES2022,
        module: ts.default.ModuleKind.ESNext,
      },
    });
    return unwrap(out.outputText);
  } catch {
    return code;
  }
}

/**
 * Cloudflare-style Code Mode engine for Yokerun:
 * - Converts connected MCP tools (and optionally workspace tools) into a typed TypeScript API.
 * - Exposes `codemode_search` (on-demand schema discovery) + `codemode_execute` (isolated VM + RPC bridge).
 * - Zero ambient authority inside the sandbox: no fs, net, fetch, process, or env vars; credentials stay in supervisor.
 */
export class CodeModeEngine {
  private toolRouter: StandardToolRouter;
  private workspaceRoot: string;
  private hooks?: LifecycleHooksConfig;
  private mode: CodeModeSetting;

  constructor(opts: {
    toolRouter: StandardToolRouter;
    workspaceRoot: string;
    hooks?: LifecycleHooksConfig;
    mode?: CodeModeSetting;
  }) {
    this.toolRouter = opts.toolRouter;
    this.workspaceRoot = opts.workspaceRoot;
    this.hooks = opts.hooks;
    this.mode = opts.mode ?? "off";
  }

  setMode(mode: CodeModeSetting): void {
    this.mode = mode;
    this.toolRouter.setCodeMode(mode);
  }

  getMode(): CodeModeSetting {
    return this.mode;
  }

  /**
   * Collects all tools currently exposed through Code Mode, grouped by namespace.
   */
  collectBindings(): CodeModeBinding[] {
    const bindings: CodeModeBinding[] = [];
    const mcpTools = this.toolRouter.mcpManager.buildTools();
    for (const tool of mcpTools) {
      // mcp__<server>__<tool>
      const parts = tool.name.split("__");
      const ns = sanitizeIdent(parts[1] ?? "mcp");
      const methodName = sanitizeIdent(parts.slice(2).join("_") || tool.name);
      bindings.push({
        namespace: ns,
        methodName,
        fullToolName: tool.name,
        description: tool.description ?? "",
        inputSchema: (tool.parameters ?? { type: "object", properties: {} }) as Record<string, unknown>,
      });
    }

    if (this.mode === "all") {
      const workspaceTools = ["read_file", "list", "glob", "search", "write_file", "edit", "verify"];
      for (const name of workspaceTools) {
        const t = this.toolRouter.getTool(name);
        if (!t) continue;
        bindings.push({
          namespace: "workspace",
          methodName: sanitizeIdent(t.name),
          fullToolName: t.name,
          description: t.description ?? "",
          inputSchema: (t.parameters ?? { type: "object", properties: {} }) as Record<string, unknown>,
        });
      }
    }

    return bindings;
  }

  /**
   * Generates a Cloudflare-style `declare const codemode` TypeScript definition for all bindings.
   */
  generateTypeScriptApi(filter?: { namespace?: string; query?: string; limit?: number }): {
    typescript: string;
    namespaces: string[];
    matchedCount: number;
    totalCount: number;
  } {
    const all = this.collectBindings();
    const nsFilter = filter?.namespace?.trim().toLowerCase();
    const q = filter?.query?.trim().toLowerCase();
    const limit = Math.max(1, Math.min(200, filter?.limit ?? 50));

    let matched = all.filter((b) => {
      if (nsFilter && b.namespace.toLowerCase() !== nsFilter) return false;
      if (q) {
        const hay = `${b.namespace}.${b.methodName} ${b.fullToolName} ${b.description}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    const matchedCount = matched.length;
    matched = matched.slice(0, limit);

    const byNs = new Map<string, CodeModeBinding[]>();
    for (const b of matched) {
      const list = byNs.get(b.namespace) ?? [];
      list.push(b);
      byNs.set(b.namespace, list);
    }

    const lines: string[] = ["declare const codemode: {"];
    for (const [ns, tools] of byNs.entries()) {
      lines.push(`  ${ns}: {`);
      for (const t of tools) {
        const desc = t.description.replace(/\*\//g, "* /").replace(/\s+/g, " ").trim().slice(0, 220);
        if (desc) lines.push(`    /** ${desc} */`);
        const tsInput = jsonSchemaToTsType(t.inputSchema);
        lines.push(`    ${t.methodName}: (input: ${tsInput}) => Promise<unknown>;`);
      }
      lines.push("  };");
    }
    lines.push("};");

    return {
      typescript: lines.join("\n"),
      namespaces: Array.from(new Set(all.map((b) => b.namespace))).sort(),
      matchedCount,
      totalCount: all.length,
    };
  }

  /**
   * Executes JS/TS code inside an isolated `worker_threads` + `vm` sandbox with RPC bindings.
   */
  async executeCode(
    code: string,
    ctx: ToolExecutionContext,
    opts?: { timeoutMs?: number; maxOutputChars?: number; maxRpcCalls?: number }
  ): Promise<CodeModeExecuteResult> {
    const startedAt = Date.now();
    const timeoutMs = Math.max(500, Math.min(120_000, opts?.timeoutMs ?? 30_000));
    const maxOutputChars = Math.max(1_000, Math.min(128_000, opts?.maxOutputChars ?? 32_000));
    const maxRpcCalls = Math.max(1, Math.min(100, opts?.maxRpcCalls ?? 32));

    const bindings = this.collectBindings();
    const bindingIndex = new Map<string, CodeModeBinding>();
    const namespacesMap: Record<string, string[]> = {};
    for (const b of bindings) {
      bindingIndex.set(`${b.namespace}.${b.methodName}`, b);
      namespacesMap[b.namespace] ??= [];
      namespacesMap[b.namespace]!.push(b.methodName);
    }

    const runnableCode = await transpileTsIfNeeded(code);
    const workerUrl = new URL("./codemode-worker.mjs", import.meta.url);
    const workerPath = fileURLToPath(workerUrl);

    const rpcCalls: Array<{ namespace: string; tool: string; ok: boolean; error?: string }> = [];

    return new Promise<CodeModeExecuteResult>((resolve) => {
      let settled = false;
      const worker = new Worker(workerPath, {
        workerData: {
          code: runnableCode,
          namespaces: namespacesMap,
          maxOutputChars,
        },
        resourceLimits: {
          maxOldGenerationSizeMb: 128,
          maxYoungGenerationSizeMb: 32,
        },
      });

      const finish = (res: CodeModeExecuteResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        worker.terminate().catch(() => {});
        resolve(res);
      };

      const timer = setTimeout(() => {
        finish({
          ok: false,
          logs: [],
          error: `Code Mode execution timed out after ${timeoutMs}ms`,
          rpcCalls,
          durationMs: Date.now() - startedAt,
        });
      }, timeoutMs);

      worker.on("message", async (msg: Record<string, unknown>) => {
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "done") {
          finish({
            ok: Boolean(msg.ok),
            logs: Array.isArray(msg.logs) ? msg.logs.map(String) : [],
            result: msg.result,
            error: typeof msg.error === "string" ? msg.error : undefined,
            rpcCalls,
            durationMs: Date.now() - startedAt,
          });
          return;
        }
        if (msg.type === "rpc_call") {
          const id = msg.id;
          const namespace = String(msg.namespace ?? "");
          const toolName = String(msg.tool ?? "");
          const input = (msg.input && typeof msg.input === "object" ? msg.input : {}) as Record<string, unknown>;

          if (rpcCalls.length >= maxRpcCalls) {
            const err = `Code Mode RPC call limit (${maxRpcCalls}) exceeded`;
            rpcCalls.push({ namespace, tool: toolName, ok: false, error: err });
            worker.postMessage({ type: "rpc_result", id, error: err });
            return;
          }

          const binding = bindingIndex.get(`${namespace}.${toolName}`);
          if (!binding) {
            const err = `Unknown Code Mode binding: codemode.${namespace}.${toolName}`;
            rpcCalls.push({ namespace, tool: toolName, ok: false, error: err });
            worker.postMessage({ type: "rpc_result", id, error: err });
            return;
          }

          // Enforce Yokerun PreToolUse hooks before dispatching any RPC call
          if (this.hooks?.PreToolUse?.length) {
            const pre = runLifecycleHooks(this.hooks, "PreToolUse", this.workspaceRoot, {
              tool: binding.fullToolName,
              sessionId: ctx.sessionId,
              runId: ctx.runId,
            });
            if (pre.blocked) {
              const err = `Blocked by PreToolUse hook: ${pre.blockReason ?? binding.fullToolName}`;
              rpcCalls.push({ namespace, tool: toolName, ok: false, error: err });
              worker.postMessage({ type: "rpc_result", id, error: err });
              return;
            }
          }

          try {
            const res = await this.toolRouter.executeTool(
              `cm_rpc_${id}`,
              binding.fullToolName,
              input,
              ctx
            );
            if (this.hooks?.PostToolUse?.length) {
              runLifecycleHooks(this.hooks, "PostToolUse", this.workspaceRoot, {
                tool: binding.fullToolName,
                sessionId: ctx.sessionId,
                runId: ctx.runId,
              });
            }
            if (res.error) {
              rpcCalls.push({ namespace, tool: toolName, ok: false, error: res.error });
              worker.postMessage({ type: "rpc_result", id, error: res.error });
            } else {
              rpcCalls.push({ namespace, tool: toolName, ok: true });
              worker.postMessage({ type: "rpc_result", id, result: res.output });
            }
          } catch (err) {
            const msgErr = err instanceof Error ? err.message : String(err);
            rpcCalls.push({ namespace, tool: toolName, ok: false, error: msgErr });
            worker.postMessage({ type: "rpc_result", id, error: msgErr });
          }
        }
      });

      worker.on("error", (err) => {
        finish({
          ok: false,
          logs: [],
          error: err instanceof Error ? err.message : String(err),
          rpcCalls,
          durationMs: Date.now() - startedAt,
        });
      });

      worker.on("exit", (exitCode) => {
        if (!settled) {
          finish({
            ok: false,
            logs: [],
            error: `Code Mode sandbox exited unexpectedly (code ${exitCode})`,
            rpcCalls,
            durationMs: Date.now() - startedAt,
          });
        }
      });
    });
  }

  /**
   * Registers `codemode_search` and `codemode_execute` on the tool router.
   */
  registerTools(): void {
    const searchTool: RegisteredTool = {
      name: "codemode_search",
      description:
        "Discover connected MCP and workspace Code Mode APIs on demand. Returns typed TypeScript signatures for `codemode.<namespace>.<tool>(input)` without bloating context.",
      readOnly: true,
      parameters: {
        type: "object",
        properties: {
          namespace: { type: "string", description: "Optional namespace (MCP server name or 'workspace')." },
          query: { type: "string", description: "Optional keyword filter across tool names and descriptions." },
          limit: { type: "number", description: "Max tools to return (default 50)." },
        },
      },
      execute: async (input): Promise<ToolExecutionResult> => {
        const res = this.generateTypeScriptApi({
          namespace: typeof input.namespace === "string" ? input.namespace : undefined,
          query: typeof input.query === "string" ? input.query : undefined,
          limit: typeof input.limit === "number" ? input.limit : undefined,
        });
        return { output: res };
      },
    };

    const executeTool: RegisteredTool = {
      name: "codemode_execute",
      description:
        "Execute TypeScript/JavaScript inside an isolated sandbox (no network, fs, or env access) with typed `codemode.<namespace>.<tool>(input)` RPC bindings. Chain multiple tool calls and print only the final summary via `console.log()` or `return`.",
      readOnly: false,
      parameters: {
        type: "object",
        properties: {
          code: { type: "string", description: "Async JS/TS script body calling `await codemode.<ns>.<tool>(...)`." },
          timeoutMs: { type: "number", description: "Execution timeout in ms (default 30000, max 120000)." },
        },
        required: ["code"],
      },
      execute: async (input, ctx): Promise<ToolExecutionResult> => {
        const code = String(input.code ?? "").trim();
        if (!code) return { output: null, error: "codemode_execute requires non-empty `code`." };
        const res = await this.executeCode(code, ctx, {
          timeoutMs: typeof input.timeoutMs === "number" ? input.timeoutMs : undefined,
        });
        if (!res.ok) {
          return { output: res, error: res.error ?? "Code Mode execution failed" };
        }
        return { output: res };
      },
    };

    this.toolRouter.registerCustomTool(searchTool);
    this.toolRouter.registerCustomTool(executeTool);
    this.toolRouter.setCodeMode(this.mode);
  }
}

export function formatCodeModeSummary(workspaceRoot: string, mode: CodeModeSetting, namespaces: string[]): string {
  return `Code Mode (${mode}) in ${path.basename(workspaceRoot)}: ${namespaces.length} namespace(s) [${namespaces.join(", ") || "none"}]`;
}
