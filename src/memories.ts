/**
 * The store, and the one rule everything else depends on:
 *
 *   A Shared-only assistant is never sent a Private memory, and nothing it
 *   gets back differs because a Private memory exists.
 *
 * So every assistant read goes through `readable`, and every answer to a
 * Shared-only assistant is worked out from Shared memories alone.
 */
import { randomBytes } from "node:crypto";
import { type Assistant, hashSecret } from "./assistants.ts";
import { type Db, transaction } from "./db.ts";
import { MemoryError } from "./errors.ts";

export type Visibility = "private" | "shared";

export type Memory = {
  id: string;
  text: string;
  set_name: string | null;
  entry_name: string | null;
  visibility: Visibility;
  status: "active" | "forgotten";
  created_by: string;
  written_by: string;
  created_at: number;
  updated_at: number;
};

type Place = Pick<Memory, "set_name" | "entry_name">;

export const MAX_TEXT = 500;
export const MAX_NAME = 60;
const MAX_PER_ASSISTANT = 2000;
const CONTEXT_MAX_CHARS = 4000;
const CONTEXT_MAX_MEMORIES = 20;

// ---------------------------------------------------------------- text

function clean(value: string, max: number, what: string): string {
  const text = value
    .normalize("NFC")
    // Invisible characters that can hide or reorder words. Joiners stay:
    // some languages and emoji need them.
    .replace(/[\u200B\u200E\u200F\u202A-\u202E\u2060-\u2069\uFEFF\u{E0000}-\u{E007F}]/gu, "")
    .replace(/\p{Cc}+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) throw new MemoryError(`The ${what} is empty.`);
  if (text.length > max)
    throw new MemoryError(
      `The ${what} can be at most ${max} characters. Shorten it; do not retry with the same words.`,
    );
  return text;
}

function cleanPlace(set?: string | null, entry?: string | null): Place {
  if (entry && !set) throw new MemoryError("An entry needs a set name too.");
  const name = (value: string, what: string) =>
    trimEnding(clean(value, MAX_NAME, what));
  return {
    set_name: set ? name(set, "set name") : null,
    entry_name: entry ? name(entry, "entry name") : null,
  };
}

const trimEnding = (text: string) => text.replace(/(?<=\S)[\s.!?,;]+$/u, "");

/**
 * Case, spacing and closing punctuation don't make a different memory. Other
 * symbols do: "C++" isn't "C#".
 */
const normalize = (text: string) =>
  trimEnding(
    text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim(),
  );

const wordsOf = (text: string) =>
  text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** "bag" matches "bags" and "bagged", but not "baggage". */
function sameWord(a: string, b: string) {
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  return (
    a === b ||
    (short.length > 2 &&
      long.length - short.length <= 3 &&
      long.startsWith(short))
  );
}

const same = (a: string | null, b: string | null) =>
  normalize(a ?? "") === normalize(b ?? "");

/** "Golf bag · Driver: 9 degrees" */
export function describe(memory: Place & { text: string }) {
  const place = [memory.set_name, memory.entry_name].filter(Boolean);
  return place.length ? `${place.join(" · ")}: ${memory.text}` : memory.text;
}

/**
 * What makes two memories the same. An entry of a set, and a plain memory
 * that spells out the entry's name, say the same thing. So does one copied
 * from how describe() shows it.
 */
const factOf = (memory: Place & { text: string }) =>
  normalize(describe(memory)).replaceAll(" · ", ": ");

const fingerprint = (memory: Place & { text: string }) =>
  hashSecret(factOf(memory));

// ---------------------------------------------------------------- reads

/** The only way an assistant's request reaches stored memories. */
function readable(db: Db, reader: Assistant): Memory[] {
  return db
    .prepare(
      `SELECT * FROM memories WHERE status = 'active'
        AND (visibility = 'shared' OR ?) ORDER BY updated_at DESC, id`,
    )
    .all(reader.trusted ? 1 : 0) as Memory[];
}

function noteReads(db: Db, reader: Assistant, memories: Memory[]) {
  const now = Date.now();
  const insert = db.prepare(
    `INSERT INTO reads (memory_id, assistant, first_at, last_at) VALUES (?, ?, ?, ?)
      ON CONFLICT DO UPDATE SET last_at = excluded.last_at`,
  );
  for (const memory of memories) insert.run(memory.id, reader.slug, now, now);
}

