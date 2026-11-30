import type { CapabilityId } from "./capabilityManifest.js";

const SUCCESS_TTL_MS = 60_000;
let sequence = 0;
const observations = new Map<CapabilityId, { sequence: number; successAt?: number }>();

export function beginCapabilityObservation(): number {
  return ++sequence;
}

export function recordCapabilityObservation(
  id: CapabilityId,
  started: number,
  usable: boolean,
): void {
  if ((observations.get(id)?.sequence ?? 0) > started) return;
  observations.set(id, { sequence: started, successAt: usable ? Date.now() : undefined });
}

export function lastCapabilitySuccess(id: CapabilityId): number | undefined {
  return observations.get(id)?.successAt;
}

export function isRecentCapabilitySuccess(at: number | undefined, now = Date.now()): boolean {
  return at !== undefined && at <= now && now - at <= SUCCESS_TTL_MS;
}
