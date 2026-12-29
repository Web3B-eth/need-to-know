import express, { type Request, type Response } from "express";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { findByToken } from "./assistants.ts";
import type { Db } from "./db.ts";
import { setupOAuth } from "./oauth.ts";
import { buildServer } from "./tools.ts";

const rpcError = (res: Response, status: number, message: string) =>
  res
    .status(status)
    .json({ jsonrpc: "2.0", error: { code: -32000, message }, id: null });

export function createApp(db: Db, origin?: URL) {
  const app = express();
  app.disable("x-powered-by");
  // Believe a proxy's forwarded address only when it runs on this machine or
  // a private network. The sign-in endpoints are rate limited by address.
  app.set("trust proxy", ["loopback", "linklocal", "uniquelocal"]);

  app.get("/healthz", (_req, res) => {
    res.json({ ok: true });
  });

  const oauth = origin && setupOAuth(app, db, origin);

  app.post(
    "/mcp",
    (req, res, next) => {
      const token = /^Bearer (\S+)$/i.exec(req.get("authorization") ?? "")?.[1];
      const whoIsAsking = () =>
        token
          ? (findByToken(db, token) ?? oauth?.assistantFor(token))
          : undefined;
      const assistant = whoIsAsking();
      if (!assistant) {
        if (oauth) res.set("WWW-Authenticate", oauth.challenge);
        return void rpcError(res, 401, "Unauthorized");
      }
      res.locals.buildServer = () => buildServer(db, assistant, whoIsAsking);
      next();
    },
    express.json({ limit: "64kb" }),
    // Stateless: who is asking comes from this request's own credential.
    async (req: Request, res: Response) => {
      const server: McpServer = res.locals.buildServer();
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    },
  );
  app.all("/mcp", (_req, res) => {
    res.set("Allow", "POST");
    rpcError(res, 405, "Method not allowed");
  });

  app.use(
    (error: unknown, _req: Request, res: Response, next: express.NextFunction) => {
      if (res.headersSent) return next(error);
      const status = (error as { status?: number } | null)?.status;
      if (status && status >= 400 && status < 500)
        return void rpcError(res, status, "Bad request");
      // The stack only: an error's fields could hold a memory's words.
      console.error(error instanceof Error ? error.stack : "Unknown error");
      rpcError(res, 500, "Something went wrong");
    },
  );
  return app;
}
