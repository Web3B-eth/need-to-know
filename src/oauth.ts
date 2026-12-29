/**
 * OAuth sign-in, for assistants that can't take a pasted token. This server
 * is its own small authorization server, built on the MCP SDK: assistants
 * register themselves, and the owner approves each sign-in by typing a
 * one-time code from the command line on the sign-in page.
 *
 * Codes and tokens are stored only as hashes. A code or refresh token used
 * twice was probably copied, so it ends the whole sign-in.
 */
import express, { type Express, type Request, type Response } from "express";
import { randomInt, randomUUID } from "node:crypto";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidTargetError,
  InvalidTokenError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type {
  AuthorizationParams,
  OAuthServerProvider,
} from "@modelcontextprotocol/sdk/server/auth/provider.js";
import {
  createOAuthMetadata,
  getOAuthProtectedResourceMetadataUrl,
  mcpAuthRouter,
} from "@modelcontextprotocol/sdk/server/auth/router.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import {
  type Assistant,
  getAssistant,
  hashSecret,
  newSecret,
} from "./assistants.ts";
import { isLoopback, NAME } from "./config.ts";
import { type Db, transaction } from "./db.ts";
import { messagePage, signInPage } from "./pages.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const SIGN_IN_CODE_TTL = 10 * MINUTE;
const REQUEST_TTL = 10 * MINUTE;
const AUTHORIZATION_CODE_TTL = 5 * MINUTE;
const ACCESS_TOKEN_TTL = 60 * MINUTE;
/** A sign-in ends after this long unused. */
const REFRESH_TTL = 60 * DAY;
const MAX_CLIENTS = 100;
const MAX_GUESSES_PER_PAGE = 5;
const MAX_WRONG_CODES = 10;
const WRONG_CODE_WINDOW = 15 * MINUTE;
/** No 0/O or 1/I/L: the code is read in one place and typed in another. */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

const normalizeCode = (input: string) =>
  input.toUpperCase().replace(/[^A-Z0-9]/g, "");

