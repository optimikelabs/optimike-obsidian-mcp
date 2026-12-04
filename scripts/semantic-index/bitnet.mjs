import { readBitNetHealthProfile } from "../../dist/services/semanticEncoderProfile.js";
import { sha256 } from "./vault.mjs";

export const isSha256 = value => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);

export function validateVector(vector, dimensions) {
  if (!Array.isArray(vector) || vector.length !== dimensions || !vector.every(Number.isFinite) ||
      Math.abs(Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0)) - 1) > 1e-5) {
    throw Error("Invalid BitNet vector dimensions, values or L2 norm");
  }
}

export function bitnetClient(endpoint, modelId, revision, modelSha256, signal, allowInsecureHttp = false) {
  const base = new URL(endpoint);
  if (!["http:", "https:"].includes(base.protocol) || base.username || base.password ||
      base.pathname !== "/" || base.search || base.hash) {
    throw Error("Endpoint must be an HTTP(S) origin without credentials");
  }
  const loopback = base.hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/u.test(base.hostname);
  if (base.protocol === "http:" && !loopback && !allowInsecureHttp)
    throw Error("A remote BitNet endpoint requires HTTPS or explicit --allow-insecure-http");
  async function request(route, payload) {
    const timeout = AbortSignal.timeout(125_000);
    const response = await fetch(new URL(route, base), {
      ...(payload && {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      redirect: "error",
    }).catch(error => {
      signal?.throwIfAborted();
      const failure = error.name === "TimeoutError" ? "timed out" : "request failed";
      throw Object.assign(Error(`BitNet ${route} ${failure}`), { code: "EMBEDDING_FAILED" });
    });
    if (!response.ok) {
      // The bridge rejects an oversized JSON body or a worker context refusal
      // with HTTP 400. Keep other HTTP errors fatal, even for a single row.
      if (response.status === 400 && route.startsWith("/bitnet/embed")) {
        const { error } = await response.json().catch(() => ({})) ?? {};
        if (typeof error === "string" && /^(input too large|context limit(?:: \d+ tokens)?)$/u.test(error)) {
          return null;
        }
        throw Error(`BitNet ${route} returned HTTP 400`);
      }
      await response.body?.cancel();
      throw Object.assign(Error(`BitNet ${route} returned HTTP ${response.status}`), {
        code: [429, 503].includes(response.status) ? "EMBEDDING_BUSY" : "EMBEDDING_FAILED",
      });
    }
    return response.json().catch(() => { throw Error(`Invalid BitNet ${route} response`); });
  }
  return {
    async profile() {
      const profile = readBitNetHealthProfile(await request("/health"), modelId, revision);
      if (!profile || profile.identity.modelSha256 !== modelSha256) {
        throw Error("BitNet health does not match the expected model or encoding identity");
      }
      return profile;
    },
    async encode(parts, profile, { fresh = false } = {}) {
      const items = parts.map(part => ({
        purpose: "document",
        input: part.input,
        // The bridge logs provenance. The relative file name also occurs in the input.
        source_path: part.relative + (part.key ?? ""),
        entity_kind: part.key ? "block" : "source",
      }));
      const batch = profile.identity.documentDevice === "cuda";
      const payload = await request(batch ? "/bitnet/embed-batch" : "/bitnet/embed",
        batch ? { model: modelId, items } : { model: modelId, ...items[0] });
      if (payload === null) {
        if (parts.length === 1) return [null];
        const middle = Math.floor(parts.length / 2);
        return [...await this.encode(parts.slice(0, middle), profile, { fresh }),
          ...await this.encode(parts.slice(middle), profile, { fresh })];
      }
      if (payload?.model !== modelId || !Array.isArray(payload.results) ||
          payload.results.length !== parts.length) throw Error("BitNet returned unexpected document results");
      return payload.results.map((row, index) => {
        if (fresh && row?.cache_hit === true) {
          throw Error("Bootstrap verification requires uncached document encodings");
        }
        // The single-document CPU route returns the native worker row. Its
        // device label is added only to the bridge's audit record.
        const device = !batch && row?.device === undefined ? "cpu" : row?.device;
        if (!row || device !== profile.identity.documentDevice || typeof row.truncated !== "boolean" ||
            !Number.isSafeInteger(row.tokens) || row.tokens < 1 || row.tokens > profile.model.max_tokens ||
            row.prefix_applied === true ||
            (row.input_sha256 !== undefined && row.input_sha256 !== sha256(items[index].input))) {
          throw Error("BitNet returned a truncated or incompatible document encoding");
        }
        validateVector(row.vector, profile.model.dimensions);
        if (row.truncated) return null;
        const bytes = Buffer.allocUnsafe(row.vector.length * 4);
        row.vector.forEach((value, i) => bytes.writeFloatLE(value, i * 4));
        return bytes;
      });
    },
  };
}
