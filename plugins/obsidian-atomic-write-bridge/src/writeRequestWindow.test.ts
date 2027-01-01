import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { readWriteRequest, WRITE_REQUEST_LIFETIME_MS, writeRequest, writeRequestFile } from "../../../src/setup/writeRequest.js";
import { createWriteRequestWindow } from "./writeRequestWindow.js";

/** A vault with a request file, and a window that records what the person sees. */
function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "optimike-request-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const [vault, other] = ["Vault", "Other"].map((name) => path.join(root, name));
  for (const directory of [vault, other]) fs.mkdirSync(directory);
  const file = path.join(vault, "write-request.json");
  const windows: any[] = [];
  const state = { allowed: 0, notices: [] as string[], askedWhenAllowed: undefined as unknown, on: false, moves: false, full: false, focus: undefined as any };
  const element = (tag: string, text = ""): any => {
    const children: any[] = [];
    const listeners: Array<() => void> = [];
    return {
      tag, text, children, tabIndex: tag === "button" ? 0 : -1,
      setText(value: string) { this.text = value; },
      createEl(name: string, options: { text: string }) { const child = element(name, options.text); children.push(child); return child; },
      createDiv() { const child = element("div"); children.push(child); return child; },
      addEventListener(_event: string, listener: () => void) { listeners.push(listener); },
      click: () => listeners.forEach((listener) => listener()),
      focus() { state.focus = this; },
    };
  };
  const focusable = (from: any): any[] => [...(from.tabIndex >= 0 ? [from] : []), ...from.children.flatMap(focusable)];
  /** Enter or Space on what has the focus, and Tab to the next element, as in a browser. */
  const press = (key: "Enter" | "Tab") => {
    const order = focusable(windows.at(-1).contentEl);
    if (key === "Tab") order[(order.indexOf(state.focus) + 1) % order.length].focus();
    else if (state.focus?.tag === "button") state.focus.click();
  };
  const requests = createWriteRequestWindow({
    file, vault,
    allowed: () => state.on,
    movesOpen: () => state.moves,
    allow: async () => {
      if (state.full) throw new Error("ENOSPC");
      state.allowed += 1;
      state.askedWhenAllowed = readWriteRequest(file, vault);
    },
    window: () => {
      const modal: any = { titleEl: element("h2"), contentEl: element("div"), isOpen: false,
        // Obsidian focuses the first element that accepts it, a button included.
        open() { this.isOpen = true; focusable(this.contentEl)[0]?.focus(); }, close() { if (this.isOpen) { this.isOpen = false; this.onClose(); } } };
      windows.push(modal);
      return modal;
    },
    notice: (text) => void state.notices.push(text),
    text: (english) => english,
  });
  const ask = (id = "one", askedAt = Date.now(), place = vault, reopen?: string[]) => fs.writeFileSync(file, writeRequest(id, place, askedAt, undefined, reopen));
  const button = (text: string) => windows.at(-1).contentEl.children.at(-1).children.find((child: any) => child.text === text);
  const settled = () => new Promise((resolve) => setImmediate(resolve));
  const left = () => readWriteRequest(file, vault);
  return { vault, other, file, windows, state, requests, ask, button, settled, press, left };
}

test("only a click on Allow turns writing on, and the answer to this request goes last", async (t) => {
  const { windows, state, requests, ask, button, settled, left } = fixture(t);
  requests.review();
  assert.equal(windows.length, 0, "no request, no window");
  ask();
  requests.review();
  requests.review();
  assert.equal(windows.length, 1, "one window at a time");
  assert.equal(state.allowed, 0, "showing the request allows nothing");
  button("Allow").click();
  await settled();
  assert.deepEqual([state.allowed, windows[0].isOpen, left()], [1, false, { id: "one", answer: "allowed" }]);
  assert.deepEqual(state.askedWhenAllowed, { id: "one" }, "no answer before the switches are saved");
  assert.equal(requests.pending(), false);
  requests.review();
  assert.equal(windows.length, 1, "an answered request is not asked again");
  assert.deepEqual(left(), { id: "one", answer: "allowed" }, "the answer waits for the installer");
});

