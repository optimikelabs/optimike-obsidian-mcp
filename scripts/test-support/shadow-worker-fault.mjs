import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const fault = process.env.SHADOW_TEST_FAULT;
if (fault === "capture") {
  // Run the real worker and send each replayed tool result to the live process.
  await import(pathToFileURL(process.env.SHADOW_TEST_BOOTSTRAP).href);
  const { Client } = await import(process.env.SHADOW_TEST_CLIENT);
  const callTool = Client.prototype.callTool;
  Client.prototype.callTool = async function (request, ...rest) {
    const result = await callTool.call(this, request, ...rest);
    process.send?.({ shadowTestCapture: { name: request.name, result } });
    return result;
  };
}
process.on("message", ({ id }) => {
  if (fault === "crash") process.exit(70);
  if (fault === "block") process.send("blocked");
  if (fault !== "permissions") return;
  const project = process.cwd();
  const denied = file => {
    try { readFileSync(path.join(project, file)); }
    catch (error) { return error.code === "ERR_ACCESS_DENIED"; }
    return false;
  };
  const safe = !Object.hasOwn(process.env, "OBSIDIAN_API_KEY") &&
    !Object.hasOwn(process.env, "OBSIDIAN_BASE_URL") &&
    !Object.hasOwn(process.env, "OBSIDIAN_SYNC_HEARTBEAT_FILE") &&
    denied(".env") && denied("logs/shadow-fixture.log") &&
    !process.permission.has("fs.write");
  const replica = { lastRefreshAt: null, upstreamSync: "unknown", lagMsUpperBound: null };
  process.send({ id, measurement: {
    categories: [safe ? "agreement" : "error"], paths: [], replica,
  }, resources: { cpuMs: 0, maxRssKiB: 0 } });
});
process.on("disconnect", () => process.exit());
