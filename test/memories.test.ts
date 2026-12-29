import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { addAssistant, type Assistant, setTrusted, getAssistant } from "../src/assistants.ts";
import { type Db, openDatabase } from "../src/db.ts";
import { context, forget, list, owner, recall, save } from "../src/memories.ts";

let db: Db;
let outsider: Assistant;
let trusted: Assistant;

function fresh() {
  const db = openDatabase(":memory:");
  const outsider = addAssistant(db, "Outsider");
  const { slug } = addAssistant(db, "Confidant");
  setTrusted(db, slug, true);
  return { db, outsider, trusted: getAssistant(db, slug) };
}
beforeEach(() => ({ db, outsider, trusted } = fresh()));

const add = (text: string, visibility: "private" | "shared", place = {}) =>
  owner.add(db, { text, visibility, ...place });

/** Everything an assistant can observe, with ids and dates blanked. */
function observe(run: () => unknown) {
  let result;
  try {
    result = run();
  } catch (error) {
    result = `refused: ${(error as Error).message}`;
  }
  return JSON.stringify(result).replace(/m_[0-9a-f]{10}/g, "m_x");
}

test("a new assistant is Shared-only", () => {
  assert.equal(addAssistant(db, "New one").trusted, false);
});

test("only a trusted assistant is sent Private memories", () => {
  add("Allergic to penicillin", "private");
  add("Likes window seats", "shared");
  for (const read of [
    (a: Assistant) => context(db, a, "allergic penicillin").memories,
    (a: Assistant) => recall(db, a, {}),
    (a: Assistant) => list(db, a).memories,
  ]) {
    assert.deepEqual(read(outsider).map((m) => m.memory), ["Likes window seats"]);
    assert.equal(read(trusted).length, 2);
  }
  assert.deepEqual(recall(db, outsider, { query: "penicillin" }), []);
});

test("a Shared-only assistant can't tell whether Private memories exist", () => {
  const script = (db: Db, me: Assistant, hidden: { id?: string; gone?: string }) => {
    const shared = owner.add(db, { text: "Plays golf on Sundays", visibility: "shared" });
    return [
      () => context(db, me, "golf driver allergic penicillin"),
      () => recall(db, me, { query: "allergic" }),
      () => recall(db, me, { set: "Golf bag" }),
      () => list(db, me),
      () => forget(db, me, hidden.id ?? "m_0000000000"),
      () => forget(db, me, hidden.gone ?? "m_0000000000"),
      () => save(db, me, { text: "x", replaces: hidden.id ?? "m_0000000000" }),
      // The same words, the same slot, and a fact the user had forgotten.
      () => save(db, me, { text: "Allergic to penicillin", visibility: "private" }),
      () => save(db, me, { text: "Allergic to penicillin" }),
      () => save(db, me, { text: "9 degrees", set: "Golf bag", entry: "Driver" }),
      () => save(db, me, { text: "8 degrees", set: "Golf bag", entry: "Driver", visibility: "private" }),
      () => save(db, me, { text: "Used to smoke", visibility: "private" }),
      () => save(db, me, { text: "Used to smoke" }),
      () => save(db, me, { text: "x", replaces: shared.id, visibility: "private" }),
      () => list(db, me),
    ].map(observe);
  };
  const without = fresh();
  const withPrivate = fresh();
  const secret = owner.add(withPrivate.db, { text: "Allergic to penicillin", visibility: "private" });
  owner.add(withPrivate.db, { text: "10 degrees", set: "Golf bag", entry: "Driver", visibility: "private" });
  const gone = owner.add(withPrivate.db, { text: "Used to smoke", visibility: "private" });
  owner.forget(withPrivate.db, gone.id);

  assert.deepEqual(
    script(withPrivate.db, withPrivate.outsider, { id: secret.id, gone: gone.id }),
    script(without.db, without.outsider, {}),
  );
  // And it never overwrote the entry it couldn't see.
  const driver = owner.list(withPrivate.db).filter((m) => m.entry_name === "Driver");
  assert.ok(driver.some((m) => m.text === "10 degrees" && m.visibility === "private"));
});

test("saves default to who the writer is", () => {
  save(db, outsider, { text: "Has a dog" });
  save(db, trusted, { text: "Has a cat" });
  const by = Object.fromEntries(owner.list(db).map((m) => [m.text, m]));
  assert.equal(by["Has a dog"]!.visibility, "shared");
  assert.equal(by["Has a dog"]!.created_by, "outsider");
  assert.equal(by["Has a cat"]!.visibility, "private");
});

