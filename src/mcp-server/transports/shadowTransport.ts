import { AsyncLocalStorage } from "node:async_hooks";
import type { Transport } from "@modelcontextprotocol/server";
import { config } from "../../config/index.js";
import { shadowTools } from "../../services/shadowParity/contract.js";
import type { ShadowRunner } from "../../services/shadowParity/runner.js";
import { wrapResponseForCompletion } from "./httpObservability.js";

let mirror: ShadowRunner | undefined;
let activeModern: AsyncLocalStorage<{ tool: string; result?: unknown }> | undefined;

export function initializeShadow() {
  const rate = Number(process.env.MCP_SHADOW_SAMPLE_RATE);
  if (process.env.MCP_SHADOW_PARITY !== "true" || config.obsidianRuntimeMode !== "live" ||
      !config.obsidianVaultPath || !(rate > 0 && rate <= 1)) return;
  return startShadow(rate);
}

async function startShadow(rate: number) {
  try {
    const { makeShadowRunner } = await import("../../services/shadowParity/runner.js");
    mirror = await makeShadowRunner(rate);
    if (mirror) activeModern = new AsyncLocalStorage();
    else process.stderr.write("Shadow parity requires Node 24.10 or later.\n");
  } catch { process.stderr.write("Shadow parity could not start.\n"); }
}

export function closeShadow() { return mirror?.close(); }

function isShadowTool(value: unknown): value is string {
  return typeof value === "string" && shadowTools.has(value);
}

export function modernShadowCapture() {
  if (!activeModern) return;
  return (request: unknown, result: unknown) => {
    const active = activeModern?.getStore();
    const tool = (request as { params?: { name?: unknown } } | undefined)?.params?.name;
    if (active && active.tool === tool) active.result = result;
  };
}

export function modernShadowObserver() { return mirror ? observeModernShadow : undefined; }

async function observeModernShadow(body: unknown, signal: AbortSignal, dispatch: () => Promise<Response>) {
  const request = body as { method?: unknown; params?: { name?: unknown; arguments?: unknown } } | null;
  const lane = mirror;
  if (!lane || !activeModern || request?.method !== "tools/call" ||
      !isShadowTool(request.params?.name) || !lane.reserve(request.params.name)) return dispatch();
  const startedAt = Date.now();
  const tool = request.params.name;
  const args = request.params.arguments;
  const capture: { tool: string; result?: unknown } = { tool };
  let reserved = true;
  const take = () => {
    if (!reserved) return false;
    reserved = false;
    signal.removeEventListener("abort", cancel);
    return true;
  };
  const cancel = () => { if (take()) lane.cancel(tool); };
  if (signal.aborted) {
    cancel();
    return dispatch();
  }
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const response = await activeModern.run(capture, dispatch);
    if (!response.ok || capture.result === undefined || !reserved) {
      cancel();
      return response;
    }
    return wrapResponseForCompletion(response, completion => {
      if (!take()) return;
      if (completion === "response" && response.ok && capture.result !== undefined) {
        lane.delivered({
          tool,
          startedAt,
          args: args && typeof args === "object" && !Array.isArray(args)
            ? args as Record<string, unknown> : {},
          live: capture.result,
        });
      } else lane.cancel(tool);
    });
  } catch (error) {
    cancel();
    throw error;
  }
}

export function installShadowTransport(
  transport: Transport,
  lane: ShadowRunner | undefined = mirror,
) {
  if (!lane) return;
  const pending = new Map<string | number, {
    tool: string;
    startedAt: number;
    args: Record<string, unknown>;
  }>();
  const cancel = (id: string | number) => {
    const job = pending.get(id);
    if (job) {
      pending.delete(id);
      lane.cancel(job.tool);
    }
  };
  const start = transport.start.bind(transport);
  const send = transport.send.bind(transport);
  transport.start = () => {
    const onmessage = transport.onmessage;
    const onclose = transport.onclose;
    transport.onmessage = (message, extra) => {
      if ("method" in message && message.method === "notifications/cancelled") {
        const id = message.params?.requestId;
        if (typeof id === "string" || typeof id === "number") cancel(id);
      }
      if ("id" in message && "method" in message && message.method === "tools/call" &&
          !pending.has(message.id) && isShadowTool(message.params?.name) && lane.reserve(message.params.name)) {
        const input = message.params?.arguments;
        pending.set(message.id, {
          tool: message.params.name as string,
          startedAt: Date.now(),
          args: input && typeof input === "object" && !Array.isArray(input)
            ? input as Record<string, unknown> : {},
        });
      }
      onmessage?.(message, extra);
    };
    transport.onclose = () => {
      for (const job of pending.values()) lane.cancel(job.tool);
      pending.clear();
      onclose?.();
    };
    return start();
  };
  transport.send = (message, options) => {
    let sending: Promise<void>;
    try { sending = send(message, options); }
    catch (error) {
      if ("id" in message && message.id !== undefined) cancel(message.id);
      throw error;
    }
    // The response is handed over once send returns: its bytes are queued on
    // the stream even when the write waits for `drain`, and the client can
    // read them after the server closes. Count it now, not when the write
    // completes, so a close during `drain` cannot drop it from the campaign.
    if ("id" in message && message.id !== undefined && ("result" in message || "error" in message)) {
      const job = pending.get(message.id);
      if (job) {
        pending.delete(message.id);
        if ("result" in message) lane.delivered({ ...job, live: message.result });
        else lane.cancel(job.tool);
      }
    }
    return sending;
  };
}
