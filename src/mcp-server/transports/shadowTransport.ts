import { AsyncLocalStorage } from "node:async_hooks";
import type { Transport } from "@modelcontextprotocol/server";
import { configuredShadowRunner, isShadowTool, type ShadowRunner } from "../../services/shadowParity/runner.js";
import { wrapResponseForCompletion } from "./httpObservability.js";

const activeModern = new AsyncLocalStorage<{ tool: string; result?: unknown }>();

export function captureModernShadowResult(tool: string, result: unknown) {
  const active = activeModern.getStore();
  if (active?.tool === tool) active.result = result;
}

export async function observeModernShadow(body: unknown, signal: AbortSignal, dispatch: () => Promise<Response>) {
  const request = body as { method?: unknown; params?: { name?: unknown; arguments?: unknown } } | null;
  const mirror = configuredShadowRunner();
  if (!mirror || request?.method !== "tools/call" ||
      !isShadowTool(request.params?.name) || !mirror.reserve()) return dispatch();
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
  const cancel = () => { if (take()) mirror.release(); };
  if (signal.aborted) {
    cancel();
    return dispatch();
  }
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const response = await activeModern.run(capture, dispatch);
    return wrapResponseForCompletion(response, completion => {
      if (!take()) return;
      if (completion === "response" && response.ok && capture.result !== undefined) {
        mirror.delivered({
          tool,
          args: args && typeof args === "object" && !Array.isArray(args)
            ? args as Record<string, unknown> : {},
          live: capture.result,
        });
      } else mirror.release();
    });
  } catch (error) {
    cancel();
    throw error;
  }
}

export function installShadowTransport(
  transport: Transport,
  mirror: ShadowRunner | undefined = configuredShadowRunner(),
) {
  if (!mirror) return;
  const pending = new Map<string | number, {
    tool: string;
    args: Record<string, unknown>;
  }>();
  const start = transport.start.bind(transport);
  const send = transport.send.bind(transport);
  transport.start = () => {
    const onmessage = transport.onmessage;
    const onclose = transport.onclose;
    transport.onmessage = (message, extra) => {
      if ("method" in message && message.method === "notifications/cancelled") {
        const id = message.params?.requestId;
        if ((typeof id === "string" || typeof id === "number") && pending.delete(id)) mirror.release();
      }
      if ("id" in message && "method" in message && message.method === "tools/call" &&
          !pending.has(message.id) && isShadowTool(message.params?.name) && mirror.reserve()) {
        const input = message.params?.arguments;
        pending.set(message.id, {
          tool: message.params.name as string,
          args: input && typeof input === "object" && !Array.isArray(input)
            ? input as Record<string, unknown> : {},
        });
      }
      onmessage?.(message, extra);
    };
    transport.onclose = () => {
      for (const _request of pending) mirror.release();
      pending.clear();
      onclose?.();
    };
    return start();
  };
  transport.send = (message, options) => {
    const sending = send(message, options);
    if ("id" in message && message.id !== undefined && ("result" in message || "error" in message)) {
      const job = pending.get(message.id);
      if (job) {
        pending.delete(message.id);
        void sending.then(
          () => "result" in message
            ? mirror.delivered({ ...job, live: message.result })
            : mirror.release(),
          () => mirror.release(),
        );
      }
    }
    return sending;
  };
}
