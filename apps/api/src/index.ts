import net from "node:net";
import { runStartupBootstrap } from "./bootstrap.js";
import { buildServer } from "./server.js";
import { ensureEgressProxyForMultitenant } from "./services/egress-proxy-bootstrap.js";
import { assertAgentRuntimeHostReady } from "./services/agent-host/index.js";
import { backgroundCount, beginDrain, resolveApiTier, waitUntilIdle } from "./services/api-tier.js";
import { hasRunningCadJobs } from "./services/build123d/jobs.js";
import { listSessions } from "./services/cli-runtime.js";

const port = Number(process.env.API_PORT ?? "4001");

async function main() {
  // Apply pending Prisma migrations and ensure the integrations encryption
  // key exists before any request can hit a route. Both are idempotent.
  await runStartupBootstrap();

  const tier = resolveApiTier();

  // Server deployments fail closed before listening if the AppKit process
  // sandbox cannot actually create its namespaces and mounts.
  if (tier !== "api") await assertAgentRuntimeHostReady();

  // In multi-tenant server mode, start the egress allowlist proxy that
  // bwrap-isolated CLI sessions route LLM API + MCP traffic through. No-op
  // in desktop / single-tenant mode.
  if (tier !== "api") {
    await ensureEgressProxyForMultitenant({
      apiBaseUrl: `http://localhost:${port}`,
    });
  }

  const server = buildServer();
  await server.listen({ host: "0.0.0.0", port });
  console.log(`Bidwright API (${tier}) listening on http://localhost:${port}`);

  // Finish what is running before leaving. The server keeps answering while it
  // drains, so people can follow, stop or answer an agent that is still at work.
  let stopping = false;
  const stop = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    beginDrain();
    const limitMs = Number(process.env.BIDWRIGHT_DRAIN_SECONDS ?? 0) * 1000;
    const running = () => listSessions().filter((session) => session.status === "running").length;
    console.log(`[shutdown] ${signal}: ${running()} agent run(s), ${backgroundCount()} background task(s)`);
    const idle = await waitUntilIdle(() => running() > 0 || hasRunningCadJobs() || backgroundCount() > 0, limitMs);
    console.log(idle ? "[shutdown] idle, closing" : "[shutdown] time is up, closing with work still running");
    // Stop accepting, but let answers that are still being sent arrive whole:
    // http.Server.close() would also drop connections with unsent bytes.
    // Event streams never end by themselves, so the wait has a limit.
    await new Promise<void>((resolve) => {
      net.Server.prototype.close.call(server.server, () => resolve());
      setTimeout(resolve, 10_000);
    });
    setTimeout(() => process.exit(0), 5_000).unref();
    await server.close().catch(() => {});
    process.exit(0);
  };
  process.on("SIGTERM", (signal) => void stop(signal));
  process.on("SIGINT", (signal) => void stop(signal));
}

main().catch((error) => {
  console.error("[startup] fatal:", error);
  process.exit(1);
});
