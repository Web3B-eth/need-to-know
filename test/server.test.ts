import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { type AddressInfo, connect as openSocket } from "node:net";
import { after, before, mock, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Server } from "node:http";
import { createApp } from "../src/app.ts";
import { addAssistant, createToken, removeAssistant, setTrusted } from "../src/assistants.ts";
import { type Db, openDatabase } from "../src/db.ts";
import { owner } from "../src/memories.ts";
import { createSignInCode } from "../src/oauth.ts";
import { createServer } from "node:http";

let db: Db;
let server: Server;
let base: string;

before(async () => {
  db = openDatabase(":memory:");
  server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  server.on("request", createApp(db, new URL(base)));
  owner.add(db, { text: "Allergic to penicillin", visibility: "private" });
  owner.add(db, { text: "Likes window seats", visibility: "shared" });
});
after(() => {
  server.closeAllConnections();
  server.close();
});

async function connect(token: string) {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  return {
    client,
    call: async (name: string, args = {}) => {
      const result = await client.callTool({ name, arguments: args });
      const [content] = result.content as { text: string }[];
      return result.isError ? { error: content!.text } : JSON.parse(content!.text);
    },
  };
}

const form = (path: string, fields: Record<string, string>) =>
  fetch(base + path, {
    method: "POST",
    redirect: "manual",
    body: new URLSearchParams(fields),
  });

const RETURN = "https://assistant.example/callback";

