import http from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

/**
 * Splits one API image into two tiers so the stateless part can run as several
 * copies.
 *
 * - "all" (default): one process does everything. Desktop, compose, dev.
 * - "agents": exactly one copy. It owns everything that lives in process
 *   memory or in child processes: agent runs, reviews, CLI sign-ins, model
 *   design jobs and scans, and half-finished OAuth sign-ins.
 * - "api": any number of copies. They serve every other request, and pass the
 *   requests that need that state to the agents tier.
 *
 * The routing lives here, not in the ingress, so callers see a single API.
 */
export type ApiTier = "all" | "agents" | "api";

export function resolveApiTier(env: NodeJS.ProcessEnv = process.env): ApiTier {
  const tier = env.BIDWRIGHT_API_TIER?.trim() || "all";
  if (tier !== "all" && tier !== "agents" && tier !== "api") {
    throw new Error(`BIDWRIGHT_API_TIER must be all, agents or api, got "${tier}"`);
  }
  if (tier === "api" && !env.BIDWRIGHT_AGENTS_URL) {
    throw new Error("BIDWRIGHT_AGENTS_URL is required when BIDWRIGHT_API_TIER is api");
  }
  return tier;
}

const AGENT_TIER_PATHS = [
  /^\/api\/(cli|review)(\/|$)/,
  /^\/agent\/progress$/,
  /^\/api\/cost-intelligence\/vendor-pdfs\/agent-review$/,
  /^\/api\/models\/[^/]+\/(design-runs(\/[^/]+)?|cad-capabilities|assets\/scan(\/status)?|viewer)$/,
  /^\/integrations\/[^/]+\/oauth\/begin$/,
  /^\/auth\/integrations\/oauth\/callback$/,
];

const NEW_WORK_PATHS = [
  /^\/api\/cli\/(start|extract-datasets)$/,
  /^\/api\/review\/[^/]+\/start$/,
  /^\/api\/cost-intelligence\/vendor-pdfs\/agent-review$/,
  /^\/api\/models\/[^/]+\/(design-runs|assets\/scan|viewer)$/,
];

const pathOf = (url: string) => {
  const path = url.split("?", 1)[0]!;
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
};

export const needsAgentTier = (url: string) => AGENT_TIER_PATHS.some((p) => p.test(pathOf(url)));
export const startsNewWork = (method: string, url: string) =>
  method === "POST" && NEW_WORK_PATHS.some((p) => p.test(pathOf(url)));

// ── Forwarding ───────────────────────────────────────────────────

/** Errors that mean the request never reached the other side, so sending it again is safe. */
const NOT_CONNECTED = new Set(["ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT"]);
/** Long enough to cover the agents tier being replaced. */
const CONNECT_WAIT_MS = 60_000;

