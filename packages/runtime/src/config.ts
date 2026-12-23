import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ConfirmationPolicy, RunMode } from "@yokerun/sdk";
import type { Endpoint, ModelProfile } from "@yokerun/core";
import { CHATGPT_AUTH_DEFAULTS, ChatGptAuthManager } from "./chatgpt-auth.ts";
import type { CodeModeSetting } from "./codemode.ts";
import type { LifecycleHooksConfig } from "./hooks.ts";
import type { YokerunSandboxBackend } from "./sandbox-router.ts";

export interface McpServerEntry {
  command?: string;
  args?: string[];
  url?: string;
  headers?: Record<string, string>;
  env?: Record<string, string>;
}

export interface YokerunContextConfig {
  workingCap?: number;
  buffer?: number | string;
  reserveShare?: number;
  pruneProtectShare?: number;
  pruneMinReclaimShare?: number;
  protectedTools?: string[];
  autoCompact?: boolean;
  pruneBeforeCompact?: boolean;
}

export interface YokerunConfig {
  model: string;
  mode: RunMode;
  sandbox: YokerunSandboxBackend;
  confirmationPolicy: ConfirmationPolicy;
  budgetUsd?: number;
  maxIterations?: number;
  dataDir?: string;
  fallbackModels?: string[];
  providers?: Record<
    string,
    {
      baseUrl?: string;
      apiKeyEnv?: string;
    }
  >;
  mcpServers?: Record<string, McpServerEntry>;
  hooks?: LifecycleHooksConfig;
  codeMode?: CodeModeSetting;
  context?: YokerunContextConfig;
}

export const DEFAULT_YOKERUN_CONFIG: YokerunConfig = {
  model: "openai/gpt-4.1",
  mode: "task",
  sandbox: "local",
  confirmationPolicy: "risky",
};

function readJsonSafe(filePath: string): Partial<YokerunConfig> {
  try {
    if (!fs.existsSync(filePath)) return {};
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Partial<YokerunConfig>) : {};
  } catch {
    return {};
  }
}

export function resolveDataDir(workspaceRoot: string, explicitDataDir?: string): string {
  if (explicitDataDir) return path.resolve(explicitDataDir);
  if (process.env.YOKERUN_DATA_DIR?.trim()) return path.resolve(process.env.YOKERUN_DATA_DIR.trim());
  return path.join(workspaceRoot, ".yokerun");
}

export function loadYokerunConfig(workspaceRoot: string, overrides?: Partial<YokerunConfig>): YokerunConfig {
  const globalCfgPath = path.join(os.homedir(), ".yokerun", "config.json");
  const workspaceCfgPath = path.join(workspaceRoot, ".yokerun", "config.json");

  const globalCfg = readJsonSafe(globalCfgPath);
  const workspaceCfg = readJsonSafe(workspaceCfgPath);

  const envCfg: Partial<YokerunConfig> = {};
  if (process.env.YOKERUN_MODEL?.trim()) envCfg.model = process.env.YOKERUN_MODEL.trim();
  if (process.env.YOKERUN_SANDBOX?.trim()) {
    const sb = process.env.YOKERUN_SANDBOX.trim();
    if (sb === "local" || sb === "landlock" || sb === "srt-local" || sb === "docker" || sb === "modal") {
      envCfg.sandbox = sb;
    }
  }
  if (process.env.YOKERUN_MODE?.trim()) {
    const m = process.env.YOKERUN_MODE.trim();
    if (m === "chat" || m === "task" || m === "long_task" || m === "ask") {
      envCfg.mode = m;
    }
  }
  if (process.env.YOKERUN_CODE_MODE?.trim()) {
    const cm = process.env.YOKERUN_CODE_MODE.trim().toLowerCase();
    if (cm === "off" || cm === "mcp" || cm === "all") envCfg.codeMode = cm;
  }
  if (process.env.YOKERUN_BUDGET_USD?.trim()) {
    const parsed = Number.parseFloat(process.env.YOKERUN_BUDGET_USD);
    if (Number.isFinite(parsed) && parsed > 0) envCfg.budgetUsd = parsed;
  }

  return {
    ...DEFAULT_YOKERUN_CONFIG,
    ...globalCfg,
    ...workspaceCfg,
    ...envCfg,
    ...(overrides ?? {}),
  };
}

export function initWorkspaceConfig(workspaceRoot: string, force = false): { path: string; created: boolean } {
  const dir = path.join(workspaceRoot, ".yokerun");
  const cfgPath = path.join(dir, "config.json");
  fs.mkdirSync(dir, { recursive: true });
  if (fs.existsSync(cfgPath) && !force) {
    return { path: cfgPath, created: false };
  }
  const starter: YokerunConfig = {
    model: detectDefaultModelFromEnv(),
    mode: "task",
    sandbox: "local",
    confirmationPolicy: "risky",
    budgetUsd: 5,
    providers: {},
    mcpServers: {},
    hooks: {},
  };
  fs.writeFileSync(cfgPath, JSON.stringify(starter, null, 2) + "\n", "utf8");
  return { path: cfgPath, created: true };
}

