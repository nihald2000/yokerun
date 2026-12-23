import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DockerSandboxProvider,
  getActiveSandboxDaemon,
  LocalSandboxProvider,
  SrtLocalSandboxProvider,
  type SandboxHandle,
  type SandboxProvider,
  type SandboxSpec,
} from "@yokerun/core";

export type YokerunSandboxBackend = "local" | "landlock" | "srt-local" | "docker" | "modal";

export interface LandlockHandleInfo {
  id: string;
  sessionId: string;
  port: number;
  sessionKey: string;
  osEnforced: boolean;
  tmpDir: string;
  proc: ChildProcess;
  fileFallbackHandle: SandboxHandle;
}

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on("error", reject);
  });
}

export function locateLandlockBinary(): string | null {
  const envBin = process.env.YOKERUN_SANDBOXD_BIN?.trim();
  if (envBin && fs.existsSync(envBin)) return envBin;

  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(__dirname, "..", "..", "..");
  const candidates = [
    path.join(repoRoot, "crates", "yokerun-sandboxd", "target", "release", "yokerun-sandboxd"),
    path.join(repoRoot, "crates", "yokerun-sandboxd", "target", "debug", "yokerun-sandboxd"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

async function waitForHealth(
  port: number,
  timeoutMs = 5000
): Promise<{ ok: boolean; osEnforced: boolean }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) {
        const json = (await res.json()) as { ok?: boolean; osEnforced?: boolean };
        return { ok: true, osEnforced: Boolean(json.osEnforced) };
      }
    } catch {
      // still booting
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  return { ok: false, osEnforced: false };
}

function normalizeSpec(spec: SandboxSpec): SandboxSpec {
  const workspacePath = spec.workspace.hostPath ?? spec.workspace.path ?? process.cwd();
  return {
    ...spec,
    workspace: {
      ...spec.workspace,
      hostPath: workspacePath,
      path: spec.workspace.path ?? workspacePath,
    },
    policy: spec.policy ?? {
      version: 1 as const, runId: "run-default", phase: "agent" as const, network: { mode: "none" as const, allowedDomains: [], allowedMethods: [], deniedResolvedAddresses: [], headerInjectionRules: [] }, filesystem: { denyRead: [], allowRead: [workspacePath], allowWrite: [workspacePath], mandatoryDeny: [] },
    },
  };
}

/**
 * Multi-backend sandbox router supporting:
 * - `local` (in-process daemon, zero external deps)
 * - `landlock` (native Rust `crates/yokerun-sandboxd` OS-enforced confinement on Linux)
 * - `srt-local` (OS Seatbelt / bubblewrap)
 * - `docker` (container-isolated sandbox)
 * - `modal` (remote cloud sandbox)
 */
export class SandboxBackendRouter {
  private localProvider = new LocalSandboxProvider();
  private srtProvider = new SrtLocalSandboxProvider();
  private dockerProvider = new DockerSandboxProvider();

  private activeHandles = new Map<string, { backend: YokerunSandboxBackend; handle: SandboxHandle }>();
  private landlockHandles = new Map<string, LandlockHandleInfo>();

  isOsEnforced(backend: YokerunSandboxBackend): boolean {
    return backend !== "local";
  }

  private getCoreProvider(backend: YokerunSandboxBackend): SandboxProvider {
    switch (backend) {
      case "docker":
        return this.dockerProvider;
      case "srt-local":
        return this.srtProvider;
      case "modal":
        throw new Error(
          "Modal sandbox backend requires programmatic ModalApi credentials/store configuration. Use --sandbox local, landlock, srt-local, or docker in standalone CLI mode."
        );
      case "local":
      default:
        return this.localProvider;
    }
  }

  async create(backend: YokerunSandboxBackend, rawSpec: SandboxSpec): Promise<{ id: string; osEnforced: boolean }> {
    const spec = normalizeSpec(rawSpec);

    if (backend === "landlock") {
      const bin = locateLandlockBinary();
      if (!bin || process.platform !== "linux") {
        throw new Error(
          "Landlock sandbox requires Linux and compiled crates/yokerun-sandboxd (run `npm run sandboxd:build`)."
        );
      }
      const port = await findFreePort();
      const sessionKey = crypto.randomBytes(24).toString("hex");
      const workspacePath = spec.workspace.hostPath ?? spec.workspace.path ?? process.cwd();
      const tmpDir = path.join(os.tmpdir(), `yokerun-ll-${crypto.randomUUID().slice(0, 8)}`);
      fs.mkdirSync(tmpDir, { recursive: true });

      let stderrBuf = "";
      const proc = spawn(bin, [], {
        env: {
          ...process.env,
          YOKERUN_SESSION_KEY: sessionKey,
          YOKERUN_WORKSPACE_ROOT: workspacePath,
          YOKERUN_SANDBOXD_HOST: "127.0.0.1",
          PORT: String(port),
          YOKERUN_SANDBOXD_TMP: tmpDir,
        },
        stdio: ["ignore", "ignore", "pipe"],
      });
      proc.stderr?.on("data", (chunk: Buffer) => {
        stderrBuf += chunk.toString("utf8");
      });

      try {
        const health = await waitForHealth(port);
        if (!health.ok) {
          throw new Error(
            `yokerun-sandboxd failed to become healthy on 127.0.0.1:${port}${stderrBuf ? `: ${stderrBuf.trim()}` : ""}`
          );
        }

        // Pair with an in-process file/checkpoint daemon while routing /exec to the Landlock daemon
        const fileFallbackHandle = await this.localProvider.create(spec);
        const id = `ll_${crypto.randomUUID().slice(0, 10)}`;
        this.landlockHandles.set(id, {
          id,
          sessionId: spec.sessionId,
          port,
          sessionKey,
          osEnforced: health.osEnforced,
          tmpDir,
          proc,
          fileFallbackHandle,
        });
        return { id, osEnforced: health.osEnforced };
      } catch (err) {
        proc.kill("SIGKILL");
        proc.unref();
        fs.rmSync(tmpDir, { recursive: true, force: true });
        throw err;
      }
    }

    const provider = this.getCoreProvider(backend);
    const handle = await provider.create(spec);
    this.activeHandles.set(handle.id, { backend, handle });
    return { id: handle.id, osEnforced: Boolean(provider.capabilities.osEnforced) };
  }

  async request(
    handleId: string,
    method: string,
    reqPath: string,
    body?: Record<string, unknown>
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const ll = this.landlockHandles.get(handleId);
    if (ll) {
      // Route shell execution & health directly to the OS-confined Rust Landlock daemon
      if (reqPath === "/exec" || reqPath === "/exec/stream" || reqPath === "/health") {
        const res = await fetch(`http://127.0.0.1:${ll.port}${reqPath}`, {
          method,
          headers: {
            "content-type": "application/json",
            "x-session-key": ll.sessionKey,
          },
          body: body ? JSON.stringify(body) : undefined,
        });
        const text = await res.text();
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(text) as Record<string, unknown>;
        } catch {
          parsed = { raw: text };
        }
        return { status: res.status, body: parsed };
      }
      // Route workspace file / checkpoint APIs through the paired local daemon
      const fileDaemon = getActiveSandboxDaemon(ll.fileFallbackHandle.id);
      if (!fileDaemon) {
        return { status: 404, body: { error: `Sandbox file daemon not found: ${handleId}` } };
      }
      const headers: Record<string, string | undefined> = fileDaemon.config.sessionKey
        ? { "x-session-key": fileDaemon.config.sessionKey }
        : {};
      return fileDaemon.handleRequest(method, reqPath, headers, body);
    }

    const daemon = getActiveSandboxDaemon(handleId);
    if (!daemon) {
      return { status: 404, body: { error: `Sandbox not found: ${handleId}` } };
    }
    const headers: Record<string, string | undefined> = daemon.config.sessionKey
      ? { "x-session-key": daemon.config.sessionKey }
      : {};
    return daemon.handleRequest(method, reqPath, headers, body);
  }

  list(): Array<{ id: string; provider: string; sessionId: string; osEnforced: boolean }> {
    const out: Array<{ id: string; provider: string; sessionId: string; osEnforced: boolean }> = [];
    for (const h of this.landlockHandles.values()) {
      out.push({ id: h.id, provider: "landlock", sessionId: h.sessionId, osEnforced: h.osEnforced });
    }
    for (const entry of this.activeHandles.values()) {
      out.push({
        id: entry.handle.id,
        provider: entry.backend,
        sessionId: entry.handle.sessionId,
        osEnforced: this.isOsEnforced(entry.backend),
      });
    }
    return out;
  }

  async destroy(handleId: string): Promise<boolean> {
    const ll = this.landlockHandles.get(handleId);
    if (ll) {
      ll.proc.kill("SIGTERM");
      ll.proc.stderr?.destroy();
      ll.proc.unref();
      try {
        await this.localProvider.destroy(ll.fileFallbackHandle);
      } catch {
        // best-effort cleanup
      }
      fs.rmSync(ll.tmpDir, { recursive: true, force: true });
      this.landlockHandles.delete(handleId);
      return true;
    }
    const entry = this.activeHandles.get(handleId);
    if (!entry) return false;
    await this.getCoreProvider(entry.backend).destroy(entry.handle);
    this.activeHandles.delete(handleId);
    return true;
  }

  async destroyAll(): Promise<void> {
    for (const id of [...this.landlockHandles.keys()]) {
      await this.destroy(id);
    }
    for (const id of [...this.activeHandles.keys()]) {
      try {
        await this.destroy(id);
      } catch {
        // best-effort cleanup
      }
    }
  }
}
