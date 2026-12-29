#!/usr/bin/env node
/** The owner's side: everything an assistant isn't allowed to do. */
import { parseArgs } from "node:util";
import {
  addAssistant,
  createToken,
  getAssistant,
  listAssistants,
  removeAssistant,
  setTrusted,
} from "./assistants.ts";
import { databasePath, publicOrigin } from "./config.ts";
import { type Db, openDatabase } from "./db.ts";
import { MemoryError } from "./errors.ts";
import { describe, type Memory, owner } from "./memories.ts";
import { createSignInCode } from "./oauth.ts";

const HELP = `Need to Know: one memory for all your assistants.

Assistants
  add <name>             Add an assistant. It starts Shared-only.
  assistants             List them
  code <assistant>       Make a one-time sign-in code (ChatGPT, Claude, Gemini)
  token <assistant>      Make a token to paste instead (replaces the last one)
  trust <assistant>      Let it read Private memories too
  untrust <assistant>    Back to Shared only
  remove <assistant>     Disconnect it. The memories it saved stay.

Memories
  list                   Everything saved. Add --private, --shared or --forgotten
  show <id>              One memory, its history and who has seen it
  remember <text>        Save one yourself. Private unless you add --shared.
                         --set <name> and --entry <name> file it in a set.
  edit <id> <text>       Change its words
  share <id>             Let every assistant read it
  unshare <id>           Back to trusted assistants only
  forget <id>            Hide it, and stop assistants saving it again
  restore <id>           Undo that
  purge <id> --yes       Erase it for good, history included
  export                 Everything, as JSON
`;

const day = (ms: number) => new Date(ms).toLocaleDateString("sv-SE");
const label = (visibility: string) =>
  visibility === "private" ? "Private" : "Shared";
const line = (m: Memory) =>
  `${m.id}  ${label(m.visibility).padEnd(7)}  ${describe(m)}  (${m.created_by}, ${day(m.updated_at)})`;

function run(db: Db, argv: string[]): string {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      private: { type: "boolean" },
      shared: { type: "boolean" },
      forgotten: { type: "boolean" },
      set: { type: "string" },
      entry: { type: "string" },
      yes: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, ...rest] = positionals;
  const need = (what: string) => {
    const value = rest[0];
    if (!value) throw new MemoryError(`Which ${what}? Try "${command} <${what}>".`);
    return value;
  };
  if (values.private && values.shared)
    throw new MemoryError("Choose --private or --shared, not both.");

  switch (values.help ? undefined : command) {
    case undefined:
    case "help":
      return HELP;

    case "add": {
      if (!rest.length) throw new MemoryError('Which name? Try "add Claude".');
      const { slug, name } = addAssistant(db, rest.join(" "));
      return `Added ${name}. It reads Shared memories only.
Connect it with "code ${slug}" if it signs in, or "token ${slug}" if it takes a token.`;
    }
    case "assistants": {
      const all = listAssistants(db);
      if (!all.length) return 'No assistants yet. Try "add Claude".';
      return all
        .map((a) => {
          const ways = [
            a.signIns && `${a.signIns} sign-in${a.signIns > 1 ? "s" : ""}`,
            a.hasToken && "token",
          ].filter(Boolean);
          return `${a.slug}  ${a.trusted ? "Trusted: Private and Shared" : "Shared only"}  (${ways.join(", ") || "not connected"})`;
        })
        .join("\n");
    }
    case "code": {
      const slug = need("assistant");
      const origin = publicOrigin();
      if (!origin)
        throw new MemoryError(
          `Sign-in needs PUBLIC_URL, your server's https address. Without it, use "token ${slug}".`,
        );
      return `Server address: ${origin.origin}/mcp
Sign-in code:   ${createSignInCode(db, slug)}
It works once, for 10 minutes.`;
    }
    case "token": {
      const slug = need("assistant");
      const token = createToken(db, slug);
      return `Server address: ${publicOrigin()?.origin ?? "http://127.0.0.1:8787"}/mcp
Token:          ${token}
Shown once. Treat it like a password.`;
    }
    case "trust": {
      const { slug, name } = getAssistant(db, need("assistant"));
      setTrusted(db, slug, true);
      return `${name} can now read Private memories. The company behind it sees any it reads.`;
    }
    case "untrust": {
      const { slug, name } = getAssistant(db, need("assistant"));
      setTrusted(db, slug, false);
      return `${name} reads Shared memories only from now on. It may still know what it already read.`;
    }
    case "remove": {
      const { slug, name } = getAssistant(db, need("assistant"));
      removeAssistant(db, slug);
      return `Disconnected ${name}. The memories it saved are still here.`;
    }

    case "list": {
      const found = owner
        .list(db, values.forgotten ? "forgotten" : "active")
        .filter(
          (m) =>
            (!values.private || m.visibility === "private") &&
            (!values.shared || m.visibility === "shared"),
        );
      return found.map(line).join("\n") || "Nothing here.";
    }
    case "show": {
      const { memory, history, seenBy } = owner.show(db, need("id"));
      return [
        line(memory) + (memory.status === "forgotten" ? "  FORGOTTEN" : ""),
        "\nHistory",
        ...history.map(
          (v) =>
            `  ${day(v.changed_at)}  ${v.changed_by}: ${describe(v)} [${label(v.visibility)}${v.status === "forgotten" ? ", forgotten" : ""}]`,
        ),
        "\nSeen by",
        ...(seenBy.length
          ? seenBy.map((s) => `  ${s.name}, last on ${day(s.last_at)}`)
          : ["  No assistant"]),
      ].join("\n");
    }
    case "remember": {
      if (!rest.length)
        throw new MemoryError('What? Try "remember \\"I am vegetarian\\"".');
      const memory = owner.add(db, {
        text: rest.join(" "),
        set: values.set,
        entry: values.entry,
        visibility: values.shared ? "shared" : "private",
      });
      return `Saved. ${line(memory)}`;
    }
    case "edit": {
      const id = need("id");
      if (rest.length < 2)
        throw new MemoryError('Changed to what? Try "edit <id> <text>".');
      return `Changed. ${line(owner.edit(db, id, rest.slice(1).join(" ")))}`;
    }
    case "share":
      return `Every assistant can read this now. ${line(owner.setVisibility(db, need("id"), "shared"))}`;
    case "unshare": {
      const id = need("id");
      const memory = owner.setVisibility(db, id, "private");
      const seen = owner.show(db, id).seenBy.map((s) => s.name);
      return `Trusted assistants only from now on. ${line(memory)}${seen.length ? `\nAlready seen by: ${seen.join(", ")}. That can't be undone.` : ""}`;
    }
    case "forget":
      return `Forgotten. "restore ${owner.forget(db, need("id")).id}" brings it back.`;
    case "restore":
      return `Restored. ${line(owner.restore(db, need("id")))}`;
    case "purge": {
      const id = need("id");
      if (!values.yes)
        throw new MemoryError(
          `This can't be undone. To erase it: purge ${id} --yes`,
        );
      owner.purge(db, id);
      return "Erased. Assistants and backups may still hold copies.";
    }
    case "export":
      return JSON.stringify(
        [...owner.list(db), ...owner.list(db, "forgotten")],
        null,
        2,
      );
    default:
      throw new MemoryError(`There's no "${command}" command. Try "help".`);
  }
}

const db = openDatabase(databasePath());
try {
  console.log(run(db, process.argv.slice(2)));
} catch (error) {
  const known =
    error instanceof MemoryError ||
    (error as { code?: string }).code?.startsWith("ERR_PARSE_ARGS");
  if (!known) throw error;
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  db.close();
}