test("no assistant can change who a memory is for", () => {
  const secret = add("Seeing a therapist", "private");
  const open = add("Likes tea", "shared");
  assert.throws(
    () => save(db, trusted, { text: "x", replaces: secret.id, visibility: "shared" }),
    /Only the user/,
  );
  assert.throws(
    () => save(db, trusted, { text: "x", replaces: open.id, visibility: "private" }),
    /Only the user/,
  );
  // Nor by saving the same words again as Shared.
  const again = save(db, trusted, { text: "Seeing a therapist", visibility: "shared" });
  assert.equal(again.status, "already_saved");
  assert.equal(owner.show(db, secret.id).memory.visibility, "private");
});

test("a named entry is updated in place, and keeps its history", () => {
  const place = { set: "Golf bag", entry: "Driver" };
  save(db, outsider, { text: "9 degrees", ...place });
  const result = save(db, outsider, { text: "10.5 degrees", set: "golf bag", entry: "driver" });
  assert.equal(result.status, "updated");
  const [memory, ...others] = owner.list(db);
  assert.equal(others.length, 0);
  assert.equal(memory!.text, "10.5 degrees");
  assert.deepEqual(owner.show(db, memory!.id).history.map((v) => v.text), [
    "9 degrees",
    "10.5 degrees",
  ]);
  assert.deepEqual(context(db, outsider).sets, [{ name: "Golf bag", count: 1 }]);
});

test("repeats are recognized, but symbols still count", () => {
  save(db, outsider, { text: "Prefers C++" });
  assert.equal(save(db, outsider, { text: "prefers  c++." }).status, "already_saved");
  assert.equal(save(db, outsider, { text: "Prefers C#" }).status, "saved");
});

test("a forgotten memory stays forgotten until the owner says otherwise", () => {
  save(db, outsider, { text: "Drives a Volvo" });
  const [memory] = owner.list(db);
  forget(db, outsider, memory!.id);
  assert.deepEqual(recall(db, trusted, {}), []);
  for (const input of [
    { text: "drives a volvo!" },
    { text: "Drives a Volvo", set: "Cars", entry: "Main" },
  ])
    assert.throws(() => save(db, outsider, input), /had this forgotten/);
  owner.restore(db, memory!.id);
  assert.equal(recall(db, outsider, {}).length, 1);
});

test("purge erases the words but still blocks them", () => {
  const memory = add("Lives on Elm Street", "shared");
  recall(db, outsider, {});
  owner.purge(db, memory.id);
  for (const table of ["memories", "versions", "reads"])
    assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n, 0);
  assert.throws(
    () => save(db, outsider, { text: "Lives on Elm Street" }),
    /had this forgotten/,
  );
});

test("the owner sees which assistants were sent a memory", () => {
  const memory = add("Likes jazz", "shared");
  assert.deepEqual(owner.show(db, memory.id).seenBy, []);
  recall(db, outsider, { query: "jazz" });
  assert.deepEqual(owner.show(db, memory.id).seenBy.map((s) => s.name), ["Outsider"]);
});

test("sharing onto a taken entry is refused", () => {
  const place = { set: "Home", entry: "Wifi name" };
  const hidden = add("Burrow", "private", place);
  add("Guest", "shared", place);
  assert.throws(() => owner.setVisibility(db, hidden.id, "shared"), /already holds/);
});

test("invisible characters are removed and long text is refused", () => {
  save(db, outsider, { text: "Likes\u202E tea\u200B\u{E0041}\n now" });
  assert.equal(owner.list(db)[0]!.text, "Likes tea now");
  assert.throws(() => save(db, outsider, { text: "a".repeat(501) }), /at most 500/);
  assert.throws(() => save(db, outsider, { text: " \u200B " }), /empty/);
});

test("context stays within its size limit", () => {
  for (let i = 0; i < 40; i++) add(`Fact ${i} ${"word ".repeat(60)}`, "shared");
  const { memories } = context(db, outsider, "fact 7");
  assert.ok(memories.map((m) => m.memory).join("").length <= 4000);
  assert.match(memories[0]!.memory, /^Fact 7 /);
});
