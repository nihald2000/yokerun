import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { ChatGptAuthManager, runLifecycleHooks } from "@yokerun/runtime";
import { runYokerunCli } from "@yokerun/cli";

function makeGitWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yokerun-v13-test-"));
  execSync('git init -q && git config user.email "t@yokerun.dev" && git config user.name "Test"', { cwd: dir });
  fs.writeFileSync(path.join(dir, "README.txt"), "hello\n", "utf8");
  execSync('git add -A && git commit -q -m "init"', { cwd: dir });
  return dir;
}

function createCaptureIO() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      stdout: (c: string) => out.push(c),
      stderr: (c: string) => err.push(c),
      isTTY: false,
    },
  };
}

describe("Yokerun v1.3 Features (Sign in with ChatGPT, Worktrees, Hooks, Diff)", () => {
  it("completes Sign in with ChatGPT OAuth 2.0 PKCE + dynamic registration + RS256 JWKS + refresh + model discovery", async () => {
    const authDir = fs.mkdtempSync(path.join(os.tmpdir(), "yokerun-siwc-test-"));
    const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const jwk = {
      ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>),
      kid: "test-key-1",
      alg: "RS256",
      use: "sig",
    };

    const b64u = (buf: Buffer | string) =>
      Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
    const signJwt = (payload: Record<string, unknown>) => {
      const h = b64u(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "test-key-1" }));
      const p = b64u(JSON.stringify(payload));
      const sig = b64u(crypto.sign("sha256", Buffer.from(`${h}.${p}`), privateKey));
      return `${h}.${p}.${sig}`;
    };

    let lastNonce = "";
    const issuedClientId = "app_client_yokerun_01";
    let refreshCount = 0;

    const mockOAuth = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/jwks") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ keys: [jwk] }));
        return;
      }
      if (url.pathname === "/token" && req.method === "POST") {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          const params = new URLSearchParams(body);
          if (params.get("grant_type") === "refresh_token") {
            refreshCount++;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                access_token: `refreshed-tok-${refreshCount}`,
                refresh_token: "rt-2",
                expires_in: 3600,
                scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
              })
            );
            return;
          }
          assert.equal(params.get("client_id"), issuedClientId);
          assert.ok(params.get("code_verifier"));
          const idToken = signJwt({
            iss: "https://auth.openai.com",
            sub: "user_123",
            aud: issuedClientId,
            nonce: lastNonce,
            email: "dev@yokerun.dev",
            name: "Yokerun Dev",
            exp: Math.floor(Date.now() / 1000) + 3600,
          });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              access_token: "access-tok-1",
              refresh_token: "rt-1",
              id_token: idToken,
              expires_in: 10,
              scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
            })
          );
        });
        return;
      }
      if (url.pathname === "/v1/models") {
        assert.match(String(req.headers.authorization ?? ""), /^Bearer refreshed-tok-1$/);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "gpt-5" }, { id: "gpt-5-mini" }] }));
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((r) => mockOAuth.listen(0, "127.0.0.1", () => r()));
    const port = (mockOAuth.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;

    try {
      const auth = new ChatGptAuthManager({
        authDir,
        authorizeUrl: `${base}/authorize`,
        tokenUrl: `${base}/token`,
        jwksUrl: `${base}/jwks`,
        apiBaseUrl: `${base}/v1`,
        openBrowser: (authUrl) => {
          const parsed = new URL(authUrl);
          assert.equal(parsed.searchParams.get("client_id"), "dynamic_agent_client");
          assert.equal(parsed.searchParams.get("agent_name_hint"), "Yokerun");
          assert.match(parsed.searchParams.get("ext_agent_host_id") ?? "", /^urn:uuid:/);
          lastNonce = parsed.searchParams.get("nonce") ?? "";
          const cb = new URL(parsed.searchParams.get("redirect_uri")!);
          cb.searchParams.set("code", "auth-code-xyz");
          cb.searchParams.set("state", parsed.searchParams.get("state")!);
          cb.searchParams.set("client_id", issuedClientId);
          void fetch(cb.toString());
        },
      });

      const host1 = auth.getOrCreateHostId();
      const host2 = auth.getOrCreateHostId();
      assert.equal(host1, host2);

      const profile = await auth.signIn();
      assert.equal(profile.email, "dev@yokerun.dev");
      assert.equal(profile.sharing, true);
      assert.equal(profile.clientId, issuedClientId);

      // expires_in=10s is within the 60s refresh window -> triggers refresh_token rotation
      const models = await auth.discoverModels();
      assert.deepEqual(models, ["gpt-5", "gpt-5-mini"]);
      assert.equal(refreshCount, 1);

      const listed = auth.listProfiles();
      assert.equal(listed.length, 1);
      assert.equal(listed[0]?.active, true);

      const out = auth.logout();
      assert.equal(out.removed, profile.id);
      assert.equal(auth.listProfiles().length, 0);
    } finally {
      mockOAuth.close();
      fs.rmSync(authDir, { recursive: true, force: true });
    }
  });

  it("isolates tasks in git worktrees (`yoke run --worktree`, `yoke worktree ls|diff|apply|rm`)", async () => {
    const cwd = makeGitWorkspace();
    try {
      const cap = createCaptureIO();
      const runRes = await runYokerunCli(
        ["run", "Worktree test", "--worktree", "--mock", "--mode", "task", "--cwd", cwd, "--json"],
        { io: cap.io }
      );
      assert.equal(runRes.exitCode, 0);
      const wt = (runRes.data as any).worktree as { id: string; path: string; branch: string };
      assert.ok(wt?.id && fs.existsSync(wt.path));

      fs.writeFileSync(path.join(wt.path, "README.txt"), "hello from worktree\n", "utf8");
      assert.equal(fs.readFileSync(path.join(cwd, "README.txt"), "utf8"), "hello\n");

      const lsRes = await runYokerunCli(["worktree", "ls", "--cwd", cwd, "--json"]);
      assert.equal((lsRes.data as any).worktrees.length, 1);

      const diffRes = await runYokerunCli(["worktree", "diff", wt.id, "--cwd", cwd, "--json"]);
      assert.match(String((diffRes.data as any).patch), /hello from worktree/);

      const applyRes = await runYokerunCli(["worktree", "apply", wt.id, "--cwd", cwd, "--json"]);
      assert.equal((applyRes.data as any).applied, true);
      assert.equal(fs.readFileSync(path.join(cwd, "README.txt"), "utf8"), "hello from worktree\n");

      const rmRes = await runYokerunCli(["worktree", "rm", wt.id, "--cwd", cwd, "--json"]);
      assert.equal(rmRes.exitCode, 0);
      assert.equal((rmRes.data as any).removed, true);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("executes lifecycle hooks (PreToolUse, PreVerify blocking, OnComplete)", async () => {
    const cwd = makeGitWorkspace();
    const markerFile = path.join(cwd, "hook-ran.txt");
    fs.mkdirSync(path.join(cwd, ".yokerun"), { recursive: true });
    fs.writeFileSync(
      path.join(cwd, ".yokerun", "config.json"),
      JSON.stringify({
        model: "mock/demo",
        mode: "chat",
        sandbox: "local",
        confirmationPolicy: "risky",
        hooks: {
          OnComplete: [
            { command: `node -e "require('fs').writeFileSync('hook-ran.txt', process.env.YOKERUN_HOOK_EVENT)"` },
          ],
          PreVerify: [
            { command: `node -e "console.error('blocked by policy hook'); process.exit(1)"`, blockOnFail: true },
          ],
        },
      }),
      "utf8"
    );

    try {
      const cap = createCaptureIO();
      const runRes = await runYokerunCli(["run", "Trigger hook", "--mock", "--mode", "chat", "--cwd", cwd], {
        io: cap.io,
      });
      assert.equal(runRes.exitCode, 0);
      assert.equal(fs.readFileSync(markerFile, "utf8"), "OnComplete");

      const verRes = await runYokerunCli(["verify", "--cwd", cwd, "--json"]);
      assert.equal(verRes.exitCode, 1);
      assert.equal((verRes.data as any).verification.signature, "pre-verify-hook-blocked");

      const pre = runLifecycleHooks(
        { PreToolUse: [{ command: 'node -e "process.exit(1)"', matchTool: "^bash$", blockOnFail: true }] },
        "PreToolUse",
        cwd,
        { toolName: "bash" }
      );
      assert.equal(pre.blocked, true);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("inspects workspace diff and selectively reverts files via `yoke diff`", async () => {
    const cwd = makeGitWorkspace();
    try {
      fs.writeFileSync(path.join(cwd, "README.txt"), "modified content\n", "utf8");

      const diffRes = await runYokerunCli(["diff", "--cwd", cwd, "--json"]);
      assert.equal(diffRes.exitCode, 0);
      assert.equal((diffRes.data as any).files.length, 1);
      assert.match(String((diffRes.data as any).patch), /modified content/);

      const revRes = await runYokerunCli(["diff", "--revert", "README.txt", "--cwd", cwd, "--json"]);
      assert.equal(revRes.exitCode, 0);
      assert.equal((revRes.data as any).reverted, true);
      assert.equal(fs.readFileSync(path.join(cwd, "README.txt"), "utf8"), "hello\n");
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
