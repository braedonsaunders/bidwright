import assert from "node:assert/strict";
import net from "node:net";
import test from "node:test";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyInstance } from "fastify";
import {
  backgroundCount, beginDrain, endDrainForTest, needsAgentTier, registerApiTier, resolveApiTier, startsNewWork, trackBackground, waitUntilIdle,
} from "./api-tier.js";
import { ensureEgressProxyForMultitenant } from "./egress-proxy-bootstrap.js";

const freePort = () => new Promise<number>((resolve) => {
  const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address() as net.AddressInfo; s.close(() => resolve(port)); });
});
async function agentsApp() {
  const app = Fastify();
  registerApiTier(app, "agents");
  await app.register(websocket);
  app.get("/api/cli/:id/status", async (req) => ({ tier: "agents", cookie: req.headers.cookie ?? null }));
  app.post("/api/cli/:id/message", async (req) => ({ got: req.body }));
  app.post("/api/cli/start", async () => ({ started: true }));
  app.get("/api/cli/:id/stream", (_req, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, { "content-type": "text/event-stream" });
    reply.raw.write("data: one\n\n");
    setTimeout(() => reply.raw.end("data: two\n\n"), 150);
  });
  app.register(async (i) => { i.get("/api/cli/login/:id/stream", { websocket: true }, (s) => { s.on("message", (m) => s.send(`echo ${m}`)); }); });
  return app;
}
async function pair(t: { after(fn: () => unknown): void }, waitMs = 5_000) {
  const port = await freePort();
  const api = Fastify();
  registerApiTier(api, "api", `http://127.0.0.1:${port}`, waitMs);
  api.get("/projects", async () => ({ tier: "api" }));
  const base = await api.listen({ port: 0, host: "127.0.0.1" });
  t.after(() => api.close());
  const start = async (): Promise<FastifyInstance> => { const a = await agentsApp(); await a.listen({ port, host: "127.0.0.1" }); t.after(() => a.close()); return a; };
  return { base, start };
}

test("only requests that need agent state go to the agents tier", () => {
  for (const url of ["/api/cli/detect", "/api/cli/p1/stream?mode=qa", "/api/review/p1/latest", "/agent/progress", "/api/models/p1/design-runs/r1",
    "/api/models/p1/assets/scan/status", "/api/models/p1/viewer", "/integrations/i1/oauth/begin", "/auth/integrations/oauth/callback?state=x"]) assert.ok(needsAgentTier(url), url);
  for (const url of ["/api/clients", "/api/reviews-export", "/projects/p1", "/api/models/p1/assets", "/api/models/p1/assets/scan1/elements",
    "/api/cost-intelligence/vendor-pdfs/agent-review-output", "/health", "/x?next=/api/cli/start"]) assert.ok(!needsAgentTier(url), url);
  assert.ok(startsNewWork("POST", "/api/cli/start") && !startsNewWork("GET", "/api/cli/start") && !startsNewWork("POST", "/api/cli/p1/answer"));
});

test("the tier setting is checked at startup", () => {
  assert.equal(resolveApiTier({}), "all");
  assert.throws(() => resolveApiTier({ BIDWRIGHT_API_TIER: "worker" }), /must be/);
  assert.throws(() => resolveApiTier({ BIDWRIGHT_API_TIER: "api" }), /BIDWRIGHT_AGENTS_URL/);
});

test("requests, bodies, cookies and live streams pass through", async (t) => {
  const { base, start } = await pair(t); await start();
  assert.deepEqual(await (await fetch(`${base}/projects`)).json(), { tier: "api" });
  assert.deepEqual(await (await fetch(`${base}/api/cli/p1/status`, { headers: { cookie: "bw_session=x" } })).json(), { tier: "agents", cookie: "bw_session=x" });
  const text = "é".repeat(300_000);
  const sent = await fetch(`${base}/api/cli/p1/message`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }) });
  assert.equal(((await sent.json()) as { got: { text: string } }).got.text, text);
  const stream = await fetch(`${base}/api/cli/p1/stream`);
  assert.equal(stream.headers.get("content-type"), "text/event-stream");
  const reader = stream.body!.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), "data: one\n\n");
  assert.equal(new TextDecoder().decode((await reader.read()).value), "data: two\n\n");
});

test("a request waits while the agents tier restarts, and its body survives", async (t) => {
  const { base, start } = await pair(t);
  const sent = fetch(`${base}/api/cli/p1/message`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"n":1}' });
  setTimeout(() => void start(), 900);
  assert.deepEqual(await (await sent).json(), { got: { n: 1 } });
});

test("a clear 503 when the agents tier stays away, and the rest keeps working", async (t) => {
  const { base } = await pair(t, 300);
  const res = await fetch(`${base}/api/cli/p1/status`);
  assert.equal(res.status, 503);
  assert.equal(((await res.json()) as { code: string }).code, "agents_unavailable");
  assert.equal((await fetch(`${base}/projects`)).status, 200);
});

test("the sign-in terminal's socket passes through", async (t) => {
  const { base, start } = await pair(t); await start();
  const ws = new WebSocket(`${base.replace("http", "ws")}/api/cli/login/s1/stream`);
  const reply = await new Promise((resolve, reject) => { ws.onopen = () => ws.send("hi"); ws.onmessage = (m) => resolve(m.data); ws.onerror = reject; });
  assert.equal(reply, "echo hi");
  ws.close();
});

test("draining refuses new runs but still serves running ones", async (t) => {
  const { base, start } = await pair(t); await start();
  beginDrain(); t.after(endDrainForTest);
  const refused = await fetch(`${base}/api/cli/start`, { method: "POST" });
  assert.equal(refused.status, 503);
  assert.match(((await refused.json()) as { error: string }).error, /being updated/);
  assert.equal((await fetch(`${base}/api/cli/p1/status`)).status, 200);
});

test("shutdown waits for background work, up to a limit", async () => {
  let finish = () => {};
  void trackBackground(new Promise<void>((r) => { finish = r; }));
  assert.equal(await waitUntilIdle(() => backgroundCount() > 0, 60, 10), false);
  finish();
  assert.equal(await waitUntilIdle(() => backgroundCount() > 0, 500, 10), true);
});

test("the agents' network filter stays up while their runs finish", async (t) => {
  const before = { ...process.env };
  t.after(() => { process.env = before; });
  Object.assign(process.env, { BIDWRIGHT_MODE: "server", BIDWRIGHT_MULTITENANT: "true" });
  const listeners = process.listenerCount("SIGTERM");
  const proxy = await ensureEgressProxyForMultitenant({ apiBaseUrl: "http://localhost:3001" });
  t.after(() => proxy?.close());
  assert.ok(proxy);
  assert.equal(process.listenerCount("SIGTERM"), listeners, "only src/index.ts decides what a stop signal does");
});
