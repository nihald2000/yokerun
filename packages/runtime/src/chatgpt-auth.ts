import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

export const CHATGPT_AUTH_DEFAULTS = {
  authorizeUrl: "https://auth.openai.com/api/accounts/authorize",
  tokenUrl: "https://auth.openai.com/api/accounts/oauth/token",
  jwksUrl: "https://auth.openai.com/.well-known/jwks.json",
  apiBaseUrl: "https://api.openai.com/v1",
  usageUrl: "https://chatgpt.com/#settings/Usage",
  dynamicClientId: "dynamic_agent_client",
  agentNameHint: "Yokerun",
  scopes: [
    "openid",
    "profile",
    "email",
    "offline_access",
    "resource.invoke",
    "chatgpt.tokens.use.direct",
  ],
  planUsageScope: "chatgpt.tokens.use.direct",
} as const;

export interface ChatGptProfile {
  id: string;
  clientId: string;
  sub: string;
  email?: string;
  name?: string;
  issuer: string;
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  grantedScopes: string[];
  sharing: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ChatGptProfileSummary {
  id: string;
  clientId: string;
  email?: string;
  name?: string;
  sharing: boolean;
  active: boolean;
  expiresAt: number;
  updatedAt: string;
}

interface HostIdRecord {
  ext_agent_host_id: string;
  createdAt: string;
}

interface AuthStoreFile {
  activeProfileId: string | null;
  pendingRegistrations?: Record<string, { clientId: string; updatedAt: string }>;
  profiles: Record<string, ChatGptProfile>;
}

export interface ChatGptAuthConfig {
  authDir?: string;
  authorizeUrl?: string;
  tokenUrl?: string;
  jwksUrl?: string;
  apiBaseUrl?: string;
  agentNameHint?: string;
  fetchImpl?: typeof fetch;
  openBrowser?: (url: string) => void;
  callbackPort?: number;
  callbackTimeoutMs?: number;
}

function base64UrlEncode(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlDecode(str: string): Buffer {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (str.length % 4)) % 4);
  return Buffer.from(padded, "base64");
}

function writePrivateJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, filePath);
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // best effort
    }
  }
}

export function createPkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = base64UrlEncode(crypto.randomBytes(48));
  const codeChallenge = base64UrlEncode(crypto.createHash("sha256").update(codeVerifier).digest());
  return { codeVerifier, codeChallenge };
}

export function openSystemBrowser(url: string): void {
  if (process.platform === "darwin") {
    execFile("open", [url], () => {});
  } else if (process.platform === "win32") {
    execFile("cmd", ["/c", "start", "", url], () => {});
  } else {
    execFile("xdg-open", [url], () => {});
  }
}

export function resolveChatGptAuthDir(explicit?: string): string {
  if (explicit) return path.resolve(explicit);
  if (process.env.YOKERUN_AUTH_DIR?.trim()) return path.resolve(process.env.YOKERUN_AUTH_DIR.trim());
  return path.join(os.homedir(), ".yokerun");
}

interface JwkKey {
  kid?: string;
  kty: string;
  alg?: string;
  n?: string;
  e?: string;
  crv?: string;
  x?: string;
  y?: string;
}

export class ChatGptAuthManager {
  private readonly authDir: string;
  private readonly hostFile: string;
  private readonly storeFile: string;
  private readonly authorizeUrl: string;
  private readonly tokenUrl: string;
  private readonly jwksUrl: string;
  private readonly apiBaseUrl: string;
  private readonly agentNameHint: string;
  private readonly fetchImpl: typeof fetch;
  private readonly openBrowser: (url: string) => void;
  private readonly callbackPort: number;
  private readonly callbackTimeoutMs: number;

