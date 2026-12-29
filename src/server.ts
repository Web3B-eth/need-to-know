import { createApp } from "./app.ts";
import { databasePath, NAME, publicOrigin } from "./config.ts";
import { openDatabase } from "./db.ts";

const origin = publicOrigin();
const host = process.env.HOST?.trim() || "127.0.0.1";
const port = Number(process.env.PORT || 8787);
const db = openDatabase(databasePath());

const server = createApp(db, origin).listen(port, host, (error?: Error) => {
  if (error) throw error;
  console.log(`${NAME} is listening on http://${host}:${port}/mcp`);
  console.log(
    origin
      ? `Assistants connect to ${origin.origin}/mcp`
      : "Sign-in is off: set PUBLIC_URL to turn it on. Tokens work without it.",
  );
});

for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    server.close(() => {
      db.close();
      process.exit(0);
    });
    server.closeIdleConnections();
  });
