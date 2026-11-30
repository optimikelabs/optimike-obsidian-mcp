// The Desktop renderer cannot create Node worker threads on every Electron build.
let journal;
try {
  const { openJournal } = require("./store.cjs");
  journal = openJournal(JSON.parse(process.argv[2]));
} catch (error) {
  process.send({ type: "error", message: error.message }, () => process.disconnect());
}
let closed = false;
if (journal) {
  process.send({ type: "ready", directory: journal.directory });
  process.once("disconnect", close);
  process.on("message", receive);
}

function close() {
  if (closed) return;
  closed = true;
  journal.close();
  if (process.connected) process.disconnect();
}

function receive(request) {
  try {
    if (request.type === "close") {
      close();
      return;
    }
    if (request.type === "prune") {
      journal.prune();
      return;
    }
    const input = request.input;
    if (typeof input.bytes === "string") input.bytes = Buffer.from(input.bytes, input.isBase64 ? "base64" : "utf8");
    const entry = journal.append(input);
    process.send({ type: "receipt", id: request.id, entry, durableAt: Date.now() });
  } catch (error) {
    if (process.connected) process.send({ type: "error", id: request.id, message: error.message });
  }
}