  constructor(cfg: ChatGptAuthConfig = {}) {
    this.authDir = resolveChatGptAuthDir(cfg.authDir);
    this.hostFile = path.join(this.authDir, "chatgpt-host.json");
    this.storeFile = path.join(this.authDir, "chatgpt-auth.json");
    this.authorizeUrl = cfg.authorizeUrl ?? process.env.YOKERUN_SIWC_AUTHORIZE_URL ?? CHATGPT_AUTH_DEFAULTS.authorizeUrl;
    this.tokenUrl = cfg.tokenUrl ?? process.env.YOKERUN_SIWC_TOKEN_URL ?? CHATGPT_AUTH_DEFAULTS.tokenUrl;
    this.jwksUrl = cfg.jwksUrl ?? process.env.YOKERUN_SIWC_JWKS_URL ?? CHATGPT_AUTH_DEFAULTS.jwksUrl;
    this.apiBaseUrl = cfg.apiBaseUrl ?? process.env.YOKERUN_SIWC_API_BASE_URL ?? CHATGPT_AUTH_DEFAULTS.apiBaseUrl;
    this.agentNameHint = cfg.agentNameHint ?? CHATGPT_AUTH_DEFAULTS.agentNameHint;
    this.fetchImpl = cfg.fetchImpl ?? fetch;
    this.openBrowser = cfg.openBrowser ?? openSystemBrowser;
    this.callbackPort = cfg.callbackPort ?? 0;
    this.callbackTimeoutMs = cfg.callbackTimeoutMs ?? 180_000;
  }

  /**
   * Generates a persistent `urn:uuid:...` installation host ID once and reuses it across restarts and profiles.
   */
  getOrCreateHostId(): string {
    try {
      if (fs.existsSync(this.hostFile)) {
        const parsed = JSON.parse(fs.readFileSync(this.hostFile, "utf8")) as Partial<HostIdRecord>;
        if (typeof parsed.ext_agent_host_id === "string" && parsed.ext_agent_host_id.startsWith("urn:")) {
          return parsed.ext_agent_host_id;
        }
      }
    } catch {
      // regenerate if corrupted
    }
    const id = `urn:uuid:${crypto.randomUUID()}`;
    writePrivateJson(this.hostFile, {
      ext_agent_host_id: id,
      createdAt: new Date().toISOString(),
    });
    return id;
  }

  private readStore(): AuthStoreFile {
    try {
      if (fs.existsSync(this.storeFile)) {
        const parsed = JSON.parse(fs.readFileSync(this.storeFile, "utf8")) as Partial<AuthStoreFile>;
        return {
          activeProfileId: parsed.activeProfileId ?? null,
          pendingRegistrations: parsed.pendingRegistrations ?? {},
          profiles: parsed.profiles ?? {},
        };
      }
    } catch {
      // fall through
    }
    return { activeProfileId: null, pendingRegistrations: {}, profiles: {} };
  }

  private writeStore(store: AuthStoreFile): void {
    writePrivateJson(this.storeFile, store);
  }

  private persistRegistrationClientId(profileKey: string, clientId: string): void {
    const store = this.readStore();
    store.pendingRegistrations = store.pendingRegistrations ?? {};
    store.pendingRegistrations[profileKey] = {
      clientId,
      updatedAt: new Date().toISOString(),
    };
    this.writeStore(store);
  }

