// Keep the entire device experiment bounded, including zero-byte notes.
const FILE_LIMIT = 1024 * 1024;
const BYTE_LIMIT = 8 * FILE_LIMIT;
const ROW_LIMIT = 2048;

function openJournal(key) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("save-journal-mobile-probe:" + key, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("versions", { keyPath: "id", autoIncrement: true });
      request.result.createObjectStore("usage");
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

async function hash(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, n => n.toString(16).padStart(2, "0")).join("");
}

function append(db, row) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(["versions", "usage"], "readwrite", { durability: "strict" });
    const usage = tx.objectStore("usage");
    const previous = usage.get("totals");
    let full = false;
    previous.onsuccess = () => {
      const { count, size } = previous.result ?? { count: 0, size: 0 };
      if (count >= ROW_LIMIT || size + row.size > BYTE_LIMIT) {
        full = true;
        tx.abort();
        return;
      }
      tx.objectStore("versions").add(row);
      usage.put({ count: count + 1, size: size + row.size }, "totals");
    };
    tx.oncomplete = () => resolve(tx.durability ?? null);
    tx.onabort = () => reject(full ? new Error("LimiteSonde") : tx.error ?? new Error("TransactionAbandonnee"));
  });
}

async function verifiedRows(db) {
  const versions = await new Promise((resolve, reject) => {
    const tx = db.transaction("versions");
    const request = tx.objectStore("versions").getAll();
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error ?? new Error("LectureAbandonnee"));
  });
  const result = [];
  for (const { bytes, ...row } of versions) {
    const valid = row.size === bytes.byteLength && row.sha256 === await hash(bytes);
    result.push({ ...row, valid });
  }
  return result;
}

module.exports = { openJournal, hash, append, verifiedRows, FILE_LIMIT, BYTE_LIMIT, ROW_LIMIT };
