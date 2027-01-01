/**
 * @fileoverview A stdio process stops with the application that started it.
 * The SDK closes the connection as soon as stdin ends: the answers still due
 * are lost, and the process stays. Here it reads from a stream that never
 * ends; the owner of the process waits for the answers, then shuts down.
 * @module src/mcp-server/transports/stdioStop
 */
import { PassThrough } from "node:stream";
import { isJSONRPCNotification, isJSONRPCRequest, type Transport } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

const input = new PassThrough();
const unanswered = new Set<unknown>();
let leave!: () => void;

/** Settles when stdin has ended or stdout is broken: nobody will send another request. */
export const applicationGone = new Promise<void>((resolve) => { leave = resolve; });

export function createStdioTransport(): StdioServerTransport {
  for (const event of ["end", "close", "error"]) process.stdin.on(event, leave);
  // The application also held the other end of stderr: a lost log line is not a failure.
  process.stderr.on("error", () => undefined);
  return new StdioServerTransport(process.stdin.pipe(input, { end: false }));
}

/** Call once the handlers of the transport are set, before it receives anything. */
export function followAnswers(transport: Transport): void {
  const { onmessage, onclose } = transport, send = transport.send.bind(transport);
  transport.onmessage = (message, extra) => {
    // A subscription is only answered when the connection closes.
    if (isJSONRPCRequest(message) && message.method !== "subscriptions/listen") unanswered.add(message.id);
    if (isJSONRPCNotification(message) && message.method === "notifications/cancelled") unanswered.delete(message.params?.requestId);
    onmessage?.(message, extra);
  };
  transport.send = (message, options) => send(message, options).finally(() => "method" in message || unanswered.delete(message.id));
  // Once closed, by a broken output for example, it will send no answer.
  transport.onclose = () => { onclose?.(); unanswered.clear(); leave(); };
}

/** Waits for the calls already received, `graceMs` at most. */
export async function answersSent(graceMs: number, runningCalls: () => number = () => 0): Promise<void> {
  const deadline = Date.now() + graceMs;
  do await new Promise((resolve) => setTimeout(resolve, 25));
  while (Date.now() < deadline && (input.readableLength > 0 || unanswered.size > 0 || runningCalls() > 0 ||
    (process.stdout.writableLength > 0 && !process.stdout.errored)));
}