  buildAuthorizationUrl(opts: {
    redirectUri: string;
    state: string;
    nonce: string;
    codeChallenge: string;
    existingClientId?: string;
  }): string {
    const hostId = this.getOrCreateHostId();
    const isNewRegistration = !opts.existingClientId;
    const url = new URL(this.authorizeUrl);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", opts.existingClientId ?? CHATGPT_AUTH_DEFAULTS.dynamicClientId);
    url.searchParams.set("redirect_uri", opts.redirectUri);
    url.searchParams.set("scope", CHATGPT_AUTH_DEFAULTS.scopes.join(" "));
    url.searchParams.set("resource", this.apiBaseUrl);
    url.searchParams.set("state", opts.state);
    url.searchParams.set("nonce", opts.nonce);
    url.searchParams.set("code_challenge", opts.codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("ext_agent_host_id", hostId);
    if (isNewRegistration) {
      url.searchParams.set("agent_name_hint", this.agentNameHint);
    }
    return url.toString();
  }

  async verifyIdToken(
    idToken: string,
    expectedAudience: string,
    expectedNonce: string
  ): Promise<{ sub: string; email?: string; name?: string; iss: string }> {
    const parts = idToken.split(".");
    if (parts.length !== 3) {
      throw new Error("Invalid id_token: malformed JWT.");
    }
    const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
    const header = JSON.parse(base64UrlDecode(headerB64).toString("utf8")) as { alg?: string; kid?: string };
    const payload = JSON.parse(base64UrlDecode(payloadB64).toString("utf8")) as {
      iss?: string;
      sub?: string;
      aud?: string | string[];
      exp?: number;
      nonce?: string;
      email?: string;
      name?: string;
    };

    if (!payload.sub || !payload.iss) {
      throw new Error("Invalid id_token: missing sub or iss claim.");
    }
    const audList = Array.isArray(payload.aud) ? payload.aud : payload.aud ? [payload.aud] : [];
    if (!audList.includes(expectedAudience)) {
      throw new Error(`Invalid id_token: audience mismatch (expected ${expectedAudience}).`);
    }
    if (payload.nonce !== expectedNonce) {
      throw new Error("Invalid id_token: nonce mismatch.");
    }
    if (typeof payload.exp === "number" && payload.exp * 1000 < Date.now() - 30_000) {
      throw new Error("Invalid id_token: token is expired.");
    }

    // Verify JWT signature against JWKS
    const jwksRes = await this.fetchImpl(this.jwksUrl);
    if (!jwksRes.ok) {
      throw new Error(`Failed to fetch JWKS (${jwksRes.status}) from ${this.jwksUrl}`);
    }
    const jwks = (await jwksRes.json()) as { keys?: JwkKey[] };
    const keys = jwks.keys ?? [];
    const matched = header.kid ? keys.find((k) => k.kid === header.kid) : keys[0];
    if (!matched) {
      throw new Error(`No matching JWK found for kid=${header.kid ?? "(none)"}`);
    }
    const keyObj = crypto.createPublicKey({ key: matched as unknown as crypto.JsonWebKey, format: "jwk" });
    const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, "utf8");
    const signature = base64UrlDecode(sigB64);

    let verified = false;
    if (header.alg === "RS256") {
      verified = crypto.verify("sha256", signingInput, keyObj, signature);
    } else if (header.alg === "ES256") {
      verified = crypto.verify("sha256", signingInput, { key: keyObj, dsaEncoding: "ieee-p1363" }, signature);
    } else {
      throw new Error(`Unsupported id_token signing algorithm: ${header.alg ?? "unknown"}`);
    }
    if (!verified) {
      throw new Error("Invalid id_token: cryptographic signature verification failed.");
    }

    return {
      sub: payload.sub,
      email: payload.email,
      name: payload.name,
      iss: payload.iss,
    };
  }