test("refusing, or closing the window, allows nothing and says so", async (t) => {
  for (const refuse of ["button", "close"]) {
    const { windows, state, requests, ask, button, settled, left } = fixture(t);
    ask();
    requests.review();
    if (refuse === "button") button("Keep read-only").click();
    else windows[0].close();
    await settled();
    assert.deepEqual([state.allowed, left()], [0, { id: "one", answer: "refused" }], refuse);
  }
});

test("a key already on its way answers nothing; Tab reaches Keep read-only first, then Allow", async (t) => {
  for (const [tabs, expected] of [[0, undefined], [1, "refused"], [2, "allowed"]] as const) {
    const { state, requests, ask, settled, press, left } = fixture(t);
    ask();
    requests.review();
    assert.notEqual(state.focus?.tag, "button", "no button has the focus when the window opens");
    for (let count = 0; count < tabs; count += 1) press("Tab");
    press("Enter");
    await settled();
    assert.deepEqual([state.allowed, left()?.answer], [expected === "allowed" ? 1 : 0, expected], `${tabs} Tab`);
  }
});

test("an answer that cannot be saved is shown to the person, is not a refusal, and can be given again", async (t) => {
  const { windows, state, requests, ask, button, settled, left } = fixture(t);
  ask();
  requests.review();
  state.full = true;
  button("Allow").click();
  await settled();
  assert.deepEqual([state.notices.length, left()], [1, { id: "one" }], "the request still waits");
  assert.match(state.notices[0], /could not be saved/u);
  state.full = false;
  requests.review();
  assert.equal(windows.length, 2);
  button("Allow").click();
  await settled();
  assert.deepEqual([state.allowed, left()?.answer], [1, "allowed"]);
});

test("a damaged, old, future or copied request shows nothing and is dropped", (t) => {
  const { vault, other, file, windows, state, requests, ask } = fixture(t);
  const drop = (reason: string) => {
    requests.review();
    assert.deepEqual([windows.length, state.allowed, fs.existsSync(file)], [0, 0, false], reason);
  };
  for (const text of ["", "{", "null", "[]", '{"allowWrites":true,"allowNoteCreates":true}']) {
    fs.writeFileSync(file, text);
    drop(text);
  }
  ask("one", Date.now() - WRITE_REQUEST_LIFETIME_MS);
  drop("old");
  ask("one", Date.now() + 3_600_000);
  drop("future");
  ask("one", Date.now(), other);
  drop("copied from another vault");
  fs.writeFileSync(file, writeRequest("one", vault, Date.now()).slice(0, -20));
  drop("half-written");
});

test("a request withdrawn, replaced or expired behind an open window allows nothing", async (t) => {
  for (const change of ["withdrawn", "replaced", "expired"]) {
    const { file, state, requests, ask, button, settled } = fixture(t);
    ask();
    requests.review();
    if (change === "withdrawn") fs.rmSync(file);
    else if (change === "replaced") ask("two");
    else ask("one", Date.now() - WRITE_REQUEST_LIFETIME_MS);
    button("Allow").click();
    await settled();
    assert.deepEqual([state.allowed, state.notices.length], [0, 1], change);
  }
});

test("a renewed request reuses the open window, and a plugin reload is not an answer", async (t) => {
  const { file, windows, state, requests, ask, button, settled } = fixture(t);
  ask();
  requests.review();
  ask("two");
  requests.review();
  assert.equal(windows.length, 1);
  requests.dispose();
  await settled();
  assert.deepEqual([fs.existsSync(file), windows[0].isOpen, state.allowed], [true, false, 0]);
  requests.review();
  button("Allow").click();
  await settled();
  assert.equal(state.allowed, 1);
});

test("with the write settings already on, the person is asked all the same, and a refusal leaves them", async (t) => {
  const { windows, state, requests, ask, button, settled, left } = fixture(t);
  state.on = true;
  ask();
  requests.review();
  assert.equal(windows.length, 1);
  assert.match(windows[0].contentEl.children.map((child: any) => child.text).join(" "), /already on, but this installation is still read-only/u);
  button("Keep read-only").click();
  await settled();
  assert.deepEqual([state.on, state.allowed, left()?.answer], [true, 0, "refused"]);
});

