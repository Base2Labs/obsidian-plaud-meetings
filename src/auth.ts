import { Notice, requestUrl } from "obsidian";
import type PlaudMeetingsPlugin from "./main";
import { EMPTY_AUTH } from "./settings";
import { log } from "./logger";

/**
 * OAuth 2.1 + PKCE against Plaud's hosted MCP authorization server (mcp.plaud.ai),
 * the same server the official @plaud-ai/cli and @plaud-ai/mcp packages use.
 *
 * Mobile-safe: no local HTTP callback server. The redirect URI is an obsidian://
 * URL handled by registerObsidianProtocolHandler, which works on desktop, iOS and Android.
 * All HTTP goes through Obsidian's requestUrl (no CORS, works on mobile).
 */
export const PLAUD_BASE = "https://mcp.plaud.ai";
export const PROTOCOL_ACTION = "plaud-auth";
const REDIRECT_URI = `obsidian://${PROTOCOL_ACTION}`;
const RESOURCE = `${PLAUD_BASE}/mcp`;
const SCOPE = "files-all file-sources file-notes";
const CLIENT_NAME = "Obsidian Plaud Meetings";

function base64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomString(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base64url(bytes);
}

async function sha256Challenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

function oauthErrorText(text: string): string {
  try {
    const body = JSON.parse(text);
    if (typeof body.error === "string") {
      return body.error_description ? `${body.error} (${body.error_description})` : body.error;
    }
  } catch {
    /* not JSON */
  }
  return text.slice(0, 200);
}

export class AuthRequiredError extends Error {
  constructor() {
    super("Not connected to Plaud. Run 'Plaud: Connect account' or use the plugin settings.");
    this.name = "AuthRequiredError";
  }
}

export class PlaudAuth {
  private refreshInFlight: Promise<string> | null = null;

  constructor(private plugin: PlaudMeetingsPlugin) {}

  private get state() {
    return this.plugin.settings.auth;
  }

  isConnected(): boolean {
    return !!this.state.refreshToken || !!this.state.accessToken;
  }

