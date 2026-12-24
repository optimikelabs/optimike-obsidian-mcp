#!/usr/bin/env node
import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

process.env.OBSIDIAN_API_KEY ||= "test-api-key";
process.env.MCP_LOG_LEVEL ||= "error";

const {
  currentVaultInstructionsCall,
  installVaultInstructionsGate,
} = await import("../dist/mcp-server/vaultInstructionsGate.js");
const {
  filesystemInstructionsSource,
  VaultInstructionsReadLedger,
} = await import("../dist/services/vaultInstructions.js");
const { VaultInstructionsSealJournal } = await import(
  "../dist/services/vaultInstructionsSeal.js"
);
const {
  getHttpRequestState,
  READER_CONTEXT_HEADER,
  withActiveHttpRequestState,
} = await import("../dist/mcp-server/transports/httpRequestState.js");

function makeHttpRequest({ identityKey, readerContext } = {}) {
  const headers = new Headers();
  if (readerContext) headers.set(READER_CONTEXT_HEADER, readerContext);
  const req = new Request("http://127.0.0.1/mcp/operational", {
    method: "POST",
    headers,
  });
  const state = getHttpRequestState(req);
  if (identityKey) {
    state.identity = {
      key: identityKey,
      pseudonym: "pseudo-" + identityKey,
      clientId: "client-" + identityKey,
      issuer: "https://issuer.example.test/",
      source: "claims",
    };
  }
  return req;
}

// 1. Unit assertions on currentVaultInstructionsCall reader selection
{
  const sessionSettings = {
    defaultMode: "enforce",
    minimumMode: "enforce",
    names: ["AGENTS.md"],
    vaultId: "test-vault",
    httpReaderScope: "session",
  };
  const identitySettings = {
    ...sessionSettings,
    httpReaderScope: "identity",
  };

  // Default "session" ignores identityKey when sessionId is present
  const reqAuth = makeHttpRequest({ identityKey: "oauth-user-1" });
  const rDefault = withActiveHttpRequestState(reqAuth, () =>
    currentVaultInstructionsCall(sessionSettings, { sessionId: "sess-a" }),
  );
  assert.deepEqual(rDefault.reader, { key: "session:sess-a", scope: "session" });

  // "identity" uses verified identityKey across different HTTP sessions
  const rIdA = withActiveHttpRequestState(reqAuth, () =>
    currentVaultInstructionsCall(identitySettings, { sessionId: "sess-a" }),
  );
  const rIdB = withActiveHttpRequestState(reqAuth, () =>
    currentVaultInstructionsCall(identitySettings, { sessionId: "sess-b" }),
  );
  assert.deepEqual(rIdA.reader, { key: "identity:oauth-user-1", scope: "identity" });
  assert.deepEqual(rIdB.reader, { key: "identity:oauth-user-1", scope: "identity" });

  // "identity" preserves explicit readerContext isolation (e.g. stdio-proxy)
  const reqReader1 = makeHttpRequest({
    identityKey: "oauth-user-1",
    readerContext: "reader_context_111111111111",
  });
  const rCtx = withActiveHttpRequestState(reqReader1, () =>
    currentVaultInstructionsCall(identitySettings, { sessionId: "sess-a" }),
  );
  assert.deepEqual(rCtx.reader, {
    key: "identity:oauth-user-1:reader:reader_context_111111111111",
    scope: "reader-context",
  });

  // "identity" NEVER merges unauthenticated HTTP sessions (no identityKey)
  const reqUnauth = makeHttpRequest({});
  const rUnauth = withActiveHttpRequestState(reqUnauth, () =>
    currentVaultInstructionsCall(identitySettings, { sessionId: "sess-unauth-1" }),
  );
  assert.deepEqual(rUnauth.reader, { key: "session:sess-unauth-1", scope: "session" });
}

