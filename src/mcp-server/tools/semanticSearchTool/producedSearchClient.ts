import { MessageChannel, Worker } from "node:worker_threads";
import { BaseErrorCode, McpError } from "../../../types-global/errors.js";
import { logger } from "../../../utils/internal/logger.js";
import { requestContextService } from "../../../utils/internal/requestContext.js";
import type { InType, OutType } from "./registration.js";

type Readiness = { vectorCount: number; embedderReady: boolean; queryUnverified?: boolean };
type Reply<T> = { result: T; withheld?: number } | { reasonCode: string; retryable: boolean };

let worker: Worker | undefined;
let pending = 0;

function unavailable(reasonCode: string, retryable: boolean) {
  return new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "Standalone semantic search is unavailable.", {
    reasonCode, retryable,
  });
}

async function request<T extends OutType | Readiness>(input?: InType): Promise<T> {
  if (pending >= 2) throw unavailable("semantic_generation_busy", true);
  if (!worker) {
    const next = new Worker(new URL("./producedSearchWorker.js", import.meta.url), { execArgv: [] });
    worker = next;
    const forget = () => { if (worker === next) worker = undefined; };
    next.on("error", forget);
    next.once("exit", forget);
    next.unref();
  }
  const { port1, port2 } = new MessageChannel();
  const active = worker;
  pending++;
  try {
    return await new Promise<T>((resolve, reject) => {
      port1.once("message", (reply: Reply<T>) => {
        if ("result" in reply) {
          if (reply.withheld && "results" in reply.result) {
            logger.info("Withheld semantic search candidates outside direct read policy",
              requestContextService.createRequestContext({
                operation: "smart_semantic_search", toolName: "smart_semantic_search",
                event: "semantic_results_withheld", count: reply.withheld, resultCount: reply.result.results.length,
              }));
          }
          resolve(reply.result);
        } else reject(unavailable(reply.reasonCode, reply.retryable));
      });
      port1.once("close", () => reject(unavailable("semantic_publication_unavailable", true)));
      active.postMessage({ input, port: port2 }, [port2]);
    });
  } finally {
    pending--;
    port1.close();
    port2.close();
  }
}

export const searchProducedGeneration = (input: InType) => request<OutType>(input);
export const probeProducedGeneration = () => request<Readiness>();
