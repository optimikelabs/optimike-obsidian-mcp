import { parentPort, isMainThread } from "node:worker_threads";
import { createOnnxEncoder, readProcMem } from "./onnx-encoder.mjs";

const encoder = await createOnnxEncoder({
  modelId: "Xenova/multilingual-e5-small",
  cacheDir: process.env.HF_HOME,
  offline: true,
});
for (let i = 0; i < 5; i++) {
  await encoder.encodeQuery("recherche sémantique architecture mémoire Linux ARM64 " + i);
}
const info = { isMainThread, pid: process.pid, mem: readProcMem() };
if (!isMainThread) {
  parentPort.postMessage(info);
} else {
  await encoder.dispose();
  console.log(JSON.stringify(info));
}
