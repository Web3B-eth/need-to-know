import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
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

test("a Shared-only assistant can't tell whether Private memories exist", (t) => {
  const script = (db: Db, me: Assistant, hidden: { id?: string; gone?: string }) => {
    const shared = owner.add(db, { text: "Plays golf on Sundays", visibility: "shared" });
    let now = Date.now();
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
      // Forgotten as Shared, then saved, edited or restored as Private.
      ...["Collects stamps", "Collects coins", "Collects maps"].flatMap((text) => [
        () => save(db, me, { text }),
        () => save(db, me, { text, visibility: "private" }),
      ]),
      () => list(db, me),
    ].map((step) => {
      // Both runs keep the same time, so only what is stored can differ.
      mock.timers.setTime((now += 1000));
      return observe(step);
    });
  };
  mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
  t.after(() => mock.timers.reset());
  const without = fresh();
  const withPrivate = fresh();
  for (const { db } of [without, withPrivate])
    for (const text of ["Collects stamps", "Collects coins", "Collects maps"])
      owner.forget(db, owner.add(db, { text, visibility: "shared" }).id);
  owner.add(withPrivate.db, { text: "Collects stamps", visibility: "private" });
  const coins = owner.add(withPrivate.db, { text: "Collects things", visibility: "private" });
  owner.edit(withPrivate.db, coins.id, "Collects coins");
  const maps = owner.add(withPrivate.db, { text: "Collects maps", visibility: "private" });
  owner.forget(withPrivate.db, maps.id);
  owner.restore(withPrivate.db, maps.id);
  const secret = owner.add(withPrivate.db, { text: "Allergic to penicillin", visibility: "private" });
  owner.add(withPrivate.db, { text: "10 degrees", set: "Golf bag", entry: "Driver", visibility: "private" });
  const gone = owner.add(withPrivate.db, { text: "Used to smoke", visibility: "private" });
  owner.forget(withPrivate.db, gone.id);

  assert.deepEqual(
    script(withPrivate.db, withPrivate.outsider, { id: secret.id, gone: gone.id }),
    script(without.db, without.outsider, {}),
  );
  // And it never overwrote the entry it couldn't see.
  const all = owner.list(withPrivate.db);
  const driver = all.filter((m) => m.entry_name === "Driver");
  assert.ok(all.some((m) => m.text === "Driver: 8 degrees" && !m.entry_name));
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

test("a trusted assistant's words stay Private unless it says otherwise", () => {
  const place = { set: "Travel", entry: "Next stop" };
  const open = add("Oslo", "shared", place);
  assert.equal(save(db, trusted, { text: "Rehab clinic", ...place }).status, "saved");
  assert.throws(
    () => save(db, trusted, { text: "Rehab clinic", replaces: open.id }),
    /every assistant would read/,
  );
  // Not even on purpose, when a Private memory already says it.
  for (const input of [place, { replaces: open.id }])
    assert.throws(
      () => save(db, trusted, { text: "Rehab clinic", visibility: "shared", ...input }),
      /already says that/,
    );
  assert.deepEqual(recall(db, outsider, {}).map((m) => m.memory), ["Travel · Next stop: Oslo"]);
  // Or under another label.
  add("Seeing a therapist", "private");
  for (const input of [place, { set: "Health", entry: "Note" }, { set: "Health" }]) {
    let result;
    try {
      result = save(db, trusted, { text: "seeing a therapist.", visibility: "shared", ...input }).status;
    } catch (error) {
      result = (error as Error).message;
    }
    assert.match(result, /already_saved|already says that/);
  }
  assert.equal(recall(db, outsider, {}).length, 1);
  // Or copied the way it was shown.
  const shown = add("Clinic at noon", "private", { set: "Travel", entry: "Tuesday" });
  const copy = { text: "Travel · Tuesday: Clinic at noon", visibility: "shared" as const };
  assert.equal(save(db, trusted, copy).status, "already_saved");
  owner.forget(db, shown.id);
  assert.throws(() => save(db, trusted, copy), /forg/i);
  assert.equal(recall(db, outsider, {}).length, 1);
  // Two different entries may still hold the same value.
  add("9 degrees", "private", { set: "Golf bag", entry: "Driver" });
  const wood = save(db, trusted, { text: "9 degrees", visibility: "shared", set: "Golf bag", entry: "3 wood" });
  assert.equal(wood.status, "saved");
  owner.forget(db, wood.status === "saved" ? wood.memory.id : "");
  save(db, trusted, { text: "Bergen", visibility: "shared", ...place, entry: "Next stop." });
  assert.deepEqual(recall(db, outsider, {}).map((m) => m.memory), ["Travel · Next stop: Bergen"]);
});

test("a Private handover leaves the entry it lands on usable", () => {
  const place = { set: "Golf bag", entry: "Driver" };
  save(db, trusted, { text: "9 degrees", ...place });
  save(db, outsider, { text: "8 degrees", visibility: "private", ...place });
  save(db, outsider, { text: "8 degrees", visibility: "private", ...place });
  assert.equal(owner.list(db).length, 2);
  assert.equal(save(db, trusted, { text: "10 degrees", ...place }).status, "updated");
  // It can become the entry's value, and forgetting it sticks.
  assert.equal(save(db, trusted, { text: "8 degrees", ...place }).status, "updated");
  for (const memory of owner.list(db)) owner.forget(db, memory.id);
  save(db, outsider, { text: "8 degrees", visibility: "private", ...place });
  assert.deepEqual(owner.list(db), []);
});

test("a memory names whoever wrote its current words", () => {
  const memory = add("Likes tea", "shared");
  const writer = () => recall(db, trusted, {})[0]!.saved_by;
  assert.equal(writer(), "the user");
  save(db, outsider, { text: "Likes coffee", replaces: memory.id });
  assert.equal(writer(), "outsider");
  owner.setVisibility(db, memory.id, "private");
  owner.forget(db, memory.id);
  owner.restore(db, memory.id);
  assert.equal(writer(), "outsider");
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
  // A forgotten entry's value is still fine somewhere else.
  const place = { set: "Golf bag", entry: "Driver" };
  owner.forget(db, add("9 degrees", "shared", place).id);
  assert.throws(() => save(db, outsider, { text: "9 degrees", ...place }), /had this forgotten/);
  assert.equal(save(db, outsider, { text: "9 degrees", ...place, entry: "3 wood" }).status, "saved");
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