/** Registers and opens the sign-in page, as an assistant would. */
async function openSignIn() {
  const registered = await fetch(`${base}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Test <b>Assistant</b>",
      redirect_uris: [RETURN],
      token_endpoint_auth_method: "none",
    }),
  });
  assert.equal(registered.status, 201);
  const { client_id } = (await registered.json()) as { client_id: string };
  const verifier = randomBytes(32).toString("base64url");
  const page = await fetch(
    `${base}/authorize?${new URLSearchParams({
      response_type: "code",
      client_id,
      redirect_uri: RETURN,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      state: "abc",
      resource: `${base}/mcp`,
    })}`,
  );
  const html = await page.text();
  return {
    client_id,
    verifier,
    page,
    html,
    request: /name="request" value="([^"]+)"/.exec(html)![1]!,
  };
}

async function signIn(slug: string) {
  const { client_id, verifier, request } = await openSignIn();
  const approved = await form("/oauth/approve", {
    request,
    code: createSignInCode(db, slug).toLowerCase(),
    action: "approve",
  });
  assert.equal(approved.status, 302);
  const back = new URL(approved.headers.get("location")!);
  assert.equal(back.origin + back.pathname, RETURN);
  assert.equal(back.searchParams.get("state"), "abc");
  const code = back.searchParams.get("code")!;
  const exchange = (over = {}) =>
    form("/token", {
      grant_type: "authorization_code",
      client_id,
      code,
      code_verifier: verifier,
      redirect_uri: RETURN,
      ...over,
    });
  const refresh = (refresh_token: string) =>
    form("/token", { grant_type: "refresh_token", client_id, refresh_token });
  return { exchange, refresh };
}

type Tokens = { access_token: string; refresh_token: string };
const status = async (token: string) =>
  (
    await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    })
  ).status;

test("no credential, no access, and a pointer to sign-in", async () => {
  const response = await fetch(`${base}/mcp`, { method: "POST" });
  assert.equal(response.status, 401);
  const metadata = /resource_metadata="([^"]+)"/.exec(
    response.headers.get("www-authenticate")!,
  )![1]!;
  const resource = (await (await fetch(metadata)).json()) as { resource: string };
  assert.equal(resource.resource, `${base}/mcp`);
  assert.equal(await status("ntk_wrong"), 401);
});

test("two assistants share a memory, and only the trusted one hears Private", async () => {
  const first = addAssistant(db, "First").slug;
  const second = addAssistant(db, "Second").slug;
  setTrusted(db, second, true);
  const a = await connect(createToken(db, first));
  const b = await connect(createToken(db, second));

  assert.deepEqual(
    (await a.client.listTools()).tools.map((tool) => tool.name),
    ["get_memory_context", "recall_memory", "list_memories", "save_memory", "forget_memory"],
  );
  assert.equal((await a.call("save_memory", { text: "Has a dog named Biscuit" })).status, "saved");
  const heard = await b.call("get_memory_context", { query: "my dog" });
  assert.equal(heard.memories[0].memory, "Has a dog named Biscuit");
  assert.equal(heard.memories[0].saved_by, "first");
  assert.equal(heard.memories.length, 3);
  assert.equal(heard.held_back, undefined);

  const outside = await a.call("get_memory_context", { query: "penicillin" });
  assert.ok(!JSON.stringify(outside).includes("Allergic"));
  assert.match(outside.held_back, /whether or not/);

  // Trust is read on every request, so taking it away works at once.
  setTrusted(db, second, false);
  assert.ok(!JSON.stringify(await b.call("list_memories")).includes("Allergic"));
  removeAssistant(db, second);
  await assert.rejects(b.call("list_memories"));
});

test("untrusting an assistant covers a request already on its way", async () => {
  const slug = addAssistant(db, "Slow").slug;
  setTrusted(db, slug, true);
  const send = async (
    whileWaiting: () => void,
    params: object = { name: "list_memories", arguments: {} },
  ) => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params });
    const socket = openSocket(Number(new URL(base).port), "127.0.0.1");
    let answer = "";
    socket.on("data", (data) => (answer += data));
    const closed = new Promise((done) => socket.on("close", done));
    const arrived = new Promise((done) => server.once("request", done));
    socket.write(
      `POST /mcp HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nAuthorization: Bearer ${createToken(db, slug)}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: ${body.length}\r\n\r\n`,
    );
    // Its credential has been checked, and its body hasn't come yet.
    await arrived;
    whileWaiting();
    socket.write(body);
    await closed;
    return answer;
  };
  assert.match(await send(() => {}), /penicillin/);
  assert.doesNotMatch(await send(() => setTrusted(db, slug, false)), /penicillin/);
  // Nor may a save written for trusted assistants go to everyone.
  setTrusted(db, slug, true);
  const save = { name: "save_memory", arguments: { text: "Allergic to penicillin" } };
  assert.match(await send(() => setTrusted(db, slug, false), save), /Nothing was done/);
  assert.equal(owner.list(db).filter((m) => /penicillin/.test(m.text)).length, 1);
  setTrusted(db, slug, true);
  const removed = await send(() => removeAssistant(db, slug));
  assert.match(removed, /no longer connected/);
});

test("a full disk doesn't show which Private memories exist", async () => {
  const { call } = await connect(createToken(db, addAssistant(db, "Prober").slug));
  const log = mock.method(console, "error", () => {});
  const pages = Number(db.prepare("PRAGMA page_count").get()!.page_count);
  const free = "Free".repeat(100);
  try {
    // Fill what is left of the last pages, then allow no more.
    db.exec(`PRAGMA max_page_count = ${pages}`);
    let failed = false;
    for (let i = 0; i < 200 && !failed; i++)
      failed = "error" in (await call("save_memory", { text: `${free} ${i}` }));
    assert.ok(failed);
    const before = log.mock.callCount();
    const known = await call("save_memory", { text: "Allergic to penicillin", visibility: "private" });
    const unknown = await call("save_memory", { text: `${free} hidden`, visibility: "private" });
    assert.deepEqual(unknown, known);
    assert.equal(log.mock.callCount(), before + 1);
    assert.ok(!log.mock.calls.some((c) => String(c.arguments[0]).includes("Free")));
  } finally {
    db.exec("PRAGMA max_page_count = 1000000");
    log.mock.restore();
  }
  assert.equal((await call("save_memory", { text: "Room again" })).status, "saved");
});

test("the sign-in page can't be scripted or framed", async () => {
  const { page, html } = await openSignIn();
  assert.ok(!html.includes("<b>"));
  assert.match(page.headers.get("content-security-policy")!, /default-src 'none'.*frame-ancestors 'none'/);
  assert.equal(page.headers.get("cache-control"), "no-store");
});

test("sign in, refresh, and end the sign-in when a token is replayed", async () => {
  const slug = addAssistant(db, "Signs in").slug;
  const { exchange, refresh } = await signIn(slug);
  assert.equal((await exchange({ code_verifier: "x".repeat(43) })).status, 400);
  const first = (await (await exchange()).json()) as Tokens;
  const { call } = await connect(first.access_token);
  assert.equal((await call("save_memory", { text: "Plays the cello" })).status, "saved");
  assert.equal(owner.list(db).find((m) => m.text === "Plays the cello")!.created_by, slug);

  const second = (await (await refresh(first.refresh_token)).json()) as Tokens;
  assert.equal(await status(first.access_token), 401);
  assert.equal(await status(second.access_token), 200);
  assert.equal((await refresh(first.refresh_token)).status, 400);
  assert.equal(await status(second.access_token), 401);
});

test("an authorization code works once, and a replay ends the sign-in", async () => {
  const { exchange } = await signIn(addAssistant(db, "Replayed").slug);
  const { access_token } = (await (await exchange()).json()) as Tokens;
  assert.equal(await status(access_token), 200);
  // Even once the code has expired.
  db.prepare(`UPDATE oauth_tokens SET expires_at = 1 WHERE kind = 'code'`).run();
  assert.equal((await exchange()).status, 400);
  assert.equal(await status(access_token), 401);
});

test("a replay ends the sign-in however old the code or token is", async () => {
  for (const kind of ["code", "refresh"]) {
    const { exchange, refresh } = await signIn(addAssistant(db, `Old ${kind}`).slug);
    const first = (await (await exchange()).json()) as Tokens;
    const second = (await (await refresh(first.refresh_token)).json()) as Tokens;
    db.prepare(`UPDATE oauth_tokens SET expires_at = 1 WHERE used_at IS NOT NULL OR revoked_at IS NOT NULL`).run();
    // Issuing clears out what is no longer needed.
    const third = (await (await refresh(second.refresh_token)).json()) as Tokens;
    assert.equal(await status(third.access_token), 200);
    const replay = kind === "code" ? exchange() : refresh(first.refresh_token);
    assert.equal((await replay).status, 400);
    assert.equal(await status(third.access_token), 401);
    assert.equal((await refresh(third.refresh_token)).status, 400);
  }
});

test("a sign-in that has ended is cleared out, and so are old access tokens", async () => {
  const count = (slug: string, kind: string) =>
    (db.prepare(`SELECT count(*) AS n FROM oauth_tokens WHERE assistant = ? AND kind = ?`).get(slug, kind) as { n: number }).n;
  const over = addAssistant(db, "Over").slug;
  await (await signIn(over)).exchange();
  db.prepare(`UPDATE oauth_tokens SET expires_at = 1 WHERE assistant = ?`).run(over);
  const current = addAssistant(db, "Current").slug;
  const { exchange, refresh } = await signIn(current);
  const { refresh_token } = (await (await exchange()).json()) as Tokens;
  db.prepare(`UPDATE oauth_tokens SET expires_at = 1 WHERE assistant = ? AND kind = 'access'`).run(current);
  await refresh(refresh_token);
  assert.deepEqual(["code", "access", "refresh"].map((kind) => count(over, kind)), [0, 0, 0]);
  assert.deepEqual(["code", "access", "refresh"].map((kind) => count(current, kind)), [1, 1, 2]);
});

test("an expired code or refresh token gets nothing", async () => {
  const { exchange, refresh } = await signIn(addAssistant(db, "Late").slug);
  const expire = (kind: string, at: number) =>
    db.prepare(`UPDATE oauth_tokens SET expires_at = ? WHERE kind = ? AND used_at IS NULL`).run(at, kind);
  expire("code", 1);
  assert.equal((await exchange()).status, 400);
  expire("code", Date.now() + 60_000);
  const { refresh_token } = (await (await exchange()).json()) as Tokens;
  expire("refresh", 1);
  assert.equal((await refresh(refresh_token)).status, 400);
});

test("two exchanges at once: one wins, then the sign-in ends", async () => {
  const { exchange } = await signIn(addAssistant(db, "Raced").slug);
  const both = await Promise.all([exchange(), exchange()]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 400]);
  const { access_token } = (await both.find((r) => r.ok)!.json()) as Tokens;
  assert.equal(await status(access_token), 401);
});

test("a full client list makes room without breaking a sign-in", async () => {
  const slug = addAssistant(db, "Patient").slug;
  const waiting = await openSignIn();
  // The oldest of all, so only its open sign-in page can save it.
  db.prepare(`UPDATE oauth_clients SET created_at = 1 WHERE client_id = ?`).run(
    waiting.client_id,
  );
  const filler = db.prepare(`INSERT INTO oauth_clients VALUES (?, '{}', ?)`);
  for (let i = 0; i < 100; i++) filler.run(`filler-${i}`, Date.now());
  await openSignIn();
  const approved = await form("/oauth/approve", {
    request: waiting.request,
    code: createSignInCode(db, slug),
    action: "approve",
  });
  assert.equal(approved.status, 302);
  db.prepare(`DELETE FROM oauth_clients WHERE client_id LIKE 'filler-%'`).run();
});

test("discovery offers only what registration gives", async () => {
  const metadata = (await (
    await fetch(`${base}/.well-known/oauth-authorization-server`)
  ).json()) as Record<string, unknown>;
  assert.deepEqual(metadata.token_endpoint_auth_methods_supported, ["none"]);
  assert.deepEqual(metadata.code_challenge_methods_supported, ["S256"]);
});

test("removing an assistant ends its sign-in", async () => {
  const slug = addAssistant(db, "Leaving").slug;
  const { exchange } = await signIn(slug);
  const { access_token } = (await (await exchange()).json()) as Tokens;
  removeAssistant(db, slug);
  assert.equal(await status(access_token), 401);
});

test("cancelling, and unsafe return addresses", async () => {
  const { request } = await openSignIn();
  const denied = await form("/oauth/approve", { request, action: "deny" });
  assert.match(denied.headers.get("location")!, /error=access_denied/);
  const bad = await fetch(`${base}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ redirect_uris: ["http://evil.example/cb"] }),
  });
  assert.equal(bad.status, 400);
});

test("guessing codes closes the page, then pauses every sign-in", async () => {
  const slug = addAssistant(db, "Guessed").slug;
  const code = createSignInCode(db, slug);
  const guess = (request: string, code: string) =>
    form("/oauth/approve", { request, code, action: "approve" });
  for (let page = 0; page < 2; page++) {
    const { request } = await openSignIn();
    for (let i = 0; i < 5; i++)
      assert.equal((await guess(request, "AAAA-AAAA")).status, 400);
    assert.match(await (await guess(request, code)).text(), /expired/);
  }
  const { request } = await openSignIn();
  assert.equal((await guess(request, code)).status, 429);
});
