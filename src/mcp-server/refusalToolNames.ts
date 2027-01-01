import { isTextPatchRefusalCode, TEXT_PATCH_REFUSAL_MESSAGES, textPatchRefusalWithoutTools } from "../services/textPatchRefusals.js";

/**
 * A refusal names only tools this client can call; otherwise it says who can act.
 * Runs where the listed tools are known: in the server a client reaches directly,
 * and in the stdio proxy, whose backend serves the full profile to every client.
 */
export function refusalForListedTools<T>(result: T, isListed: (tool: string) => boolean): T {
  const { isError, content } = result as { isError?: boolean; content?: { type: string; text?: string }[] };
  if (isError !== true || !Array.isArray(content)) return result;
  return {
    ...result,
    content: content.map((block) => {
      if (block.type !== "text" || !block.text) return block;
      let payload: any;
      try {
        payload = JSON.parse(block.text);
      } catch {
        return block;
      }
      const code = payload?.error?.details?.reasonCode;
      if (!isTextPatchRefusalCode(code) || payload.error.message !== TEXT_PATCH_REFUSAL_MESSAGES[code]) return block;
      const other = textPatchRefusalWithoutTools(code, isListed);
      if (!other) return block;
      const details = { ...payload.error.details, ...(other.askPerson && { nextAction: "ask_person", retryable: false }) };
      return { ...block, text: JSON.stringify({ ...payload, error: { ...payload.error, message: other.message, details } }, null, 2) };
    }),
  };
}
