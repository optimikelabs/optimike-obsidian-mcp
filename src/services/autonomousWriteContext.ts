import { AsyncLocalStorage } from "node:async_hooks";
import { BaseErrorCode, McpError } from "../types-global/errors.js";

export const autonomousWriteContext = new AsyncLocalStorage<{
  check(operation: string, target: string | undefined): void;
}>();

export function autonomyDenied(reasonCode: string): never {
  throw new McpError(BaseErrorCode.FORBIDDEN, "Autonomous HTTP policy refused this operation.", { reasonCode });
}
