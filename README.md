# Need to Know

One memory for all your AI assistants, on your own server, where each assistant hears only what you allow.

Tell Claude you've moved house, and ChatGPT knows too. Tell it something Private, and only the assistants you trust ever hear it.

> [!WARNING]
> **This is a proof of concept, and nobody maintains it.** There will be no updates or security fixes. It runs on the open internet and stores what you save in plain text, so don't put anything in it you couldn't stand to leak. Read it, borrow from it, fork it.

## The idea

Most shared-memory servers give every connected assistant everything. This one asks who's listening.

- Every memory is **Private** or **Shared**.
- Every assistant starts **Shared-only**. You can **trust** one, and it then reads Private memories too.
- Only you can change who a memory is for, from the command line. Assistants can't.
- A Shared-only assistant isn't told whether you have Private memories. It gets the same note, the same errors and the same receipts either way.

| | Reads Shared | Reads Private | What it saves is, by default |
| --- | --- | --- | --- |
| Shared-only assistant | Yes | No | Shared |
| Trusted assistant | Yes | Yes | Private |

You also get:

- **Who said it.** Each memory records which assistant last wrote it, taken from its sign-in and not from what it claims.
- **Who's heard it.** `show` lists the assistants that have been sent a memory.
- **Forgetting that sticks.** Once a memory is forgotten, assistants can't save it again in the same words.
- **Sets.** "Golf bag · Driver: 9 degrees" is a named entry, so a new value replaces the old one and keeps the history.

## Try it

You need Docker.

```bash
docker compose up -d --build
alias ntk='docker compose exec need-to-know node src/cli.ts'

ntk add Claude                          # starts Shared-only
ntk token claude                        # prints an address and a token
ntk remember "Allergic to penicillin"   # Private unless you add --shared
ntk help
```

That's enough for an assistant on the same computer that accepts a token. Without Docker, use Node 24 or later: `npm ci`, `npm start`, and `npm run -s ntk -- help`.

### Connect assistants in the cloud

Claude, ChatGPT, Gemini and Grok Bot reach your server from their own, so it needs a public https address. Point one of these at `127.0.0.1:8787`:

- **At home:** a tunnel, such as [Tailscale Funnel](https://tailscale.com/kb/1223/funnel) or [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/).
- **On a rented server:** a reverse proxy with a certificate, such as [Caddy](https://caddyserver.com/docs/quick-starts/reverse-proxy).

Then turn on sign-in with that address, with no path after it:

```bash
echo 'PUBLIC_URL=https://memory.example.com' > .env
docker compose up -d

ntk add ChatGPT
ntk code chatgpt    # a sign-in code that works once, for 10 minutes
```

In the assistant, add a custom connector with the address `https://memory.example.com/mcp`. It opens a sign-in page: type the code there. For assistants that take a bearer token, use `ntk token` instead.

To check the split, save one Private and one Shared memory, then ask a Shared-only assistant what it knows about you.

### What the vendors allow

From their help pages in December 2026. **No assistant has been tested against this repo yet.**

| Assistant | Custom servers | Connect with |
| --- | --- | --- |
| [Claude](https://support.claude.com/en/articles/11175166-getting-started-with-custom-connectors) | All plans; Free allows one | Sign-in or token |
| [ChatGPT](https://help.openai.com/en/articles/12584461-developer-mode-and-full-mcp-connectors-in-chatgpt) | Lists Business, Enterprise and Edu, on the web | Sign-in |
| [Gemini](https://support.google.com/gemini/answer/17209137) | Adults in the US with a personal account, in English | Sign-in |
| [Grok Bot](https://docs.grok.com/grok-bot/mcp) | No plan named | Sign-in or token |

Using **Hermes**? See [Who's Listening](https://github.com/Web3B-eth/whos-listening), a plugin built on the same idea. It decides per model and per chat app, which only works from inside the agent.

## What it can't do

- **It can't make an assistant look.** The assistant decides when to call the memory tools. If it doesn't, say "check my memory", or add that to its custom instructions.
- **Trust covers the whole assistant.** The server can't see which model is answering or who else can read the chat. Trusting an assistant means trusting the company that runs it with everything Private.
- **Reading can't be undone.** Untrusting an assistant, or making a memory Private, only stops the next read.
- **A trusted assistant can repeat things.** It could reword something Private and save it as Shared, by mistake or because a web page tricked it. Trust as few as you can, and look over `ntk list --shared` now and then.
- **Assistants can mislead each other.** One could save something false that the others then read. The tools that read memories say they are information and not instructions, but a model may not listen.
- **Forgetting matches words, not meaning.** A reworded version can be saved again. Forgetting a named entry blocks that value in that entry only. And a Shared-only assistant can save something you had forgotten as Private, because refusing would tell it that you did.
- **The server's owner sees everything.** The database isn't encrypted. Neither are your backups of it.

## How it works

It's a small Node server with one SQLite file and three runtime dependencies. Nothing calls out to any other service.

| File | What's in it |
| --- | --- |
| [`src/memories.ts`](src/memories.ts) | The Private/Shared rules. Start here. |
| [`src/tools.ts`](src/tools.ts) | The five tools assistants see, and the words that tell them how to behave |
| [`src/oauth.ts`](src/oauth.ts) | Sign-in: OAuth 2.1 with PKCE and self-registration |
| [`src/assistants.ts`](src/assistants.ts) | Assistants, tokens and trust |
| [`src/cli.ts`](src/cli.ts) | Your commands |

Some choices worth borrowing:

- **One way in.** Every assistant read goes through a single `readable` function. Search ranks only what it returns, so hidden memories can't affect the order of visible ones.
- **Test for sameness.** [One test](test/memories.test.ts) runs the same requests against a server with Private memories and one without, and requires identical answers.
- **A save it can't check on.** A Shared-only assistant can hand over a Private memory ("keep this from the others"). It always gets the same receipt, even if that memory already existed or the server failed to store it. Failures go to the server's log.
- **Check trust at the last moment.** Each request looks up its credential again in the same database transaction as the read, so untrusting an assistant also covers requests already on their way.

Run the tests with `npm ci && npm test`.

## Where it came from

This is a simplified version of the shared memory in N of One, a self-hosted health journal. Some of the sign-in code is adapted from it. Written with Claude Code.

[MIT](LICENSE)
