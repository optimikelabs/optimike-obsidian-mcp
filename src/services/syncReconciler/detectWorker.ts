// Worker thread that runs detection and repair preparation away from the MCP event loop.
import { parentPort } from "node:worker_threads";
import { detectOverwrites, prepareRepair, type DetectionInput } from "./detect.js";
import type { SerializedInput, WorkerReply } from "./detectRunner.js";

parentPort?.on("message", (message: { id: number; input: SerializedInput }) => {
  try {
    const input: DetectionInput = { ...message.input, serverDevices: new Set(message.input.serverDevices) };
    const detection = detectOverwrites(input);
    const repair = prepareRepair(input, detection);
    const reply: WorkerReply = {
      id: message.id, ok: true,
      result: {
        findings: detection.findings,
        head: detection.head ? { uid: detection.head.uid, sha256: detection.head.sha256 } : null,
        publishedOperations: [...detection.publishedOperations],
        repair: repair ?? null,
      },
    };
    parentPort!.postMessage(reply);
  } catch (error) {
    parentPort!.postMessage({ id: message.id, ok: false, error: String((error as Error)?.message ?? error).slice(0, 300) } satisfies WorkerReply);
  }
});
