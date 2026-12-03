import type { Client } from "@modelcontextprotocol/client";
import { shadowTools } from "./contract.js";
import { listedTools, toolsFingerprint, type ReadIdentity } from "./qualification.js";
import type { ServingIdentity } from "./servingIdentity.js";

// The only calls that may leave the instrument for the target: the sampled
// read tools and the read-only status used to verify the target's identity.
const identityTool = "obsidian_runtime_status";
export const targetReadTools: ReadonlySet<string> = new Set([...shadowTools, identityTool]);

export class ShadowTargetRefusal extends Error {
  constructor(tool: string) { super("Shadow target refused a non-read tool before sending: " + tool); }
}

export type ObservedTarget = { read: ReadIdentity; serving: ServingIdentity; tools: Set<string> };

export function targetEndpoint(url: string) {
  const endpoint = new URL(url);
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
      !(endpoint.protocol === "https:" || (endpoint.protocol === "http:" &&
        ["127.0.0.1", "[::1]", "localhost"].includes(endpoint.hostname)))) {
    throw new Error("Use an HTTPS target or a loopback MCP endpoint.");
  }
  return endpoint;
}

// A long-lived MCP client for the serving target. The bearer token lives only
// in the request headers of this object; no error, log or record carries it.
export class ShadowTargetClient {
  private client?: Promise<Client>;
  private readonly endpoint: URL;
  requests = 0;

  constructor(url: string, private readonly token?: string) {
    this.endpoint = targetEndpoint(url);
  }

  private async connect() {
    const { Client, StreamableHTTPClientTransport } = await import("@modelcontextprotocol/client");
    const client = new Client({ name: "shadow-target", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(this.endpoint, { requestInit: {
      redirect: "error",
      ...(this.token && { headers: { Authorization: "Bearer " + this.token } }),
    } }));
    return client;
  }

  private async session() {
    const pending = this.client ??= this.connect();
    try { return await pending; }
    catch (error) {
      if (this.client === pending) this.client = undefined;
      throw new Error("Shadow target unavailable.", { cause: scrub(error) });
    }
  }

  private drop() {
    const dropped = this.client;
    this.client = undefined;
    void dropped?.then(c => c.close()).catch(() => undefined);
  }

  // Sessions expire on the target (idle timeout, maximum lifetime). Reads are
  // idempotent, so a failed request reconnects and is retried once; a target
  // restart is still caught by the identity check that follows every call.
  private async withSession<T>(operation: (client: Client) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      const client = await this.session();
      try { return await operation(client); }
      catch (error) {
        this.drop();
        if (isTimeout(error) || attempt === 2) {
          throw new Error(isTimeout(error) ? "Shadow target timed out." : "Shadow target request failed.", { cause: { timeout: isTimeout(error) } });
        }
      }
    }
  }

  // The single gate in front of the network.
  private async request(tool: string, args: Record<string, unknown>, timeoutMs: number) {
    if (!targetReadTools.has(tool)) throw new ShadowTargetRefusal(tool);
    return this.withSession(client => {
      this.requests++;
      return client.callTool({ name: tool, arguments: args }, { timeout: timeoutMs, signal: AbortSignal.timeout(timeoutMs) });
    });
  }

  async call(tool: string, args: Record<string, unknown>, timeoutMs: number) {
    if (!shadowTools.has(tool)) throw new ShadowTargetRefusal(tool);
    return this.request(tool, args, timeoutMs);
  }

  async identity(timeoutMs = 30_000): Promise<ObservedTarget> {
    const catalog = await this.withSession(client => listedTools(client));
    const status = await this.request(identityTool, {}, timeoutMs);
    const first = status.content[0];
    if (status.isError || first?.type !== "text") throw new Error("Cannot verify target configuration.");
    const data = JSON.parse(first.text);
    return {
      read: { configurationFingerprint: data.readConfigurationFingerprint, catalogFingerprint: toolsFingerprint(catalog) },
      serving: data.shadowIdentity,
      tools: new Set(catalog.map(tool => tool.name)),
    };
  }

  async close() {
    const client = this.client;
    this.client = undefined;
    await client?.then(c => c.close()).catch(() => undefined);
  }
}

export function isTimeout(error: unknown): boolean {
  const value = error as { name?: string; code?: unknown; cause?: { timeout?: boolean } } | undefined;
  return value?.cause?.timeout === true || value?.name === "TimeoutError" || value?.name === "AbortError" ||
    value?.code === -32001 || /timed? ?out/iu.test(String((error as Error)?.message ?? ""));
}

function scrub(error: unknown) {
  return { name: (error as Error)?.name ?? "Error" };
}
