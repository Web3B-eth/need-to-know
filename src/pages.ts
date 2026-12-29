import { NAME } from "./config.ts";

const escape = (value: string) =>
  value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const STYLE = `
:root { color-scheme: light dark; --bg: #f4f4f1; --card: #fff; --text: #1d1d1f; --muted: #66666b; --accent: #1f5f8b; --on-accent: #fff; --danger: #b3261e; --border: #d8d8d3; }
@media (prefers-color-scheme: dark) { :root { --bg: #111113; --card: #1c1c1f; --text: #f2f2f3; --muted: #a5a5ac; --accent: #8cc4ea; --on-accent: #10202b; --danger: #f2a49c; --border: #38383e; } }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 16px; background: var(--bg); color: var(--text); font: 16px/1.5 system-ui, sans-serif; }
main { width: 100%; max-width: 420px; background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 24px; overflow-wrap: anywhere; }
h1 { font-size: 1.3rem; line-height: 1.3; margin: 0 0 12px; }
p { margin: 0 0 12px; color: var(--muted); }
strong, code { color: var(--text); }
label { display: block; font-weight: 600; margin: 20px 0 6px; }
input { width: 100%; font: 600 1.4rem/1.2 ui-monospace, monospace; letter-spacing: 0.1em; text-transform: uppercase; padding: 12px; border-radius: 8px; border: 1px solid var(--border); background: transparent; color: inherit; }
.error { color: var(--danger); font-weight: 600; margin-top: 8px; }
.actions { display: flex; gap: 12px; margin-top: 20px; }
button { flex: 1; font: 600 1rem/1 system-ui, sans-serif; padding: 14px; border-radius: 8px; border: 1px solid var(--border); background: transparent; color: inherit; cursor: pointer; }
button.primary { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
`;

const page = (title: string, body: string) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)}</title>
<style>${STYLE}</style>
</head>
<body><main>${body}</main></body>
</html>`;

export function signInPage(input: {
  client: string;
  returnsTo: string;
  requestId: string;
  error?: string;
}) {
  const client = escape(input.client);
  return page(
    `Connect to ${NAME}`,
    `<h1>Connect ${client} to ${NAME}?</h1>
<p>It will be able to read the memories you allow, and save new ones. You'll go back to <strong>${escape(input.returnsTo)}</strong>. If that isn't the assistant you're connecting, cancel.</p>
<p>Get a code by running <code>code</code> with the assistant's name on your server.</p>
<form method="post" action="/oauth/approve">
<input type="hidden" name="request" value="${escape(input.requestId)}">
<label for="code">Sign-in code</label>
<input id="code" name="code" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" maxlength="16" placeholder="XXXX-XXXX" autofocus${input.error ? ' aria-describedby="error" aria-invalid="true"' : ""}>
${input.error ? `<p class="error" id="error" role="alert">${escape(input.error)}</p>` : ""}
<div class="actions">
<button name="action" value="approve" class="primary">Connect</button>
<button name="action" value="deny">Cancel</button>
</div>
</form>`,
  );
}

export const messagePage = (title: string, message: string) =>
  page(title, `<h1>${escape(title)}</h1><p>${escape(message)}</p>`);
