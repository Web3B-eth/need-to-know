import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type Db = DatabaseSync;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS assistants (
  slug TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  -- 1: may read Private memories. Only the owner can change this.
  trusted INTEGER NOT NULL DEFAULT 0 CHECK (trusted IN (0, 1)),
  token_hash TEXT UNIQUE,
  created_at INTEGER NOT NULL,
  removed_at INTEGER
) STRICT;

CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  -- An optional named slot, such as "Golf bag" / "Driver". Saving to a taken
  -- slot changes its value instead of adding a second memory.
  set_name TEXT,
  entry_name TEXT CHECK (entry_name IS NULL OR set_name IS NOT NULL),
  visibility TEXT NOT NULL CHECK (visibility IN ('private', 'shared')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'forgotten')),
  -- 'owner' or an assistant's slug, from its sign-in and never its arguments.
  created_by TEXT NOT NULL,
  -- Whose words these are now, which changes when someone rewrites them.
  written_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS versions (
  memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  text TEXT NOT NULL,
  set_name TEXT,
  entry_name TEXT,
  visibility TEXT NOT NULL,
  status TEXT NOT NULL,
  changed_by TEXT NOT NULL,
  changed_at INTEGER NOT NULL,
  PRIMARY KEY (memory_id, revision)
) STRICT;

-- What an assistant may not save again. Holds a hash, so it outlives a purge.
CREATE TABLE IF NOT EXISTS tombstones (
  text_hash TEXT NOT NULL,
  visibility TEXT NOT NULL CHECK (visibility IN ('private', 'shared')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (text_hash, visibility)
) STRICT;

-- Which assistant has been sent which memory.
CREATE TABLE IF NOT EXISTS reads (
  memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  assistant TEXT NOT NULL,
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  PRIMARY KEY (memory_id, assistant)
) STRICT;

CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id TEXT PRIMARY KEY,
  metadata TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash TEXT PRIMARY KEY,
  assistant TEXT NOT NULL REFERENCES assistants(slug),
  expires_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS oauth_requests (
  request_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  state TEXT,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL
) STRICT;

-- A family is one sign-in: its authorization code and every token after it.
CREATE TABLE IF NOT EXISTS oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('code', 'access', 'refresh')),
  family_id TEXT NOT NULL,
  assistant TEXT NOT NULL REFERENCES assistants(slug),
  client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  redirect_uri TEXT,
  code_challenge TEXT,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  revoked_at INTEGER
) STRICT;
CREATE INDEX IF NOT EXISTS oauth_tokens_family ON oauth_tokens (family_id);
`;

export function openDatabase(path: string): Db {
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  }
  const db = new DatabaseSync(path);
  // The database holds everything in plain text: readable by its owner only.
  if (path !== ":memory:") chmodSync(path, 0o600);
  // The server and the command line open the file at the same time.
  db.exec(`PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA secure_delete = ON;`);
  db.exec(SCHEMA);
  return db;
}

/**
 * Takes the write lock first, so a check and the write after it are one step.
 * Inside another transaction, it is part of that one.
 */
export function transaction<T>(db: Db, run: () => T): T {
  if (db.isTransaction) return run();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = run();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    // SQLite has already rolled back after some failures, such as a full disk.
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}
