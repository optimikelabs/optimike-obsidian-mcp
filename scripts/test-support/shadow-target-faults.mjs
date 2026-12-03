// Test-only preload for a serving target started by the shadow parity tests.
// It changes what an otherwise ordinary target answers, without touching the
// built code, so the target keeps the live build's code digest.
//   SHADOW_TEST_WRONG_TOOL  appends text to that tool's note content
//   SHADOW_TEST_SLOW_PATH   delays reads of that note path by 3 seconds
//   SHADOW_TEST_LOCALE      default ICU locale reported and used by the process
const { McpServer } = await import("@modelcontextprotocol/server");

const locale = process.env.SHADOW_TEST_LOCALE;
if (locale) {
  const { DateTimeFormat, Collator } = Intl;
  const pick = value => value === undefined ? locale : value;
  Intl.DateTimeFormat = function (locales, options) { return new DateTimeFormat(pick(locales), options); };
  Object.setPrototypeOf(Intl.DateTimeFormat, DateTimeFormat);
  Intl.DateTimeFormat.supportedLocalesOf = DateTimeFormat.supportedLocalesOf;
  Intl.Collator = function (locales, options) { return new Collator(pick(locales), options); };
  Object.setPrototypeOf(Intl.Collator, Collator);
  Intl.Collator.supportedLocalesOf = Collator.supportedLocalesOf;
  const compare = String.prototype.localeCompare;
  String.prototype.localeCompare = function (other, locales, options) { return compare.call(this, other, pick(locales), options); };
}

const wrong = process.env.SHADOW_TEST_WRONG_TOOL;
const slow = process.env.SHADOW_TEST_SLOW_PATH;
const register = McpServer.prototype.registerTool;
McpServer.prototype.registerTool = function (name, definition, handler) {
  if (name !== wrong && !(slow && name === "obsidian_read_note")) return register.call(this, name, definition, handler);
  return register.call(this, name, definition, async (args, ...rest) => {
    if (slow && args?.filePath === slow) await new Promise(resolve => setTimeout(resolve, 3000));
    const result = await handler(args, ...rest);
    if (name !== wrong || result?.isError) return result;
    const data = JSON.parse(result.content[0].text);
    if (typeof data.content === "string") data.content += " [target defect]";
    else if (data.content && typeof data.content.content === "string") data.content.content += " [target defect]";
    return { ...result, content: [{ type: "text", text: JSON.stringify(data) }] };
  });
};