export function detectDefaultModelFromEnv(): string {
  if (process.env.YOKERUN_MODEL?.trim()) return process.env.YOKERUN_MODEL.trim();
  const activeChatGpt = new ChatGptAuthManager().getActiveProfile();
  if (activeChatGpt?.sharing) return "chatgpt/gpt-5";
  if (process.env.ANTHROPIC_API_KEY?.trim()) return "anthropic/claude-sonnet-4-5";
  if (process.env.OPENAI_API_KEY?.trim()) return "openai/gpt-4.1";
  if (process.env.GEMINI_API_KEY?.trim()) return "google/gemini-2.5-pro";
  if (process.env.OPENROUTER_API_KEY?.trim()) return "openrouter/anthropic/claude-sonnet-4";
  if (process.env.OLLAMA_BASE_URL?.trim()) return "ollama/qwen2.5-coder:32b";
  return "mock/demo";
}

export function detectConfiguredProviders(): Array<{ provider: string; envVar: string; configured: boolean; detail?: string }> {
  const activeChatGpt = new ChatGptAuthManager().getActiveProfile();
  return [
    {
      provider: "chatgpt",
      envVar: "yoke auth login",
      configured: Boolean(activeChatGpt?.sharing),
      detail: activeChatGpt
        ? activeChatGpt.sharing
          ? `Using ChatGPT plan (${activeChatGpt.email ?? activeChatGpt.id})`
          : `Signed in (${activeChatGpt.email ?? activeChatGpt.id}), plan usage disabled`
        : undefined,
    },
    { provider: "openai", envVar: "OPENAI_API_KEY", configured: Boolean(process.env.OPENAI_API_KEY?.trim()) },
    { provider: "anthropic", envVar: "ANTHROPIC_API_KEY", configured: Boolean(process.env.ANTHROPIC_API_KEY?.trim()) },
    { provider: "google", envVar: "GEMINI_API_KEY", configured: Boolean(process.env.GEMINI_API_KEY?.trim()) },
    { provider: "openrouter", envVar: "OPENROUTER_API_KEY", configured: Boolean(process.env.OPENROUTER_API_KEY?.trim()) },
    { provider: "ollama", envVar: "OLLAMA_BASE_URL", configured: Boolean(process.env.OLLAMA_BASE_URL?.trim()) },
    { provider: "custom", envVar: "YOKERUN_BASE_URL", configured: Boolean(process.env.YOKERUN_BASE_URL?.trim()) },
  ];
}

export function createEnvEndpointResolver(config: YokerunConfig, chatgptAuth?: ChatGptAuthManager) {
  const authMgr = chatgptAuth ?? new ChatGptAuthManager();
  return async (_profile: ModelProfile, model: string): Promise<Endpoint> => {
    const slashIdx = model.indexOf("/");
    const prefix = slashIdx !== -1 ? model.slice(0, slashIdx).toLowerCase() : "";
    const upstreamModel = slashIdx !== -1 ? model.slice(slashIdx + 1) : model;

    if (prefix === "chatgpt") {
      const { token } = await authMgr.getValidAccessToken();
      return {
        baseUrl: process.env.YOKERUN_SIWC_API_BASE_URL?.trim() || CHATGPT_AUTH_DEFAULTS.apiBaseUrl,
        apiKey: token,
        model: upstreamModel,
      };
    }

    const custom = config.providers?.[prefix];
    if (custom?.baseUrl) {
      const apiKey = custom.apiKeyEnv ? process.env[custom.apiKeyEnv]?.trim() : undefined;
      return { baseUrl: custom.baseUrl, apiKey, model: upstreamModel };
    }

    if (process.env.YOKERUN_BASE_URL?.trim()) {
      return {
        baseUrl: process.env.YOKERUN_BASE_URL.trim(),
        apiKey: process.env.YOKERUN_API_KEY?.trim(),
        model: upstreamModel,
      };
    }

    if (prefix === "anthropic" || model.startsWith("claude-")) {
      return {
        baseUrl: process.env.ANTHROPIC_BASE_URL?.trim() || "https://api.anthropic.com/v1",
        apiKey: process.env.ANTHROPIC_API_KEY?.trim(),
        model: upstreamModel,
      };
    }

    if (prefix === "openrouter") {
      return {
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: process.env.OPENROUTER_API_KEY?.trim(),
        model: upstreamModel,
      };
    }

    if (prefix === "google" || prefix === "gemini") {
      return {
        baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
        apiKey: process.env.GEMINI_API_KEY?.trim() || process.env.GOOGLE_API_KEY?.trim(),
        model: upstreamModel,
      };
    }

    if (prefix === "ollama") {
      return {
        baseUrl: process.env.OLLAMA_BASE_URL?.trim() || "http://127.0.0.1:11434/v1",
        apiKey: "ollama",
        model: upstreamModel,
      };
    }

    return {
      baseUrl: process.env.OPENAI_BASE_URL?.trim() || "https://api.openai.com/v1",
      apiKey: process.env.OPENAI_API_KEY?.trim(),
      model: upstreamModel,
    };
  };
}