// 2. End-to-end gate behavior across recreated Streamable HTTP sessions
const tmp = await mkdtemp(path.join(os.tmpdir(), "optimike-vi-http-id-"));
let seals;
try {
  const agentsPath = path.join(tmp, "AGENTS.md");
  await writeFile(agentsPath, "# Rules v1\nAlways follow vault rules.\n", "utf8");
  const sealPath = path.join(tmp, "seals.sqlite");
  seals = new VaultInstructionsSealJournal(sealPath);

  function buildGatedHandlers(httpReaderScope) {
    const handlers = new Map();
    const server = new McpServer({ name: "vi-http-id-test", version: "1" });
    const runtime = {
      settings: {
        defaultMode: "enforce",
        minimumMode: "enforce",
        names: ["AGENTS.md"],
        vaultId: "vault-http-id-test",
        httpReaderScope,
      },
      source: filesystemInstructionsSource(tmp),
      ledger: new VaultInstructionsReadLedger(),
      seals: () => seals,
    };
    const origRegister = server.registerTool.bind(server);
    server.registerTool = (name, def, cb) => {
      handlers.set(name, cb);
      return origRegister(name, def, cb);
    };
    installVaultInstructionsGate(server, runtime);

    // Register a minimal read tool and a minimal governed create plan tool
    server.registerTool(
      "obsidian_read_note",
      { inputSchema: { filePath: z.string() } },
      async (args) => {
        const fs = await import("node:fs/promises");
        const content = await fs.readFile(path.join(tmp, args.filePath), "utf8");
        return {
          content: [{ type: "text", text: JSON.stringify({ path: args.filePath, content }) }],
        };
      },
    );
    server.registerTool(
      "obsidian_note_create_plan",
      { inputSchema: { path: z.string(), content: z.string() } },
      async (args) => ({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              ok: true,
              planRef: "obsidian-note-create:v1:test",
              path: args.path,
            }),
          },
        ],
      }),
    );
    return handlers;
  }

  async function invoke(handlers, name, args, req, sessionId) {
    const cb = handlers.get(name);
    assert.ok(cb, `handler ${name} registered`);
    return await withActiveHttpRequestState(req, () => cb(args, { sessionId }));
  }

  // Case A: default "session" refuses write in Session B after read in Session A
  {
    const handlers = buildGatedHandlers("session");
    const reqUser1 = makeHttpRequest({ identityKey: "oauth-client-alpha" });
    const readRes = await invoke(handlers, "obsidian_read_note", { filePath: "AGENTS.md" }, reqUser1, "sess-1");
    assert.notEqual(readRes.isError, true);
    const planRes = await invoke(
      handlers,
      "obsidian_note_create_plan",
      { path: "Note.md", content: "hello" },
      reqUser1,
      "sess-2",
    );
    assert.equal(planRes.isError, true, "default session scope must refuse across sessions");
    assert.match(planRes.content[0].text, /vault_instructions_unread/u);
  }

  // Case B: "identity" allows write in Session B for the SAME verified identity,
  // refuses a DIFFERENT identity, refuses unauthenticated sessions, and refuses
  // when AGENTS.md changes on disk.
  {
    const handlers = buildGatedHandlers("identity");
    const reqUser1 = makeHttpRequest({ identityKey: "oauth-client-alpha" });
    const reqUser2 = makeHttpRequest({ identityKey: "oauth-other-client" });
    const reqUnauth = makeHttpRequest({});

    // Read in Session A as User 1
    const readRes = await invoke(handlers, "obsidian_read_note", { filePath: "AGENTS.md" }, reqUser1, "sess-a");
    assert.notEqual(readRes.isError, true);

    // Write in Session B as SAME User 1 -> ALLOWED
    const planSame = await invoke(
      handlers,
      "obsidian_note_create_plan",
      { path: "Note.md", content: "hello" },
      reqUser1,
      "sess-b",
    );
    assert.notEqual(planSame.isError, true, "same verified identity must succeed across sessions");
    const parsedSame = JSON.parse(planSame.content[0].text);
    assert.equal(parsedSame.ok, true);

    // Write in Session C as DIFFERENT User 2 -> REFUSED
    const planOther = await invoke(
      handlers,
      "obsidian_note_create_plan",
      { path: "Note.md", content: "hello" },
      reqUser2,
      "sess-c",
    );
    assert.equal(planOther.isError, true, "different verified identity must still be refused");
    assert.match(planOther.content[0].text, /vault_instructions_unread/u);

    // Unauthenticated read in sess-u1 must NOT satisfy sess-u2
    await invoke(handlers, "obsidian_read_note", { filePath: "AGENTS.md" }, reqUnauth, "sess-u1");
    const planUnauth = await invoke(
      handlers,
      "obsidian_note_create_plan",
      { path: "Note.md", content: "hello" },
      reqUnauth,
      "sess-u2",
    );
    assert.equal(planUnauth.isError, true, "unauthenticated requests must stay session-scoped");
    assert.match(planUnauth.content[0].text, /vault_instructions_unread/u);

    // Modify AGENTS.md on disk -> SAME User 1 in Session D must be REFUSED
    await writeFile(agentsPath, "# Rules v2\nUpdated rule.\n", "utf8");
    const planChanged = await invoke(
      handlers,
      "obsidian_note_create_plan",
      { path: "Note.md", content: "hello" },
      reqUser1,
      "sess-d",
    );
    assert.equal(planChanged.isError, true, "changed AGENTS.md must invalidate identity read proof");
    assert.match(planChanged.content[0].text, /vault_instructions_unread/u);
  }

  console.log("PASS vault instructions HTTP identity reader scope");
} finally {
  try { seals?.close(); } catch {}
  await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
}
