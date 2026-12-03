import { requireSameIdentity } from "./qualification.js";
import { createReplayTarget } from "./replayTarget.js";
import { fingerprint, shadowTarget } from "./target.js";
import { config } from "../../config/index.js";
import { attributeDifference, attributeEngineError, compareShadow, isExplicitRefusal, object, parseToolResult, responseShape, shadowArgumentPaths } from "./compare.js";
import { shadowStartupOrderExitCode, shadowTools, unknownReplica, type ShadowJob, type ShadowRecord } from "./contract.js";

if (!Reflect.get(globalThis, Symbol.for("optimike.shadow.sqlite-guard")) || !process.send ||
    !process.permission || process.permission.has("fs.write") ||
    config.obsidianSharedCacheDbPath !== ":memory:" || !config.obsidianVaultPath) {
  process.exit(shadowStartupOrderExitCode);
}

type Measurement = Omit<ShadowRecord, "argumentsHash" | "at" | "tool">;
const target = shadowTarget(process.env, process.env);
const targetFingerprint = fingerprint(target);
let replay: ReturnType<typeof createReplayTarget> | undefined;

async function measure(job: ShadowJob): Promise<Measurement> {
  let replica = unknownReplica;
  let catalogFingerprint: string | undefined;
  const paths = shadowArgumentPaths(job.args);
  const inconclusive = (reason: ShadowRecord["reason"], category: "error" | "refusal" | "missing" = "refusal"): Measurement =>
    ({ categories: [category], comparable: false, reason, paths, replica, catalogFingerprint });
  if (job.targetFingerprint !== targetFingerprint) return inconclusive("target-mismatch");
  const live = parseToolResult(job.live);
  try {
    const targetRuntime = await (replay ??= createReplayTarget());
    if (job.qualifiedIdentity) {
      try { requireSameIdentity(job.qualifiedIdentity, targetRuntime); }
      catch { return inconclusive("target-mismatch"); }
    }
    const { client, catalog, cache } = targetRuntime;
    catalogFingerprint = targetRuntime.catalogFingerprint;
    if (!catalog.some(tool => tool.name === job.tool)) return inconclusive("absentOnTarget");
    if (live.error) return inconclusive("live-error", "error");
    const route = target.routes[job.tool as keyof typeof target.routes];
    if (route === "snapshot" && target.initialState.snapshot !== "empty") return inconclusive("snapshot-unverified");
    if (["cache", "local-bases"].includes(route) && (target.initialState.cache !== "empty" || job.cacheHistoryLost)) {
      return inconclusive("cache-unverified");
    }
    const disk = parseToolResult(await client.callTool({ name: job.tool, arguments: job.args }));
    replica = { ...unknownReplica, lastRefreshAt: cache?.getRefreshEvidence().lastRefreshAt ?? null };
    if (disk.error) {
      if (isExplicitRefusal(disk.data)) return inconclusive("headless-refusal");
      return { ...await attributeEngineError(job, live.data, disk.data, config.obsidianVaultPath!), paths, replica, catalogFingerprint };
    }
    if (job.tool === "obsidian_list_notes") return inconclusive("scope");
    const liveShape = responseShape(job.tool, live.data);
    const diskShape = responseShape(job.tool, disk.data);
    if (!liveShape || !diskShape) return inconclusive("incomplete");
    if (job.tool === "obsidian_global_search" && Object.hasOwn(disk.data, "hybridSearch") &&
        object(disk.data.hybridSearch).semanticStatus !== "ready") return inconclusive("hybrid");
    const result = compareShadow(job.tool, live.data, disk.data, job.args);
    const revision = result.categories.includes("agreement") ? {} : await attributeDifference(job, live.data, disk.data, config.obsidianVaultPath!);
    return { ...result, ...revision, shapes: [liveShape, diskShape], replica, catalogFingerprint };
  } catch { return inconclusive("headless-error", "error"); }
}

let active = false;
process.on("message", async (message: { id: string; job: ShadowJob }) => {
  if (process.argv[2] === "identity") {
    try {
      const { configurationFingerprint, catalogFingerprint } = await (replay ??= createReplayTarget());
      process.send?.({ id: message.id, configurationFingerprint, catalogFingerprint });
    } catch { process.exit(1); }
    return;
  }
  if (active || !message?.job || !shadowTools.has(message.job.tool)) return;
  active = true;
  try {
    const measurement = await measure(message.job);
    const usage = process.resourceUsage();
    process.send?.({ id: message.id, measurement, resources: {
      cpuMs: (usage.userCPUTime + usage.systemCPUTime) / 1000, maxRssKiB: usage.maxRSS,
    } });
  } catch { process.exit(1); }
  finally { active = false; }
});
process.on("disconnect", () => process.exit());