/**
 * Word matching over what the reader may see. Rarer words count for more.
 * Nothing here looks at a memory the reader can't read, not even to rank the
 * others, which a shared full-text index would do.
 */
function search(memories: Memory[], query: string): Memory[] {
  const words = [...new Set(wordsOf(query))];
  const texts = memories.map((memory) => wordsOf(describe(memory)));
  const matches = (tokens: string[], word: string) =>
    tokens.some((token) => sameWord(token, word));
  const weights = words.map((word) => {
    const found = texts.filter((tokens) => matches(tokens, word)).length;
    return Math.log(1 + memories.length / (found || 1));
  });
  return memories
    .map((memory, i) => ({
      memory,
      score: words.reduce(
        (sum, word, w) => sum + (matches(texts[i]!, word) ? weights[w]! : 0),
        0,
      ),
    }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .map(({ memory }) => memory);
}

function setsOf(memories: Memory[]) {
  const sets = new Map<string, { name: string; count: number }>();
  for (const { set_name } of memories) {
    if (!set_name) continue;
    const key = normalize(set_name);
    const known = sets.get(key);
    if (known) known.count++;
    else sets.set(key, { name: set_name, count: 1 });
  }
  return [...sets.values()];
}

/** What an assistant is sent for one memory. */
const view = (memory: Memory) => ({
  id: memory.id,
  memory: describe(memory),
  visibility: memory.visibility,
  saved_by: memory.written_by === "owner" ? "the user" : memory.written_by,
  updated: new Date(memory.updated_at).toISOString().slice(0, 10),
});

function send(db: Db, reader: Assistant, memories: Memory[]) {
  return transaction(db, () => {
    // Read again under the lock: the owner may have just hidden one.
    const now = new Map(readable(db, reader).map((m) => [m.id, m]));
    const current = memories.flatMap((memory) => now.get(memory.id) ?? []);
    noteReads(db, reader, current);
    return current.map(view);
  });
}

/** Best matches for the message first, then the newest, within a size limit. */
export function context(db: Db, reader: Assistant, query?: string) {
  const all = readable(db, reader);
  const matched = query ? search(all, query) : [];
  const picked: Memory[] = [];
  let chars = 0;
  for (const memory of new Set([...matched, ...all])) {
    chars += describe(memory).length;
    if (picked.length === CONTEXT_MAX_MEMORIES || chars > CONTEXT_MAX_CHARS)
      break;
    picked.push(memory);
  }
  return { memories: send(db, reader, picked), sets: setsOf(all) };
}

export function recall(
  db: Db,
  reader: Assistant,
  options: { query?: string; set?: string; limit?: number },
) {
  let found = readable(db, reader);
  if (options.set !== undefined)
    found = found.filter((memory) => same(memory.set_name, options.set!));
  if (options.query) found = search(found, options.query);
  return send(db, reader, found.slice(0, options.limit ?? 20));
}

export function list(db: Db, reader: Assistant, offset = 0, limit = 50) {
  const all = readable(db, reader);
  const next = offset + limit;
  return {
    memories: send(db, reader, all.slice(offset, next)),
    ...(next < all.length ? { next_offset: next } : {}),
  };
}

// ---------------------------------------------------------------- writes

function writeVersion(db: Db, id: string, changedBy: string) {
  db.prepare(
    `INSERT INTO versions
      SELECT id, (SELECT coalesce(max(revision), 0) + 1 FROM versions WHERE memory_id = m.id),
        text, set_name, entry_name, visibility, status, ?, updated_at
      FROM memories m WHERE id = ?`,
  ).run(changedBy, id);
}

function insert(
  db: Db,
  memory: Place & { text: string; visibility: Visibility },
  by: string,
): Memory {
  const id = `m_${randomBytes(5).toString("hex")}`;
  const now = Date.now();
  db.prepare(
    `INSERT INTO memories (id, text, set_name, entry_name, visibility, created_by, written_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    memory.text,
    memory.set_name,
    memory.entry_name,
    memory.visibility,
    by,
    by,
    now,
    now,
  );
  writeVersion(db, id, by);
  return find(db, id);
}

function update(
  db: Db,
  id: string,
  change: Partial<
    Pick<Memory, "text" | "set_name" | "entry_name" | "visibility" | "status">
  >,
  by: string,
): Memory {
  const before = find(db, id);
  const next = { ...before, ...change };
  const rewritten = describe(next) !== describe(before);
  db.prepare(
    `UPDATE memories SET text = ?, set_name = ?, entry_name = ?, visibility = ?, status = ?, written_by = ?, updated_at = ? WHERE id = ?`,
  ).run(
    next.text,
    next.set_name,
    next.entry_name,
    next.visibility,
    next.status,
    rewritten ? by : before.written_by,
    Date.now(),
    id,
  );
  writeVersion(db, id, by);
  return find(db, id);
}

const inSlot = (place: Place) => (memory: Memory) =>
  place.entry_name !== null &&
  memory.entry_name !== null &&
  same(memory.set_name, place.set_name) &&
  same(memory.entry_name, place.entry_name);

const saysTheSame = (memory: Place & { text: string }) => {
  const fact = factOf(memory);
  return (other: Memory) => factOf(other) === fact;
};

/**
 * A Private memory whose words this Shared one would repeat, under the same
 * label or none. Two different entries may hold the same value.
 */
const privateSource = (
  draft: Place & { text: string; visibility: Visibility },
  visible: Memory[],
) =>
  draft.visibility === "shared"
    ? visible.find(
        (memory) =>
          memory.visibility === "private" &&
          (saysTheSame(draft)(memory) ||
            (same(memory.text, draft.text) &&
              !(memory.entry_name && draft.entry_name))),
      )
    : undefined;

/** Checks the bare words too, so a forgotten fact can't return inside a set. */
function wasForgotten(
  db: Db,
  memory: Place & { text: string },
  visibilities: Visibility[],
) {
  const loose = { text: memory.text, set_name: null, entry_name: null };
  const query = db.prepare(
    `SELECT 1 FROM tombstones WHERE text_hash = ? AND visibility = ?`,
  );
  return [fingerprint(memory), fingerprint(loose)].some((hash) =>
    visibilities.some((visibility) => query.get(hash, visibility)),
  );
}

function bury(db: Db, memory: Memory) {
  db.prepare(`INSERT OR IGNORE INTO tombstones VALUES (?, ?, ?)`).run(
    fingerprint(memory),
    memory.visibility,
    Date.now(),
  );
}

/**
 * Only for the memory's own visibility. Lifting the Shared block because of a
 * Private memory would tell a Shared-only assistant that something changed.
 */
function unbury(
  db: Db,
  memory: Place & { text: string; visibility: Visibility },
) {
  const loose = { text: memory.text, set_name: null, entry_name: null };
  db.prepare(
    `DELETE FROM tombstones WHERE text_hash IN (?, ?) AND visibility = ?`,
  ).run(fingerprint(memory), fingerprint(loose), memory.visibility);
}

export type SaveInput = {
  text: string;
  set?: string;
  entry?: string;
  visibility?: Visibility;
  /** Change this memory instead of adding one. */
  replaces?: string;
};

export type SaveResult =
  | { status: "saved" | "updated" | "already_saved"; memory: ReturnType<typeof view>; note?: string }
  | { status: "handed_over"; note: string };

/** The one answer a Shared-only assistant ever gets for a Private save. */
export const HANDED_OVER: SaveResult = {
  status: "handed_over",
  note: "Passed on as a Private memory. You read only Shared memories, so you can't see it, change it or check on it. Don't send it again.",
};

const FORGOTTEN =
  "The user had this forgotten, so it can't be saved again. Don't retry with other words.";

export function save(db: Db, writer: Assistant, input: SaveInput): SaveResult {
  const text = clean(input.text, MAX_TEXT, "memory");
  const place = cleanPlace(input.set, input.entry);

  return transaction(db, () => {
    if (!writer.trusted && input.visibility === "private") {
      if (input.replaces)
        throw new MemoryError("Only the user can make a memory Private.");
      saveUnseen(db, writer, { text, ...place });
      return HANDED_OVER;
    }

    const visible = readable(db, writer);
    if (input.replaces) {
      const target = visible.find((memory) => memory.id === input.replaces);
      if (!target) throw new MemoryError(NOT_FOUND);
      // A trusted assistant writes Private unless told otherwise, so it has
      // to mean it before new words reach every assistant.
      if (writer.trusted && target.visibility === "shared" && !input.visibility)
        throw new MemoryError(
          "That memory is Shared, so every assistant would read the change. If the user is fine with that, send it again with visibility: shared.",
        );
      return change(db, writer, target, visible, {
        text,
        ...(place.set_name ? place : pickPlace(target)),
        visibility: input.visibility ?? target.visibility,
      });
    }

    const visibility =
      input.visibility ?? (writer.trusted ? "private" : "shared");
    // A taken slot is updated, but only one with the same visibility.
    const slot = visible.filter(inSlot(place));
    const target = slot.find((memory) => memory.visibility === visibility);
    if (target)
      return change(db, writer, target, visible, {
        text,
        ...pickPlace(target),
        visibility: target.visibility,
      });

    const draft = { text, ...place, visibility };
    const repeat =
      privateSource(draft, visible) ?? visible.find(saysTheSame(draft));
    if (repeat) {
      noteReads(db, writer, [repeat]);
      return {
        status: "already_saved",
        memory: view(repeat),
        ...(repeat.visibility !== visibility
          ? { note: "Only the user can change who a memory is for." }
          : {}),
      };
    }
    if (wasForgotten(db, draft, visibilitiesOf(writer)))
      throw new MemoryError(FORGOTTEN);
    // Counts only what the writer can see, so the limit tells it nothing.
    if (
      visible.filter((memory) => memory.created_by === writer.slug).length >=
      MAX_PER_ASSISTANT
    )
      throw new MemoryError(
        "You have saved as many memories as this server allows. Nothing was saved.",
      );
    const saved = insert(db, draft, writer.slug);
    noteReads(db, writer, [saved]);
    return {
      status: "saved",
      memory: view(saved),
      ...(slot[0]
        ? {
            note: `Saved apart from ${slot[0].id}, which holds the same entry as a ${slot[0].visibility} memory and wasn't changed.`,
          }
        : {}),
    };
  });
}

