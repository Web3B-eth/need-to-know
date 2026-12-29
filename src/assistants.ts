import { createHash, randomBytes } from "node:crypto";
import { type Db, transaction } from "./db.ts";
import { MemoryError } from "./errors.ts";

export type Assistant = { slug: string; name: string; trusted: boolean };

type Row = { slug: string; name: string; trusted: number };

const toAssistant = (row: Row): Assistant => ({
  slug: row.slug,
  name: row.name,
  trusted: row.trusted === 1,
});

/** Tokens are 256-bit random values, so a plain hash is enough to store. */
export const hashSecret = (value: string) =>
  createHash("sha256").update(value).digest("hex");

export const newSecret = (prefix = "") =>
  `${prefix}${randomBytes(32).toString("base64url")}`;

export function listAssistants(db: Db) {
  const rows = db
    .prepare(
      `SELECT slug, name, trusted, token_hash IS NOT NULL AS has_token,
        (SELECT count(DISTINCT family_id) FROM oauth_tokens t WHERE t.assistant = slug
          AND t.kind = 'refresh' AND t.revoked_at IS NULL AND t.used_at IS NULL
          AND t.expires_at > ?) AS sign_ins
      FROM assistants WHERE removed_at IS NULL ORDER BY created_at`,
    )
    .all(Date.now()) as (Row & { has_token: number; sign_ins: number })[];
  return rows.map((row) => ({
    ...toAssistant(row),
    hasToken: row.has_token === 1,
    signIns: row.sign_ins,
  }));
}

export function getAssistant(db: Db, slug: string): Assistant {
  const row = db
    .prepare(
      `SELECT slug, name, trusted FROM assistants WHERE slug = ? AND removed_at IS NULL`,
    )
    .get(slug) as Row | undefined;
  if (!row) throw new MemoryError(`No assistant called "${slug}".`);
  return toAssistant(row);
}

/** Every new assistant starts Shared-only. */
export function addAssistant(db: Db, rawName: string): Assistant {
  const name = rawName.replace(/\s+/g, " ").trim().slice(0, 40);
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!base) throw new MemoryError("Give the assistant a name.");
  return transaction(db, () => {
    // A removed assistant keeps its slug, because old memories still name it.
    const taken = db.prepare(`SELECT 1 FROM assistants WHERE slug = ?`);
    let slug = base === "owner" ? "owner-2" : base;
    for (let n = 2; taken.get(slug); n++) slug = `${base}-${n}`;
    db.prepare(
      `INSERT INTO assistants (slug, name, created_at) VALUES (?, ?, ?)`,
    ).run(slug, name, Date.now());
    return { slug, name, trusted: false };
  });
}

export function setTrusted(db: Db, slug: string, trusted: boolean) {
  getAssistant(db, slug);
  db.prepare(`UPDATE assistants SET trusted = ? WHERE slug = ?`).run(
    trusted ? 1 : 0,
    slug,
  );
}

/** Returned once. A new token replaces the old one. */
export function createToken(db: Db, slug: string): string {
  getAssistant(db, slug);
  const token = newSecret("ntk_");
  db.prepare(`UPDATE assistants SET token_hash = ? WHERE slug = ?`).run(
    hashSecret(token),
    slug,
  );
  return token;
}

export function findByToken(db: Db, token: string): Assistant | undefined {
  const row = db
    .prepare(
      `SELECT slug, name, trusted FROM assistants WHERE token_hash = ? AND removed_at IS NULL`,
    )
    .get(hashSecret(token)) as Row | undefined;
  return row && toAssistant(row);
}

/** Ends every way in. The memories it saved stay, still marked as its own. */
export function removeAssistant(db: Db, slug: string) {
  getAssistant(db, slug);
  transaction(db, () => {
    db.prepare(
      `UPDATE assistants SET removed_at = ?, token_hash = NULL, trusted = 0 WHERE slug = ?`,
    ).run(Date.now(), slug);
    db.prepare(`DELETE FROM oauth_tokens WHERE assistant = ?`).run(slug);
    db.prepare(`DELETE FROM oauth_codes WHERE assistant = ?`).run(slug);
  });
}