for (const [moves, says, never] of [
  [false, /can change and create notes in this vault\. This does not allow it to move notes, and this installation does not delete your notes\. Undoing a creation moves the note your AI just created to the trash, if “Allow note deletion” is on\./u, /already on/u],
  [true, /can change, create and move notes .*“Allow note moves and renames” is already on.*\. This installation does not delete your notes\. Undoing a creation moves the note your AI just created to the trash, if “Allow note deletion” is on\./u, /does not allow/u],
] as const) {
  test(`the window says what one click makes possible, and what reaches the trash: moves already ${moves ? "on" : "off"}`, async (t) => {
    const { windows, state, requests, ask, button, settled } = fixture(t);
    state.moves = moves;
    ask();
    requests.review();
    const text = windows[0].contentEl.children.map((child: any) => child.text).join(" ");
    assert.match(text, says);
    assert.doesNotMatch(text, never);
    button("Keep read-only").click();
    await settled();
    assert.deepEqual([state.moves, state.allowed], [moves, 0], "nothing is turned off for the person");
  });
}

test("opening folders again: the window names them, and a click opens these folders only, never writing", async (t) => {
  for (const [choice, expected] of [["Allow", "allowed"], ["Keep closed", "refused"], ["", "refused"]]) {
    const { vault, windows, state, requests, ask, button, settled, left } = fixture(t);
    ask("one", Date.now(), vault, ["Journal intime", "Clients/Santé"]);
    requests.review();
    const text = [windows[0].titleEl, ...windows[0].contentEl.children].map((child: any) => child.text).join(" ");
    assert.match(text, /^Open these folders to your AI again\? .*• Journal intime • Clients\/Santé/u);
    assert.doesNotMatch(text, /write in this vault/u);
    if (choice) button(choice).click();
    else windows[0].close();
    await settled();
    assert.deepEqual([state.allowed, left()], [0, { id: "one", answer: expected, reopen: ["Journal intime", "Clients/Santé"] }], choice);
  }
});

test("another question closes the old window without answering, and a click answers only the text on screen", async (t) => {
  const { vault, windows, state, requests, ask, button, settled, left } = fixture(t);
  ask();
  requests.review();
  ask("two", Date.now(), vault, ["Journal intime"]);
  requests.review();
  await settled();
  assert.deepEqual([windows.length, windows[0].isOpen, windows[1].isOpen, left()], [2, false, true, { id: "two", reopen: ["Journal intime"] }]);
  // The same number, another folder, and the window is not refreshed yet.
  ask("two", Date.now(), vault, ["Clients"]);
  button("Allow").click();
  await settled();
  assert.deepEqual([state.allowed, state.notices.length, left()], [0, 1, { id: "two", reopen: ["Clients"] }]);
  ask("three");
  requests.review();
  button("Allow").click();
  await settled();
  assert.deepEqual([state.allowed, left()], [1, { id: "three", answer: "allowed" }]);
});

test("a drive that refuses the real path of the vault does not break the list of commands", (t) => {
  const { vault } = fixture(t);
  assert.match(writeRequestFile(path.join(vault, "unreachable")), /^write-request-[0-9a-f]{16}\.json$/u);
});

test("the answer given on another computer, or to an older request, is not this one's", (t) => {
  const { vault, other, file } = fixture(t);
  fs.writeFileSync(file, writeRequest("one", other, Date.now(), "allowed"));
  assert.equal(readWriteRequest(file, vault), undefined);
  const later = Date.now() + 24 * 3_600_000;
  fs.writeFileSync(file, writeRequest("one", vault, Date.now(), "allowed"));
  assert.deepEqual(readWriteRequest(file, vault, later), { id: "one", answer: "allowed" }, "read the next day");
  fs.writeFileSync(file, writeRequest("one", vault, Date.now(), "refused"));
  assert.equal(readWriteRequest(file, vault, later), undefined, "an old refusal does not answer a new run");
});