  /**
   * Runs the full IPv4 loopback OAuth 2.0 PKCE + dynamic registration flow.
   */
  async signIn(opts?: {
    profileId?: string;
    newProfile?: boolean;
    onAuthorizeUrl?: (url: string) => void;
    noBrowser?: boolean;
  }): Promise<ChatGptProfile> {
    const store = this.readStore();
    const existingProfile =
      !opts?.newProfile && opts?.profileId ? store.profiles[opts.profileId] : undefined;
    const profileKey = existingProfile?.id ?? `chatgpt_${crypto.randomUUID().slice(0, 8)}`;
    const existingClientId =
      existingProfile?.clientId ??
      (!opts?.newProfile ? store.pendingRegistrations?.[profileKey]?.clientId : undefined);

    const { codeVerifier, codeChallenge } = createPkcePair();
    const state = base64UrlEncode(crypto.randomBytes(24));
    const nonce = base64UrlEncode(crypto.randomBytes(24));

    let resolveCallback!: (v: { code: string; clientId: string; scope?: string }) => void;
    let rejectCallback!: (err: Error) => void;
    const callbackPromise = new Promise<{ code: string; clientId: string; scope?: string }>((res, rej) => {
      resolveCallback = res;
      rejectCallback = rej;
    });

    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      if (reqUrl.pathname !== "/auth/callback") {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("Not found");
        return;
      }
      const errParam = reqUrl.searchParams.get("error");
      if (errParam) {
        const desc = reqUrl.searchParams.get("error_description") ?? errParam;
        res.writeHead(400, { "content-type": "text/html" });
        res.end("<h1>Yokerun sign-in cancelled</h1><p>You can close this tab.</p>");
        rejectCallback(new Error(`ChatGPT authorization denied: ${desc}`));
        return;
      }
      const returnedState = reqUrl.searchParams.get("state");
      const code = reqUrl.searchParams.get("code");
      const returnedClientId = reqUrl.searchParams.get("client_id") ?? existingClientId;
      const scope = reqUrl.searchParams.get("scope") ?? undefined;
      if (!code || returnedState !== state) {
        res.writeHead(400, { "content-type": "text/html" });
        res.end("<h1>Invalid OAuth state</h1>");
        rejectCallback(new Error("OAuth callback state mismatch or missing authorization code."));
        return;
      }
      if (!returnedClientId || returnedClientId === CHATGPT_AUTH_DEFAULTS.dynamicClientId) {
        res.writeHead(400, { "content-type": "text/html" });
        res.end("<h1>Missing issued client_id</h1>");
        rejectCallback(new Error("OpenAI did not return a registered client_id on callback."));
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<h1>Signed in to Yokerun</h1><p>Authentication succeeded. You can close this browser tab.</p>");
      resolveCallback({ code, clientId: returnedClientId, scope });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.callbackPort, "127.0.0.1", () => resolve());
    });

    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : this.callbackPort;
    const redirectUri = `http://127.0.0.1:${port}/auth/callback`;
    const authUrl = this.buildAuthorizationUrl({
      redirectUri,
      state,
      nonce,
      codeChallenge,
      existingClientId,
    });

    const timer = setTimeout(() => {
      rejectCallback(new Error("Timed out waiting for ChatGPT OAuth callback."));
    }, this.callbackTimeoutMs);

    try {
      opts?.onAuthorizeUrl?.(authUrl);
      if (!opts?.noBrowser) {
        this.openBrowser(authUrl);
      }

      const cb = await callbackPromise;
      // Save issued client_id immediately before exchanging code so retries reuse registration
      this.persistRegistrationClientId(profileKey, cb.clientId);

      const tokenRes = await this.fetchImpl(this.tokenUrl, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: cb.clientId,
          code: cb.code,
          code_verifier: codeVerifier,
          redirect_uri: redirectUri,
          resource: this.apiBaseUrl,
        }).toString(),
      });
      if (!tokenRes.ok) {
        const text = await tokenRes.text();
        throw new Error(`ChatGPT token exchange failed (${tokenRes.status}): ${text.slice(0, 300)}`);
      }
      const tokenData = (await tokenRes.json()) as {
        access_token?: string;
        refresh_token?: string;
        id_token?: string;
        expires_in?: number;
        scope?: string;
      };
      if (!tokenData.access_token || !tokenData.id_token) {
        throw new Error("ChatGPT token response missing access_token or id_token.");
      }

      const identity = await this.verifyIdToken(tokenData.id_token, cb.clientId, nonce);
      const scopeStr = tokenData.scope ?? cb.scope ?? "";
      const grantedScopes = scopeStr.split(/\s+/).filter(Boolean);
      const sharing = grantedScopes.includes(CHATGPT_AUTH_DEFAULTS.planUsageScope);
      const nowIso = new Date().toISOString();

      const profile: ChatGptProfile = {
        id: profileKey,
        clientId: cb.clientId,
        sub: identity.sub,
        email: identity.email,
        name: identity.name,
        issuer: identity.iss,
        accessToken: tokenData.access_token,
        refreshToken: tokenData.refresh_token,
        expiresAt: Date.now() + (tokenData.expires_in ?? 3600) * 1000,
        grantedScopes,
        sharing,
        createdAt: existingProfile?.createdAt ?? nowIso,
        updatedAt: nowIso,
      };

      const latest = this.readStore();
      latest.profiles[profile.id] = profile;
      latest.activeProfileId = profile.id;
      if (latest.pendingRegistrations) {
        delete latest.pendingRegistrations[profileKey];
      }
      this.writeStore(latest);
      return profile;
    } finally {
      clearTimeout(timer);
      server.close();
    }
  }

  listProfiles(): ChatGptProfileSummary[] {
    const store = this.readStore();
    return Object.values(store.profiles).map((p) => ({
      id: p.id,
      clientId: p.clientId,
      email: p.email,
      name: p.name,
      sharing: p.sharing,
      active: store.activeProfileId === p.id,
      expiresAt: p.expiresAt,
      updatedAt: p.updatedAt,
    }));
  }

  getActiveProfile(): ChatGptProfile | null {
    const store = this.readStore();
    if (!store.activeProfileId) return null;
    return store.profiles[store.activeProfileId] ?? null;
  }

  selectProfile(profileId: string): ChatGptProfile {
    const store = this.readStore();
    const profile = store.profiles[profileId];
    if (!profile) {
      throw new Error(`ChatGPT profile not found: ${profileId}`);
    }
    store.activeProfileId = profileId;
    this.writeStore(store);
    return profile;
  }

  logout(profileId?: string): { removed: string | null } {
    const store = this.readStore();
    const targetId = profileId ?? store.activeProfileId;
    if (!targetId || !store.profiles[targetId]) {
      return { removed: null };
    }
    // Keep client registration in pendingRegistrations so re-login reuses clientId
    const prof = store.profiles[targetId]!;
    store.pendingRegistrations = store.pendingRegistrations ?? {};
    store.pendingRegistrations[targetId] = {
      clientId: prof.clientId,
      updatedAt: new Date().toISOString(),
    };
    delete store.profiles[targetId];
    if (store.activeProfileId === targetId) {
      const remaining = Object.keys(store.profiles);
      store.activeProfileId = remaining[0] ?? null;
    }
    this.writeStore(store);
    return { removed: targetId };
  }

  async getValidAccessToken(profileId?: string): Promise<{ token: string; profile: ChatGptProfile }> {
    const store = this.readStore();
    const targetId = profileId ?? store.activeProfileId;
    const profile = targetId ? store.profiles[targetId] : undefined;
    if (!profile) {
      throw new Error("Not signed in with ChatGPT. Run `yoke auth login` first.");
    }
    if (!profile.sharing) {
      throw new Error(
        `ChatGPT profile ${profile.email ?? profile.id} does not have ChatGPT plan usage enabled (missing ${CHATGPT_AUTH_DEFAULTS.planUsageScope}). Reconnect with \`yoke auth login\`.`
      );
    }

    if (Date.now() < profile.expiresAt - 60_000) {
      return { token: profile.accessToken, profile };
    }

    if (!profile.refreshToken) {
      throw new Error("ChatGPT session expired and no refresh token is available. Run `yoke auth login`.");
    }

    const res = await this.fetchImpl(this.tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: profile.clientId,
        refresh_token: profile.refreshToken,
        resource: this.apiBaseUrl,
      }).toString(),
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`ChatGPT token refresh failed (${res.status}): ${text.slice(0, 240)}. Run \`yoke auth login\`.`);
    }
    const data = (await res.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
    };
    if (!data.access_token) {
      throw new Error("ChatGPT refresh response missing access_token.");
    }
    profile.accessToken = data.access_token;
    if (data.refresh_token) profile.refreshToken = data.refresh_token;
    profile.expiresAt = Date.now() + (data.expires_in ?? 3600) * 1000;
    if (data.scope) {
      profile.grantedScopes = data.scope.split(/\s+/).filter(Boolean);
      profile.sharing = profile.grantedScopes.includes(CHATGPT_AUTH_DEFAULTS.planUsageScope);
    }
    profile.updatedAt = new Date().toISOString();
    store.profiles[profile.id] = profile;
    this.writeStore(store);
    return { token: profile.accessToken, profile };
  }

  async discoverModels(profileId?: string): Promise<string[]> {
    const { token } = await this.getValidAccessToken(profileId);
    const res = await this.fetchImpl(`${this.apiBaseUrl.replace(/\/$/, "")}/models`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (res.status === 429) {
      throw new Error(
        `ChatGPT plan usage limit reached. Review limits at ${CHATGPT_AUTH_DEFAULTS.usageUrl} (or run \`yoke auth usage\`).`
      );
    }
    if (!res.ok) {
      throw new Error(`Failed to list ChatGPT models (${res.status}).`);
    }
    const json = (await res.json()) as { data?: Array<{ id?: string; slug?: string }> };
    return (json.data ?? []).map((m) => m.slug ?? m.id ?? "").filter(Boolean);
  }
}