const pickPlace = ({ set_name, entry_name }: Memory): Place => ({
  set_name,
  entry_name,
});

const visibilitiesOf = (writer: Assistant): Visibility[] =>
  writer.trusted ? ["private", "shared"] : ["shared"];

function change(
  db: Db,
  writer: Assistant,
  target: Memory,
  visible: Memory[],
  next: Place & { text: string; visibility: Visibility },
): SaveResult {
  if (next.visibility !== target.visibility)
    throw new MemoryError("Only the user can change who a memory is for.");
  if (describe(next) === describe(target)) {
    noteReads(db, writer, [target]);
    return { status: "already_saved", memory: view(target) };
  }
  const clash = visible.find(
    (memory) =>
      memory.id !== target.id &&
      memory.visibility === target.visibility &&
      inSlot(next)(memory),
  );
  if (clash)
    throw new MemoryError(`That entry already exists as ${clash.id}. Change that one.`);
  const source = privateSource(next, visible);
  if (source)
    throw new MemoryError(
      `${source.id} already says that as a Private memory, so nothing was changed. Only the user can change who a memory is for.`,
    );
  if (wasForgotten(db, next, visibilitiesOf(writer)))
    throw new MemoryError(FORGOTTEN);
  const updated = update(db, target.id, next, writer.slug);
  noteReads(db, writer, [updated]);
  return { status: "updated", memory: view(updated) };
}

