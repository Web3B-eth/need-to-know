import { join } from "node:path";

/** Shown to assistants and on the sign-in page. */
export const NAME = "Need to Know";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function isLoopback(url: URL) {
  return LOOPBACK.has(url.hostname);
}

/** The public origin assistants connect to. Without one, OAuth sign-in is off. */
export function publicOrigin(raw = process.env.PUBLIC_URL): URL | undefined {
  if (!raw?.trim()) return undefined;
  const url = new URL(raw.trim());
  if (url.protocol !== "https:" && !isLoopback(url))
    throw new Error("PUBLIC_URL must use https.");
  if (url.pathname !== "/" || url.search || url.hash || url.username)
    throw new Error(
      "PUBLIC_URL must be an origin only, such as https://memory.example.com.",
    );
  return url;
}

export function databasePath() {
  return join(process.env.DATA_DIR?.trim() || "data", "need-to-know.sqlite");
}
