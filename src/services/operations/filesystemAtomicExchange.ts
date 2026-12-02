import { constants } from "node:os";
import { createRequire } from "node:module";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";

type Exchange = (target: string, stage: string) => void;
type NativeFfi = {
  load(file: string | null): { func(signature: string): (...args: (string | number)[]) => number };
  errno(): number;
};
type RenameNoReplace = (from: string, to: string) => void;

export const ATOMIC_EXCHANGE_UNAVAILABLE = "headless_atomic_exchange_unavailable";

export function atomicExchangeUnavailable() {
  return new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "This filesystem cannot atomically exchange an existing note.",
    { reasonCode: ATOMIC_EXCHANGE_UNAVAILABLE, mutationMayHaveApplied: false });
}

let exchange: Exchange | null | undefined;

/** Reuse the optional FFI runtime already shipped for native asset ingestion.
 * Only true name exchanges qualify. ReplaceFileW with backup was observable
 * as missing by a concurrent reader on NTFS, even when the call succeeded. */
export function nativeFilesystemExchange(): Exchange | undefined {
  if (exchange !== undefined) return exchange ?? undefined;
  exchange = null;
  if (process.platform !== "linux" && process.platform !== "darwin") return undefined;
  try {
    const koffi: NativeFfi = createRequire(import.meta.url)("koffi");
    const libc = koffi.load(null);
    const linux = process.platform === "linux";
    const call = linux
      ? libc.func("int renameat2(int olddirfd, str oldpath, int newdirfd, str newpath, unsigned int flags)")
      : libc.func("int renamex_np(str from, str to, unsigned int flags)");
    exchange = (target, stage) => {
      // AT_FDCWD = -100 (Linux). RENAME_EXCHANGE and RENAME_SWAP are both bit 1.
      const result = linux ? call(-100, target, -100, stage, 2) : call(target, stage, 2);
      if (result === 0) return;
      const error = koffi.errno();
      const errno = constants.errno;
      if (error === errno.ENOENT) throw new McpError(BaseErrorCode.CONFLICT, "The exchange target no longer exists.");
      if ([errno.ENOSYS, errno.ENOTSUP, errno.EOPNOTSUPP, errno.EINVAL, errno.EXDEV].includes(error)) {
        throw atomicExchangeUnavailable();
      }
      throw new Error(`Native filesystem exchange failed (errno ${error}).`);
    };
  } catch {
    // Missing addon or missing libc symbol. Admission fails closed by default.
  }
  return exchange ?? undefined;
}

let noReplace: RenameNoReplace | null | undefined;

function codedError(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}

/**
 * A single native rename that never replaces an existing name: Linux
 * `renameat2(RENAME_NOREPLACE)`, macOS `renamex_np(RENAME_EXCL)`, Windows
 * `MoveFileExW` without `MOVEFILE_REPLACE_EXISTING`. A failure throws an error
 * whose code is `EEXIST` (the target exists), `ENOENT` (the source is gone),
 * `ENOTSUP` (the filesystem lacks the call) or another errno name.
 */
export function nativeRenameNoReplace(): RenameNoReplace | undefined {
  if (noReplace !== undefined) return noReplace ?? undefined;
  noReplace = null;
  try {
    const koffi: NativeFfi = createRequire(import.meta.url)("koffi");
    if (process.platform === "win32") {
      const move = koffi.load("kernel32.dll").func("int __stdcall MoveFileExW(str16 from, str16 to, uint32_t flags)");
      // The call reports failure only; the caller classifies it by observing both names.
      noReplace = (from, to) => { if (move(from, to, 0) === 0) throw codedError("EMOVEFAILED", "The rename was refused."); };
    } else if (process.platform === "linux" || process.platform === "darwin") {
      const linux = process.platform === "linux";
      const libc = koffi.load(null);
      const call = linux
        ? libc.func("int renameat2(int olddirfd, str oldpath, int newdirfd, str newpath, unsigned int flags)")
        : libc.func("int renamex_np(str from, str to, unsigned int flags)");
      const errno = constants.errno;
      noReplace = (from, to) => {
        // RENAME_NOREPLACE = 1 (Linux); RENAME_EXCL = 4 (macOS).
        const result = linux ? call(-100, from, -100, to, 1) : call(from, to, 4);
        if (result === 0) return;
        const error = koffi.errno();
        if (error === errno.EEXIST) throw codedError("EEXIST", "The target name exists.");
        if (error === errno.ENOENT) throw codedError("ENOENT", "The source name no longer exists.");
        if ([errno.ENOSYS, errno.ENOTSUP, errno.EOPNOTSUPP, errno.EINVAL].includes(error)) {
          throw codedError("ENOTSUP", "This filesystem cannot rename without replacing.");
        }
        throw codedError("ERENAME", `Native rename failed (errno ${error}).`);
      };
    }
  } catch {
    // Missing addon or symbol: the caller uses its checked fallback.
  }
  return noReplace ?? undefined;
}