/** A code for one sign-in as this assistant. A new one replaces the last. */
export function createSignInCode(db: Db, slug: string): string {
  getAssistant(db, slug);
  let code = "";
  for (let i = 0; i < 8; i++)
    code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  transaction(db, () => {
    db.prepare(
      `DELETE FROM oauth_codes WHERE assistant = ? OR expires_at < ?`,
    ).run(slug, Date.now());
    db.prepare(`INSERT INTO oauth_codes VALUES (?, ?, ?)`).run(
      hashSecret(code),
      slug,
      Date.now() + SIGN_IN_CODE_TTL,
    );
  });
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/** https anywhere, or http on this machine. */
function allowedRedirect(uri: string) {
  if (!URL.canParse(uri)) return false;
  const url = new URL(uri);
  if (url.hash) return false;
  return (
    url.protocol === "https:" || (url.protocol === "http:" && isLoopback(url))
  );
}

/**
 * Anyone may register, as the MCP spec expects, so registrations are capped
 * and unused ones cleared. Every client is public: PKCE protects the exchange
 * and the owner's code is what approves a sign-in.
 */
function clientsStore(db: Db): OAuthRegisteredClientsStore {
  return {
    getClient(clientId) {
      const row = db
        .prepare(`SELECT metadata FROM oauth_clients WHERE client_id = ?`)
        .get(clientId) as { metadata: string } | undefined;
      return row && (JSON.parse(row.metadata) as OAuthClientInformationFull);
    },
    registerClient(client) {
      const redirects = client.redirect_uris.map(String);
      if (!redirects.length || !redirects.every(allowedRedirect))
        throw new InvalidClientMetadataError(
          "redirect_uris must use https (or http on localhost).",
        );
      const now = Date.now();
      // The SDK may have made a secret. It isn't used, so it isn't kept.
      const {
        client_secret: _secret,
        client_secret_expires_at: _expires,
        ...rest
      } = client as Partial<OAuthClientInformationFull>;
      const registered = {
        ...rest,
        redirect_uris: redirects,
        client_id: rest.client_id ?? randomUUID(),
        client_id_issued_at: Math.floor(now / 1000),
        token_endpoint_auth_method: "none",
      } as OAuthClientInformationFull;
      transaction(db, () => {
        const { n } = db
          .prepare(`SELECT count(*) AS n FROM oauth_clients`)
          .get() as { n: number };
        // Full: drop the oldest one that isn't signed in or signing in, so a
        // flood of registrations pushes itself out first.
        if (
          n >= MAX_CLIENTS &&
          !db
            .prepare(
              `DELETE FROM oauth_clients WHERE client_id = (
                SELECT client_id FROM oauth_clients c
                  WHERE NOT EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.client_id = c.client_id
                    AND t.revoked_at IS NULL AND t.expires_at > $now)
                  AND NOT EXISTS (SELECT 1 FROM oauth_requests r WHERE r.client_id = c.client_id
                    AND r.expires_at > $now)
                ORDER BY created_at LIMIT 1)`,
            )
            .run({ $now: now }).changes
        )
          throw new InvalidClientMetadataError(
            "This server has too many registered clients. Try again later.",
          );
        db.prepare(`INSERT INTO oauth_clients VALUES (?, ?, ?)`).run(
          registered.client_id,
          JSON.stringify(registered),
          now,
        );
      });
      return registered;
    },
  };
}

type TokenRow = {
  family_id: string;
  assistant: string;
  client_id: string;
  redirect_uri: string | null;
  code_challenge: string | null;
  expires_at: number;
  used_at: number | null;
  revoked_at: number | null;
};

const isLive = (row: TokenRow | undefined): row is TokenRow =>
  !!row && row.revoked_at === null && row.expires_at > Date.now();

class Provider implements OAuthServerProvider {
  readonly clientsStore: OAuthRegisteredClientsStore;
  readonly db: Db;
  readonly resource: URL;

  constructor(db: Db, resource: URL) {
    this.db = db;
    this.resource = resource;
    this.clientsStore = clientsStore(db);
  }

  /** Refuses to issue a token meant for some other server. */
  private checkResource(resource: URL | undefined) {
    if (
      resource &&
      (resource.origin !== this.resource.origin ||
        !["", "/", "/mcp", "/mcp/"].includes(resource.pathname) ||
        resource.search ||
        resource.hash)
    )
      throw new InvalidTargetError(
        "This server only issues tokens for its own /mcp address.",
      );
  }

  private find(token: string, kind: string) {
    return this.db
      .prepare(`SELECT * FROM oauth_tokens WHERE token_hash = ? AND kind = ?`)
      .get(hashSecret(token), kind) as TokenRow | undefined;
  }

  private endSignIn(familyId: string) {
    this.db
      .prepare(
        `UPDATE oauth_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL`,
      )
      .run(Date.now(), familyId);
  }

  private markUsed(token: string) {
    this.db
      .prepare(`UPDATE oauth_tokens SET used_at = ? WHERE token_hash = ?`)
      .run(Date.now(), hashSecret(token));
  }

  private issue(from: TokenRow): OAuthTokens {
    const access = newSecret("ntka_");
    const refresh = newSecret("ntkr_");
    const now = Date.now();
    const insert = this.db.prepare(
      `INSERT INTO oauth_tokens (token_hash, kind, family_id, assistant, client_id, expires_at)
        VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const [token, kind, ttl] of [
      [access, "access", ACCESS_TOKEN_TTL],
      [refresh, "refresh", REFRESH_TTL],
    ] as const)
      insert.run(
        hashSecret(token),
        kind,
        from.family_id,
        from.assistant,
        from.client_id,
        now + ttl,
      );
    // Used codes and refresh tokens stay while their sign-in lives: a replay
    // can only end a sign-in it can still be traced to.
    this.db
      .prepare(
        `DELETE FROM oauth_tokens WHERE expires_at < ? AND (kind = 'access' OR family_id NOT IN
          (SELECT family_id FROM oauth_tokens WHERE revoked_at IS NULL AND expires_at > ?))`,
      )
      .run(now - DAY, now);
    return {
      access_token: access,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL / 1000,
      refresh_token: refresh,
    };
  }

  async authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Response,
  ) {
    this.checkResource(params.resource);
    const requestId = newSecret();
    this.db
      .prepare(`DELETE FROM oauth_requests WHERE expires_at < ?`)
      .run(Date.now());
    this.db
      .prepare(
        `INSERT INTO oauth_requests (request_hash, client_id, redirect_uri, code_challenge, state, expires_at)
          VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        hashSecret(requestId),
        client.client_id,
        params.redirectUri,
        params.codeChallenge,
        params.state ?? null,
        Date.now() + REQUEST_TTL,
      );
    sendSignIn(res, 200, client, params.redirectUri, requestId);
  }

  async challengeForAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
  ) {
    const row = this.find(code, "code");
    // A used code is caught in the exchange, which also ends the sign-in.
    if (row?.client_id !== client.client_id || !row.code_challenge)
      throw new InvalidGrantError("The authorization code is invalid or expired.");
    return row.code_challenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
    _verifier?: string,
    redirectUri?: string,
    resource?: URL,
  ) {
    this.checkResource(resource);
    const tokens = transaction(this.db, () => {
      const row = this.find(code, "code");
      if (row?.client_id !== client.client_id) return undefined;
      if (row.used_at) {
        this.endSignIn(row.family_id);
        return undefined;
      }
      if (!isLive(row)) return undefined;
      // OAuth 2.1 lets a client leave it out; a wrong one is refused.
      if (redirectUri !== undefined && redirectUri !== row.redirect_uri)
        throw new InvalidGrantError(
          "redirect_uri does not match the authorization request.",
        );
      this.markUsed(code);
      return this.issue(row);
    });
    if (!tokens)
      throw new InvalidGrantError(
        "The authorization code is invalid or expired.",
      );
    return tokens;
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    _scopes?: string[],
    resource?: URL,
  ) {
    this.checkResource(resource);
    const tokens = transaction(this.db, () => {
      const row = this.find(refreshToken, "refresh");
      if (row?.client_id !== client.client_id) return undefined;
      if (row.used_at) {
        this.endSignIn(row.family_id);
        return undefined;
      }
      if (!isLive(row)) return undefined;
      this.markUsed(refreshToken);
      this.db
        .prepare(
          `UPDATE oauth_tokens SET revoked_at = ? WHERE family_id = ? AND kind = 'access' AND revoked_at IS NULL`,
        )
        .run(Date.now(), row.family_id);
      return this.issue(row);
    });
    if (!tokens)
      throw new InvalidGrantError("The refresh token is invalid or expired.");
    return tokens;
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const row = this.find(token, "access");
    if (!isLive(row))
      throw new InvalidTokenError("The access token is invalid or expired.");
    return {
      token,
      clientId: row.client_id,
      scopes: [],
      expiresAt: Math.floor(row.expires_at / 1000),
      resource: this.resource,
      extra: { assistant: row.assistant },
    };
  }

  async revokeToken(
    client: OAuthClientInformationFull,
    request: OAuthTokenRevocationRequest,
  ) {
    const row =
      this.find(request.token, "refresh") ?? this.find(request.token, "access");
    if (row?.client_id === client.client_id) this.endSignIn(row.family_id);
  }

  assistantFor(token: string): Assistant | undefined {
    const row = this.find(token, "access");
    // Read fresh each time, so a trust change applies to the next request.
    return isLive(row) ? getAssistant(this.db, row.assistant) : undefined;
  }
}

