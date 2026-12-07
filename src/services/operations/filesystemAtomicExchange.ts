import { constants } from "node:os";
import { createRequire } from "node:module";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";

// Taken from the closed #311 prototype (filesystemAtomicExchange.ts, nativeFilesystemExchange and
// its refusal), reduced to Linux: the replacement keeps the file it displaces under the staging name,
// so the worker can compare it with the version it checked. macOS and Windows are refused before any
// effect (renamex_np was never qualified here; ReplaceFileW does not keep the displaced file named).

type Exchange = (target: string, stage: string) => void;
type NativeFfi = {
  load(file: string | null): { func(signature: string): (...args: unknown[]) => number };
  errno(): number;
};

export const ATOMIC_EXCHANGE_UNAVAILABLE = "headless_atomic_exchange_unavailable";

export function atomicExchangeUnavailable() {
  return new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "This server cannot atomically exchange an existing note (Linux renameat2 is required), so the note was not changed.",
    { reasonCode: ATOMIC_EXCHANGE_UNAVAILABLE, mutationMayHaveApplied: false, retryable: false });
}

let exchange: Exchange | null | undefined;

/** Linux `renameat2(RENAME_EXCHANGE)` through the optional FFI runtime already in package.json. */
export function nativeFilesystemExchange(): Exchange | undefined {
  // Test seam, inert unless NODE_ENV=test: a platform without the exchange.
  if (process.env.NODE_ENV === "test" && process.env.OPTIMIKE_TEST_HEADLESS_NO_EXCHANGE === "1") return undefined;
  if (exchange !== undefined) return exchange ?? undefined;
  exchange = null;
  if (process.platform !== "linux") return undefined;
  try {
    const koffi: NativeFfi = createRequire(import.meta.url)("koffi");
    const call = koffi.load(null).func("int renameat2(int olddirfd, str oldpath, int newdirfd, str newpath, unsigned int flags)");
    exchange = (target, stage) => {
      const errno = constants.errno;
      // Test seam, inert unless NODE_ENV=test: a filesystem that refuses the exchange at the call (errno name).
      const refused = process.env.NODE_ENV === "test" ? process.env.OPTIMIKE_TEST_HEADLESS_EXCHANGE_ERRNO : undefined;
      // AT_FDCWD = -100, RENAME_EXCHANGE = 2.
      if (!refused && call(-100, target, -100, stage, 2) === 0) return;
      const error = refused ? errno[refused as keyof typeof errno] : koffi.errno();
      if (error === errno.ENOENT) throw new McpError(BaseErrorCode.CONFLICT, "The exchange target no longer exists.",
        { reasonCode: "headless_operation_file_changed", retryable: false });
      if ([errno.ENOSYS, errno.ENOTSUP, errno.EOPNOTSUPP, errno.EINVAL, errno.EXDEV].includes(error)) throw atomicExchangeUnavailable();
      throw new Error(`Native filesystem exchange failed (errno ${error}).`);
    };
  } catch {
    // Missing addon or libc symbol: admission fails closed.
  }
  return exchange ?? undefined;
}
