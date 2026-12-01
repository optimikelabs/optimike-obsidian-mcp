import { readFileSync } from "node:fs";
import path from "node:path";

const fault = process.env.SHADOW_TEST_FAULT;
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