/**
 * A Shared-only assistant's Private save. A repeat or a forgotten fact is
 * dropped. If the slot is taken, this is kept beside it as an unnamed memory
 * of the set: the writer can't see what it would be replacing. It hears the
 * same answer each time.
 */
function saveUnseen(db: Db, writer: Assistant, memory: Place & { text: string }) {
  let draft = { ...memory, visibility: "private" as const };
  const known = db
    .prepare(`SELECT * FROM memories WHERE status = 'active' AND visibility = 'private'`)
    .all() as Memory[];
  const own = known.filter((other) => other.created_by === writer.slug);
  if (own.length >= MAX_PER_ASSISTANT) return;
  if (known.some(saysTheSame(draft))) return;
  if (wasForgotten(db, draft, ["private", "shared"])) return;
  if (known.some(inSlot(draft)))
    draft = { ...draft, entry_name: null, text: `${draft.entry_name}: ${draft.text}` };
  insert(db, draft, writer.slug);
}

const NOT_FOUND = "No memory with that id. Use an id from recall_memory.";

/** Hides it from every assistant. Only the owner can restore or purge it. */
export function forget(db: Db, writer: Assistant, id: string) {
  transaction(db, () => {
    const target = readable(db, writer).find((memory) => memory.id === id);
    if (!target) throw new MemoryError(NOT_FOUND);
    bury(db, update(db, id, { status: "forgotten" }, writer.slug));
  });
}