  /** Dynamic client registration (RFC 7591). Done once per vault, then cached in settings. */
  private async ensureClientId(): Promise<string> {
    if (this.state.clientId) return this.state.clientId;
    const res = await requestUrl({
      url: `${PLAUD_BASE}/register`,
      method: "POST",
      contentType: "application/json",
      body: JSON.stringify({
        client_name: CLIENT_NAME,
        redirect_uris: [REDIRECT_URI],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
      throw: false,
    });
    const clientId = res.status < 300 ? res.json?.client_id : undefined;
    if (typeof clientId !== "string" || !clientId) {
      throw new Error(`Plaud client registration failed: ${res.status} ${oauthErrorText(res.text)}`);
    }
    this.state.clientId = clientId;
    await this.plugin.saveSettings();
    log.info("Registered OAuth client with Plaud");
    return clientId;
  }

  async startLogin(): Promise<void> {
    try {
      const clientId = await this.ensureClientId();
      const verifier = randomString(32);
      const state = randomString(16);
      this.state.pendingVerifier = verifier;
      this.state.pendingState = state;
      await this.plugin.saveSettings();

      const params = new URLSearchParams({
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        response_type: "code",
        code_challenge: await sha256Challenge(verifier),
        code_challenge_method: "S256",
        state,
        scope: SCOPE,
        resource: RESOURCE,
      });
      log.info("Sign-in started; opening Plaud authorization page");
      new Notice("Opening Plaud sign-in in your browser…");
      window.open(`${PLAUD_BASE}/authorize?${params.toString()}`);
    } catch (e) {
      log.error("Sign-in could not start", e);
      new Notice(`Plaud sign-in failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Handles obsidian://plaud-auth?code=…&state=… */
  async handleCallback(params: Record<string, string>): Promise<void> {
    try {
      if (params.error) {
        throw new Error(params.error_description || params.error);
      }
      if (!params.code) throw new Error("No authorization code returned.");
      if (!this.state.pendingState || params.state !== this.state.pendingState) {
        throw new Error("Sign-in state did not match. Start the connection again from settings.");
      }
      const body = new URLSearchParams({
        grant_type: "authorization_code",
        code: params.code,
        redirect_uri: REDIRECT_URI,
        client_id: this.state.clientId,
        code_verifier: this.state.pendingVerifier,
        resource: RESOURCE,
      });
      log.info("Sign-in callback received; exchanging code for tokens");
      await this.tokenRequest(body);
      // A new authorization may be on a different backend (e.g. after a Plaud account upgrade).
      this.plugin.client.resetMode();
      log.info(`Connected to Plaud (access token expires ${this.state.expiresAt ? new Date(this.state.expiresAt).toISOString() : "unknown"})`);
      new Notice("Connected to Plaud ✅");
    } catch (e) {
      log.error("Sign-in failed", e);
      new Notice(`Plaud sign-in failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      this.state.pendingVerifier = "";
      this.state.pendingState = "";
      await this.plugin.saveSettings();
      this.plugin.refreshSettingsTab();
    }
  }

  private async tokenRequest(body: URLSearchParams): Promise<string> {
    const res = await requestUrl({
      url: `${PLAUD_BASE}/token`,
      method: "POST",
      contentType: "application/x-www-form-urlencoded",
      headers: { Accept: "application/json" },
      body: body.toString(),
      throw: false,
    });
    if (res.status >= 300) {
      const err = new Error(`Plaud token request failed: ${res.status} ${oauthErrorText(res.text)}`);
      (err as Error & { status?: number; oauthError?: string }).status = res.status;
      try {
        (err as Error & { oauthError?: string }).oauthError = JSON.parse(res.text).error;
      } catch {
        /* ignore */
      }
      throw err;
    }
    const data = res.json;
    if (typeof data?.access_token !== "string" || !data.access_token) {
      throw new Error("Plaud token response had no access_token.");
    }
    this.state.accessToken = data.access_token;
    // Refresh tokens may rotate; keep the old one when none is returned.
    if (typeof data.refresh_token === "string" && data.refresh_token) {
      this.state.refreshToken = data.refresh_token;
    }
    this.state.expiresAt = typeof data.expires_in === "number" ? Date.now() + data.expires_in * 1000 : 0;
    await this.plugin.saveSettings();
    return data.access_token;
  }

  /** A valid access token, refreshing it when within a minute of expiry. */
  async getAccessToken(forceRefresh = false): Promise<string> {
    const s = this.state;
    const fresh = s.accessToken && (!s.expiresAt || Date.now() < s.expiresAt - 60_000);
    if (fresh && !forceRefresh) return s.accessToken;
    if (!s.refreshToken) {
      log.warn("No refresh token stored; reconnect required");
      throw new AuthRequiredError();
    }

    // Share one refresh between concurrent callers: Plaud rotates refresh tokens.
    if (!this.refreshInFlight) {
      const body = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: s.refreshToken,
        client_id: s.clientId,
        resource: RESOURCE,
      });
      log.info(forceRefresh ? "Refreshing access token (server rejected the current one)" : "Refreshing expired access token");
      this.refreshInFlight = this.tokenRequest(body)
        .then((t) => {
          log.info("Access token refreshed");
          return t;
        })
        .catch(async (e: Error & { status?: number; oauthError?: string }) => {
          log.error("Token refresh failed", e);
          if (e.oauthError === "invalid_grant" || e.status === 401) {
            log.warn("Refresh token rejected; signed out, reconnect required");
            await this.clearTokens();
            throw new AuthRequiredError();
          }
          throw e;
        })
        .finally(() => {
          this.refreshInFlight = null;
        });
    }
    return this.refreshInFlight;
  }

  private async clearTokens(): Promise<void> {
    const clientId = this.state.clientId;
    this.plugin.settings.auth = { ...EMPTY_AUTH, clientId };
    await this.plugin.saveSettings();
    this.plugin.refreshSettingsTab();
  }

  async disconnect(): Promise<void> {
    const token = this.state.refreshToken || this.state.accessToken;
    if (token && this.state.clientId) {
      // Best effort: a failed revoke must not block a local disconnect.
      await requestUrl({
        url: `${PLAUD_BASE}/revoke`,
        method: "POST",
        contentType: "application/x-www-form-urlencoded",
        body: new URLSearchParams({ token, client_id: this.state.clientId }).toString(),
        throw: false,
      }).catch(() => undefined);
    }
    await this.clearTokens();
    log.info("Disconnected from Plaud");
  }
}
