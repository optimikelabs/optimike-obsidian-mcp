// Qualification-only response faults. The installed worker has no fault switch.
await import("../../dist/services/shadowParity/workerBootstrap.js");
const { Client } = await import("@modelcontextprotocol/client");
const call = Client.prototype.callTool;
Client.prototype.callTool = async function (request, ...rest) {
  const result = await call.call(this, request, ...rest);
  const { filePath, query } = request.arguments;
  if (result.isError) return result;
  const data = JSON.parse(result.content[0].text);
  if (filePath === "altered.md") data.content += " [altered]";
  else if (filePath === "stable-not-found.md") {
    return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: { code: "NOT_FOUND" } }) }] };
  } else if (query === "missingneedle") {
    if (data.results.length !== 1) throw new Error("Missing-result seed requires one real match.");
    data.results = [];
    data.totalFilesFound = data.totalMatchesFound = 0;
  } else if (query === "inventedneedle") {
    if (data.results.length !== 1) throw new Error("Invented-path seed requires one real match.");
    data.results.push({ ...data.results[0], path: "invented.md" });
    data.totalFilesFound++;
    data.totalMatchesFound++;
  } else return result;
  return { ...result, content: [{ type: "text", text: JSON.stringify(data) }] };
};
