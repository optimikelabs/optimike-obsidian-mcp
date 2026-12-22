import type { Transport } from "@modelcontextprotocol/server";
import { parseTree } from "jsonc-parser";

export type HttpChatgptResultCompatMode = "off" | "auto" | "always";

const MAX_CLIENT_MARKER_LENGTH = 1024;
const CHATGPT_CLIENT_NAME_RE = /chatgpt|openai/iu;
const CHATGPT_USER_AGENT_RE = /openai-mcp|chatgpt/iu;
const EXCLUDED_CLIENT_NAME_RE = /claude|anthropic|codex|antigravity/iu;

function boundedHeader(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, MAX_CLIENT_MARKER_LENGTH);
}

export function isChatgptClientName(name: unknown): boolean {
  const value = boundedHeader(name);
  if (!value || EXCLUDED_CLIENT_NAME_RE.test(value)) return false;
  return CHATGPT_CLIENT_NAME_RE.test(value);
}

export function isChatgptUserAgent(userAgent: unknown): boolean {
  const value = boundedHeader(userAgent);
  if (!value || EXCLUDED_CLIENT_NAME_RE.test(value)) return false;
  return CHATGPT_USER_AGENT_RE.test(value);
}

export function shouldApplyHttpChatgptResultCompat(
  mode: HttpChatgptResultCompatMode,
  client: { clientName?: string; userAgent?: string },
): boolean {
  if (mode === "off") return false;
  if (mode === "always") return true;
  const clientName = boundedHeader(client.clientName);
  if (clientName && EXCLUDED_CLIENT_NAME_RE.test(clientName)) return false;
  if (isChatgptClientName(clientName)) return true;
  return isChatgptUserAgent(client.userAgent);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function renameRootContentKey(value: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!Object.hasOwn(value, "content") || Object.hasOwn(value, "note_content")) {
    return undefined;
  }
  const renamed: Record<string, unknown> = Object.getPrototypeOf(value) === null
    ? Object.create(null)
    : {};
  for (const key of Object.keys(value)) {
    renamed[key === "content" ? "note_content" : key] = value[key];
  }
  return renamed;
}

// Keep the backend and all other clients unchanged unless opted in. Replace
// only the root key token so formatting, key order, values and nested keys survive.
export function chatgptCompatibleResult<
  T extends { content?: unknown; structuredContent?: unknown; isError?: unknown },
>(result: T): T {
  if (result.isError === true) return result;

  let contentChanged = false;
  let content = result.content;
  if (Array.isArray(result.content)) {
    content = result.content.map((block: unknown) => {
      if (
        !block ||
        typeof block !== "object" ||
        !("type" in block) ||
        block.type !== "text" ||
        !("text" in block) ||
        typeof block.text !== "string"
      )
        return block;
      try {
        const value: unknown = JSON.parse(block.text);
        if (
          !value ||
          typeof value !== "object" ||
          Array.isArray(value) ||
          !Object.hasOwn(value, "content") ||
          Object.hasOwn(value, "note_content")
        )
          return block;
        const root = parseTree(block.text);
        const properties =
          root?.children?.filter(
            (node) => node.children?.[0]?.value === "content",
          ) ?? [];
        if (properties.length !== 1) return block;
        const key = properties[0]?.children?.[0];
        if (!key) return block;
        contentChanged = true;
        return {
          ...block,
          text:
            block.text.slice(0, key.offset) +
            '"note_content"' +
            block.text.slice(key.offset + key.length),
        };
      } catch {
        return block;
      }
    });
  }

  let structuredChanged = false;
  let structuredContent = result.structuredContent;
  if (isPlainObject(result.structuredContent)) {
    const renamed = renameRootContentKey(result.structuredContent);
    if (renamed) {
      structuredContent = renamed;
      structuredChanged = true;
    }
  }

  if (!contentChanged && !structuredChanged) return result;
  return {
    ...result,
    ...(contentChanged ? { content } : {}),
    ...(structuredChanged ? { structuredContent } : {}),
  };
}

/**
 * Wraps a per-session HTTP transport to rename root `"content"` keys to
 * `"note_content"` on successful `tools/call` responses when enabled.
 * Install before `installShadowTransport` so shadow parity always observes
 * the unmodified backend result.
 */
export function installChatgptResultCompatTransport(
  transport: Transport,
  options: {
    mode: HttpChatgptResultCompatMode;
    initialClientName?: string;
    initialUserAgent?: string;
    getRequestUserAgent?: () => string | undefined;
  },
): void {
  if (options.mode === "off") return;
  const pendingToolCalls = new Map<string | number, boolean>();
  const sessionMatchedChatgpt = shouldApplyHttpChatgptResultCompat(options.mode, {
    clientName: options.initialClientName,
    userAgent: options.initialUserAgent,
  });
  const start = transport.start.bind(transport);
  const send = transport.send.bind(transport);
  transport.start = () => {
    const onmessage = transport.onmessage;
    const onclose = transport.onclose;
    transport.onmessage = (message, extra) => {
      if ("method" in message && message.method === "notifications/cancelled") {
        const id = message.params?.requestId;
        if (typeof id === "string" || typeof id === "number") {
          pendingToolCalls.delete(id);
        }
      }
      if (
        "id" in message &&
        "method" in message &&
        message.method === "tools/call" &&
        (typeof message.id === "string" || typeof message.id === "number")
      ) {
        const shouldTransform =
          options.mode === "always" ||
          sessionMatchedChatgpt ||
          shouldApplyHttpChatgptResultCompat(options.mode, {
            clientName: options.initialClientName,
            userAgent: options.getRequestUserAgent?.(),
          });
        pendingToolCalls.set(message.id, shouldTransform);
      }
      onmessage?.(message, extra);
    };
    transport.onclose = () => {
      pendingToolCalls.clear();
      onclose?.();
    };
    return start();
  };
  transport.send = (message, sendOptions) => {
    if (
      "id" in message &&
      message.id !== undefined &&
      ("result" in message || "error" in message)
    ) {
      const shouldTransform = pendingToolCalls.get(message.id);
      if (shouldTransform !== undefined) {
        pendingToolCalls.delete(message.id);
        if (
          shouldTransform &&
          "result" in message &&
          message.result &&
          typeof message.result === "object"
        ) {
          const transformed = chatgptCompatibleResult(
            message.result as {
              content?: unknown;
              structuredContent?: unknown;
              isError?: unknown;
            },
          );
          if (transformed !== message.result) {
            return send({ ...message, result: transformed }, sendOptions);
          }
        }
      }
    }
    return send(message, sendOptions);
  };
}