// ---------------------------------------------------------------- the owner

/** The owner's own commands (src/cli.ts). No assistant can reach these. */
export const owner = {
  list(db: Db, status: Memory["status"] = "active") {
    return db
      .prepare(`SELECT * FROM memories WHERE status = ? ORDER BY updated_at DESC, id`)
      .all(status) as Memory[];
  },

  add(
    db: Db,
    input: { text: string; set?: string; entry?: string; visibility: Visibility },
  ) {
    const draft = {
      text: clean(input.text, MAX_TEXT, "memory"),
      ...cleanPlace(input.set, input.entry),
      visibility: input.visibility,
    };
    return transaction(db, () => {
      assertFree(db, draft);
      unbury(db, draft);
      return insert(db, draft, "owner");
    });
  },

  edit(db: Db, id: string, rawText: string) {
    const text = clean(rawText, MAX_TEXT, "memory");
    return transaction(db, () => {
      assertActive(find(db, id));
      const next = update(db, id, { text }, "owner");
      unbury(db, next);
      return next;
    });
  },

  setVisibility(db: Db, id: string, visibility: Visibility) {
    return transaction(db, () => {
      const memory = find(db, id);
      assertActive(memory);
      if (memory.visibility === visibility) return memory;
      assertFree(db, { ...memory, visibility }, id);
      unbury(db, { ...memory, visibility });
      return update(db, id, { visibility }, "owner");
    });
  },

  forget(db: Db, id: string) {
    return transaction(db, () => {
      assertActive(find(db, id));
      const memory = update(db, id, { status: "forgotten" }, "owner");
      bury(db, memory);
      return memory;
    });
  },

  restore(db: Db, id: string) {
    return transaction(db, () => {
      const memory = find(db, id);
      if (memory.status === "active") return memory;
      assertFree(db, memory, id);
      unbury(db, memory);
      return update(db, id, { status: "active" }, "owner");
    });
  },

  /** Erases the words, their history and who read them. A hash stays. */
  purge(db: Db, id: string) {
    transaction(db, () => {
      bury(db, find(db, id));
      db.prepare(`DELETE FROM memories WHERE id = ?`).run(id);
    });
    // Copies of the words can linger in the write-ahead log until this.
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  },

  show(db: Db, id: string) {
    return {
      memory: find(db, id),
      history: db
        .prepare(`SELECT * FROM versions WHERE memory_id = ? ORDER BY revision`)
        .all(id) as (Memory & { changed_by: string; changed_at: number })[],
      seenBy: db
        .prepare(
          `SELECT a.name, r.first_at, r.last_at FROM reads r
            JOIN assistants a ON a.slug = r.assistant WHERE r.memory_id = ? ORDER BY r.first_at`,
        )
        .all(id) as { name: string; first_at: number; last_at: number }[],
    };
  },
};

function find(db: Db, id: string): Memory {
  const row = db.prepare(`SELECT * FROM memories WHERE id = ?`).get(id);
  if (!row) throw new MemoryError(`No memory with the id "${id}".`);
  return row as Memory;
}

function assertActive(memory: Memory) {
  if (memory.status !== "active")
    throw new MemoryError(`${memory.id} is forgotten. Restore it first.`);
}

function assertFree(
  db: Db,
  memory: Place & { visibility: Visibility },
  exceptId?: string,
) {
  const taken = owner
    .list(db)
    .find(
      (other) =>
        other.id !== exceptId &&
        other.visibility === memory.visibility &&
        inSlot(memory)(other),
    );
  if (taken)
    throw new MemoryError(
      `${taken.id} already holds that entry as a ${taken.visibility === "private" ? "Private" : "Shared"} memory. Change that one instead.`,
    );
}