async function connect(target: URL, giveUpAt: number, isGone: () => boolean): Promise<net.Socket> {
  for (;;) {
    try {
      return await new Promise<net.Socket>((resolve, reject) => {
        const socket = net.connect({ host: target.hostname, port: Number(target.port || 80) });
        socket.setTimeout(5_000, () => socket.destroy(Object.assign(new Error("connect timeout"), { code: "ETIMEDOUT" })));
        socket.once("error", reject);
        socket.once("connect", () => {
          socket.setTimeout(0);
          socket.setNoDelay(true);
          socket.off("error", reject);
          resolve(socket);
        });
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (isGone() || Date.now() >= giveUpAt || !NOT_CONNECTED.has(code)) throw error;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}

const UNAVAILABLE = JSON.stringify({ error: "The AI service is restarting. Try again in a minute.", code: "agents_unavailable" });

async function forward(request: FastifyRequest, reply: FastifyReply, target: URL, waitMs: number): Promise<void> {
  reply.hijack();
  const { raw } = request;
  const out = reply.raw;
  const fail = () => {
    if (out.headersSent) return void out.destroy();
    out.writeHead(503, { "content-type": "application/json", "retry-after": "15" });
    out.end(UNAVAILABLE);
  };
  let socket: net.Socket;
  try {
    // Connect before touching the body: until then the request can be retried.
    socket = await connect(target, Date.now() + waitMs, () => out.destroyed);
  } catch (error) {
    request.log.warn({ err: error }, "agents tier unreachable");
    return fail();
  }
  if (out.destroyed) return void socket.destroy();
  const upstream = http.request(
    { method: raw.method, path: raw.url, headers: { ...raw.headers, connection: "close" }, createConnection: () => socket },
    (response) => {
      const headers = { ...response.headers };
      delete headers.connection;
      delete headers["keep-alive"];
      delete headers["transfer-encoding"];
      out.writeHead(response.statusCode ?? 502, headers);
      out.flushHeaders();
      response.on("error", () => out.destroy());
      response.pipe(out);
    },
  );
  upstream.on("error", (error) => {
    request.log.warn({ err: error }, "agents tier request failed");
    fail();
  });
  out.on("close", () => upstream.destroy());
  raw.pipe(upstream);
}

/** Pass a WebSocket through as raw bytes. Only the CLI sign-in terminal uses one. */
async function forwardUpgrade(request: http.IncomingMessage, client: Duplex, head: Buffer, target: URL): Promise<void> {
  client.on("error", () => client.destroy());
  if (!needsAgentTier(request.url ?? "")) return void client.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
  try {
    const socket = await connect(target, Date.now() + 10_000, () => client.destroyed);
    const lines = [`${request.method} ${request.url} HTTP/1.1`];
    for (let i = 0; i < request.rawHeaders.length; i += 2) lines.push(`${request.rawHeaders[i]}: ${request.rawHeaders[i + 1]}`);
    socket.write(`${lines.join("\r\n")}\r\n\r\n`);
    if (head.length) socket.write(head);
    socket.on("error", () => client.destroy());
    socket.on("close", () => client.destroy());
    client.on("close", () => socket.destroy());
    socket.pipe(client).pipe(socket);
  } catch {
    client.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
  }
}

/** Register before authentication: the agents tier checks the caller itself. */
export function registerApiTier(app: FastifyInstance, tier: ApiTier, agentsUrl = process.env.BIDWRIGHT_AGENTS_URL, waitMs = CONNECT_WAIT_MS): void {
  // While leaving, have callers open their next connection to another copy.
  app.addHook("onSend", async (_request, reply) => { if (draining) reply.header("connection", "close"); });
  if (tier === "api") {
    const target = new URL(agentsUrl!);
    app.addHook("onRequest", async (request, reply) => {
      if (needsAgentTier(request.raw.url ?? "")) await forward(request, reply, target, waitMs);
    });
    app.server.on("upgrade", (request, socket, head) => void forwardUpgrade(request, socket, head, target));
    return;
  }
  app.addHook("onRequest", async (request, reply) => {
    if (draining && startsNewWork(request.method, request.raw.url ?? "")) {
      return reply.code(503).header("retry-after", "60").send({
        error: "Bidwright is being updated and is finishing the AI work already running. Try again in a few minutes.",
        code: "draining",
      });
    }
  });
}

// ── Shutdown ─────────────────────────────────────────────────────

let draining = false;
export const beginDrain = () => { draining = true; };
export const endDrainForTest = () => { draining = false; };

const background = new Set<Promise<unknown>>();
/** Work that outlives its request. Shutdown waits for it. */
export function trackBackground<T>(work: Promise<T>): Promise<T> {
  background.add(work);
  const done = () => { background.delete(work); };
  work.then(done, done);
  return work;
}
export const backgroundCount = () => background.size;

/** Resolves true when nothing is left running, false when time ran out. */
export async function waitUntilIdle(busy: () => boolean, limitMs: number, stepMs = 1_000): Promise<boolean> {
  const giveUpAt = Date.now() + limitMs;
  while (busy()) {
    if (Date.now() >= giveUpAt) return false;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return true;
}
