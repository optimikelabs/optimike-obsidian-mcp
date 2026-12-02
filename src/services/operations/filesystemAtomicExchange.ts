import { constants } from "node:os";
import { createRequire } from "node:module";
import path from "node:path";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";

type Exchange = (target: string, stage: string) => void;
type NativeFfi = {
  load(file: string | null): { func(signature: string): (...args: unknown[]) => number };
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
      // Namespaced (`\?\`) paths: without them the call fails past 259 characters,
      // even with long paths enabled.
      noReplace = (from, to) => {
        if (move(path.toNamespacedPath(from), path.toNamespacedPath(to), 0) === 0) {
          throw codedError("EMOVEFAILED", "The rename was refused.");
        }
      };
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

/** A file held for removal: it is deleted through the hold, never by name. */
export type RemovalPin = { remove(): void; close(): void };
let removalPin: ((file: string) => RemovalPin) | null | undefined;

// CreateFileW and SetFileInformationByHandle constants.
const DELETE = 0x10000, FILE_READ_ATTRIBUTES = 0x80, FILE_SHARE_READ = 1, OPEN_EXISTING = 3;
const FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000, FILE_DISPOSITION_INFO = 4, FILE_DISPOSITION_INFO_EX = 21;
const FILE_DISPOSITION_DELETE_POSIX = 0x1 | 0x2, ERROR_FILE_NOT_FOUND = 2, ERROR_PATH_NOT_FOUND = 3, ERROR_SHARING_VIOLATION = 32;

/**
 * Windows only. Open a file for deletion with a share mode that admits readers
 * only. While the hold lasts, no other process can replace, rename or delete
 * the name, nor open the file for writing; a process that already holds it
 * open for writing makes the hold fail with `EBUSY`. `remove` deletes the held
 * file through the hold, so the file removed is the one checked.
 */
export function nativeRemovalPin(): ((file: string) => RemovalPin) | undefined {
  if (removalPin !== undefined) return removalPin ?? undefined;
  removalPin = null;
  if (process.platform !== "win32") return undefined;
  try {
    const koffi: NativeFfi = createRequire(import.meta.url)("koffi");
    const kernel = koffi.load("kernel32.dll");
    const create = kernel.func("intptr_t __stdcall CreateFileW(str16 name, uint32_t access, uint32_t share, void *security, uint32_t disposition, uint32_t flags, void *template)");
    const setInformation = kernel.func("int __stdcall SetFileInformationByHandle(intptr_t file, int kind, void *information, uint32_t size)");
    const closeHandle = kernel.func("int __stdcall CloseHandle(intptr_t file)");
    const lastError = kernel.func("uint32_t __stdcall GetLastError()");
    removalPin = file => {
      const handle = create(path.toNamespacedPath(file), DELETE | FILE_READ_ATTRIBUTES, FILE_SHARE_READ, null,
        OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, null) as number | bigint;
      if (handle === -1 || handle === -1n) {
        const error = lastError();
        if (error === ERROR_SHARING_VIOLATION) throw codedError("EBUSY", "Another process holds the file open for writing.");
        if (error === ERROR_FILE_NOT_FOUND || error === ERROR_PATH_NOT_FOUND) throw codedError("ENOENT", "The file no longer exists.");
        throw codedError("EPIN", `The file cannot be held for removal (error ${error}).`);
      }
      let open = true;
      return {
        remove() {
          // POSIX semantics first: the name goes at once, even if a reader still holds the file.
          const extended = Buffer.alloc(4);
          extended.writeUInt32LE(FILE_DISPOSITION_DELETE_POSIX);
          if (setInformation(handle, FILE_DISPOSITION_INFO_EX, extended, 4) !== 0) return;
          if (setInformation(handle, FILE_DISPOSITION_INFO, Buffer.from([1]), 1) !== 0) return;
          throw codedError("EREMOVE", `The held file cannot be deleted (error ${lastError()}).`);
        },
        close() { if (open) { open = false; closeHandle(handle); } },
      };
    };
  } catch {
    // Missing addon or symbol: the caller removes by name after a last check.
  }
  return removalPin ?? undefined;
}

/** A read lease on an open file, released after the removal. */
export type WriterLease = { release(): void };
let writerLease: ((fd: number) => WriterLease | undefined) | null | undefined;

// fcntl constants (Linux): F_SETSIG, F_SETLEASE, F_RDLCK, F_UNLCK; SIGURG is ignored by default.
const F_SETSIG = 10, F_SETLEASE = 1024, F_RDLCK = 0, F_UNLCK = 2, SIGURG = 23;

/**
 * Linux only. Take a read lease on a file opened read-only. The kernel refuses
 * it (`EBUSY` here) while any process holds the file open for writing, and a
 * process that opens it for writing afterwards waits until the lease is
 * released. Returns `undefined` when the filesystem or the owner does not
 * allow leases: the caller then has no writer detection.
 */
export function nativeWriterLease(): ((fd: number) => WriterLease | undefined) | undefined {
  if (writerLease !== undefined) return writerLease ?? undefined;
  writerLease = null;
  if (process.platform !== "linux") return undefined;
  try {
    const koffi: NativeFfi = createRequire(import.meta.url)("koffi");
    const fcntl = koffi.load(null).func("int fcntl(int fd, int command, ...)");
    const errno = constants.errno;
    writerLease = fd => {
      // A lease break signals its holder; SIGURG instead of the default SIGIO, which would end the process.
      if (fcntl(fd, F_SETSIG, "int", SIGURG) !== 0) return undefined;
      if (fcntl(fd, F_SETLEASE, "int", F_RDLCK) !== 0) {
        const error = koffi.errno();
        if (error === errno.EAGAIN) throw codedError("EBUSY", "Another process holds the file open for writing.");
        return undefined;
      }
      return { release() { fcntl(fd, F_SETLEASE, "int", F_UNLCK); } };
    };
  } catch {
    // Missing addon or symbol: no writer detection.
  }
  return writerLease ?? undefined;
}
