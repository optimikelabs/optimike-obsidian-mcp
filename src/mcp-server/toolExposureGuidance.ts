import { TOOL_SURFACE_REGISTRY } from "./toolSurfaceRegistry.js";

const knownTools = new Set(TOOL_SURFACE_REGISTRY.map(({ name }) => name));

export function mentionsHiddenTool(text: string, exposed: ReadonlySet<string>): boolean {
  for (const match of text.matchAll(/[A-Za-z0-9_]+/gu)) {
    if (match[0].split("__").some((name) => knownTools.has(name) && !exposed.has(name))) return true;
  }
  return false;
}

export function visibleToolGuidance(text: string, exposed: ReadonlySet<string>): string {
  if (!mentionsHiddenTool(text, exposed)) return text;
  return text.split(/(?<=[.!?])\s+/u)
    .filter((sentence) => !mentionsHiddenTool(sentence, exposed))
    .join(" ");
}

export function projectToolDescriptions<T extends { description?: string }>(
  tool: T, exposed: ReadonlySet<string>,
): T {
  // Descriptions can occur on the tool and on nested input/output schemas.
  // Leave schema keys, literals, defaults and validation untouched.
  function project(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(project);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [
      key,
      key === "description" && typeof child === "string"
        ? visibleToolGuidance(child, exposed)
        : project(child),
    ]));
  }
  return project(tool) as T;
}