// ---------------------------------------------------------------- the page

/** No script, no framing, and forms may only go here or back to the assistant. */
function sendPage(res: Response, status: number, html: string, returnTo?: string) {
  const targets = ["'self'", ...(returnTo ? [new URL(returnTo).origin] : [])];
  res.set({
    "Cache-Control": "no-store",
    "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; form-action ${targets.join(" ")}; frame-ancestors 'none'; base-uri 'none'`,
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
  });
  res.status(status).type("html").send(html);
}

function sendSignIn(
  res: Response,
  status: number,
  client: OAuthClientInformationFull,
  redirectUri: string,
  requestId: string,
  error?: string,
) {
  sendPage(
    res,
    status,
    signInPage({
      client: client.client_name?.trim().slice(0, 80) || "An assistant",
      returnsTo: new URL(redirectUri).host,
      requestId,
      error,
    }),
    redirectUri,
  );
}

type RequestRow = {
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  state: string | null;
  failed_attempts: number;
};

function approveHandler(db: Db, provider: Provider, issuer: URL) {
  // Counted for the whole server, so codes can't be guessed from many places.
  const wrong = { count: 0, until: 0 };

  return async (req: Request, res: Response) => {
    const field = (name: string) => {
      const value: unknown = req.body?.[name];
      return typeof value === "string" ? value.slice(0, 200) : "";
    };
    const requestId = field("request");
    const requestHash = hashSecret(requestId);
    const request = db
      .prepare(`SELECT * FROM oauth_requests WHERE request_hash = ? AND expires_at > ?`)
      .get(requestHash, Date.now()) as RequestRow | undefined;
    const client =
      request && (await provider.clientsStore.getClient(request.client_id));
    if (!request || !client)
      return sendPage(
        res,
        400,
        messagePage(
          "This sign-in has expired",
          "Go back to the assistant and connect again.",
        ),
      );
    const again = (status: number, error: string) =>
      sendSignIn(res, status, client, request.redirect_uri, requestId, error);
    const back = (params: Record<string, string>) => {
      const url = new URL(request.redirect_uri);
      for (const [key, value] of Object.entries(params))
        url.searchParams.set(key, value);
      if (request.state !== null) url.searchParams.set("state", request.state);
      url.searchParams.set("iss", issuer.href);
      res.set("Cache-Control", "no-store").redirect(302, url.href);
    };
    const close = () =>
      db.prepare(`DELETE FROM oauth_requests WHERE request_hash = ?`).run(requestHash);

    if (field("action") === "deny") {
      close();
      return back({ error: "access_denied" });
    }
    if (wrong.until > Date.now() && wrong.count >= MAX_WRONG_CODES)
      return again(429, "Too many wrong codes. Wait 15 minutes, then try again.");
    const code = normalizeCode(field("code"));
    if (code.length !== 8) return again(400, "Enter the 8-character code.");

    // Nothing below waits, so two guesses can't be checked at once.
    const approved = transaction(db, () => {
      const match = db
        .prepare(
          `DELETE FROM oauth_codes WHERE code_hash = ? AND expires_at > ? RETURNING assistant`,
        )
        .get(hashSecret(code), Date.now()) as { assistant: string } | undefined;
      if (!match) return undefined;
      close();
      const authorizationCode = newSecret();
      db.prepare(
        `INSERT INTO oauth_tokens (token_hash, kind, family_id, assistant, client_id, redirect_uri, code_challenge, expires_at)
          VALUES (?, 'code', ?, ?, ?, ?, ?, ?)`,
      ).run(
        hashSecret(authorizationCode),
        randomUUID(),
        match.assistant,
        request.client_id,
        request.redirect_uri,
        request.code_challenge,
        Date.now() + AUTHORIZATION_CODE_TTL,
      );
      return authorizationCode;
    });
    if (approved) return back({ code: approved });

    if (wrong.until <= Date.now()) {
      wrong.count = 0;
      wrong.until = Date.now() + WRONG_CODE_WINDOW;
    }
    wrong.count++;
    if (request.failed_attempts + 1 >= MAX_GUESSES_PER_PAGE) {
      close();
      return sendPage(
        res,
        400,
        messagePage(
          "Too many wrong codes",
          "Go back to the assistant and connect again, with a new code.",
        ),
      );
    }
    db.prepare(
      `UPDATE oauth_requests SET failed_attempts = failed_attempts + 1 WHERE request_hash = ?`,
    ).run(requestHash);
    return again(400, "That code didn't work. Codes last 10 minutes and work once.");
  };
}

/** Adds sign-in to the server. Returns what /mcp needs to use it. */
export function setupOAuth(app: Express, db: Db, issuer: URL) {
  const resource = new URL("/mcp", issuer);
  const provider = new Provider(db, resource);
  // The SDK's own answer also offers client secrets, which this never gives.
  app.get("/.well-known/oauth-authorization-server", (_req, res) => {
    res.set("Access-Control-Allow-Origin", "*").json({
      ...createOAuthMetadata({ provider, issuerUrl: issuer }),
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
    });
  });
  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: issuer,
      resourceServerUrl: resource,
      resourceName: NAME,
    }),
  );
  app.post(
    "/oauth/approve",
    express.urlencoded({ extended: false, limit: "4kb" }),
    approveHandler(db, provider, issuer),
  );
  return {
    challenge: `Bearer resource_metadata="${getOAuthProtectedResourceMetadataUrl(resource)}"`,
    assistantFor: (token: string) => provider.assistantFor(token),
  };
}
