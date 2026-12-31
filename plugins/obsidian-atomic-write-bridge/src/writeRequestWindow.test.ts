import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { WRITE_REQUEST_LIFETIME_MS, writeRequest } from "../../../src/setup/writeRequest.js";
import { createWriteRequestWindow } from "./writeRequestWindow.js";

/** A vault with a request file, and a window that records what the person sees. */
function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "optimike-request-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const [vault, other] = ["Vault", "Other"].map((name) => path.join(root, name));
  for (const directory of [vault, other]) fs.mkdirSync(directory);
  const file = path.join(vault, "write-request.json");
  const windows: any[] = [];
  const state = { allowed: 0, notices: [] as string[], fileWhenAllowed: false, on: false };
  const element = (tag: string, text = ""): any => {
    const children: any[] = [];
    const listeners: Array<() => void> = [];
    return {
      tag, text, children, focused: false,
      setText(value: string) { this.text = value; },
      createEl(name: string, options: { text: string }) { const child = element(name, options.text); children.push(child); return child; },
      createDiv() { const child = element("div"); children.push(child); return child; },
      addEventListener(_event: string, listener: () => void) { listeners.push(listener); },
      click: () => listeners.forEach((listener) => listener()),
      focus() { this.focused = true; },
    };
  };
  const requests = createWriteRequestWindow({
    file, vault,
    allowed: () => state.on,
    allow: async () => { state.allowed += 1; state.fileWhenAllowed = fs.existsSync(file); },
    window: () => {
      const modal: any = { titleEl: element("h2"), contentEl: element("div"), isOpen: false, open() { this.isOpen = true; }, close() { if (this.isOpen) { this.isOpen = false; this.onClose(); } } };
      windows.push(modal);
      return modal;
    },
    notice: (text) => void state.notices.push(text),
    text: (english) => english,
  });
  const ask = (id = "one", askedAt = Date.now(), place = vault) => fs.writeFileSync(file, writeRequest(id, place, askedAt));
  const button = (text: string) => windows.at(-1).contentEl.children.at(-1).children.find((child: any) => child.text === text);
  const settled = () => new Promise((resolve) => setImmediate(resolve));
  return { vault, other, file, windows, state, requests, ask, button, settled };
}

test("only a click on Allow turns writing on, and the request goes last", async (t) => {
  const { file, windows, state, requests, ask, button, settled } = fixture(t);
  requests.review();
  assert.equal(windows.length, 0, "no request, no window");
  ask();
  requests.review();
  requests.review();
  assert.equal(windows.length, 1, "one window at a time");
  assert.equal(state.allowed, 0, "showing the request allows nothing");
  assert.equal(button("Keep read-only").focused, true, "Enter must not allow");
  button("Allow").click();
  await settled();
  assert.deepEqual([state.allowed, state.fileWhenAllowed, fs.existsSync(file), windows[0].isOpen], [1, true, false, false]);
});

test("refusing, or closing the window, keeps the vault read-only and drops the request", async (t) => {
  for (const refuse of ["button", "close"]) {
    const { file, windows, state, requests, ask, button, settled } = fixture(t);
    ask();
    requests.review();
    if (refuse === "button") button("Keep read-only").click();
    else windows[0].close();
    await settled();
    assert.deepEqual([state.allowed, fs.existsSync(file)], [0, false], refuse);
  }
});

test("a damaged, old, future or copied request shows nothing and is dropped", (t) => {
  const { other, file, windows, state, requests, ask } = fixture(t);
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

test("writing already allowed is not asked again", (t) => {
  const { file, windows, state, requests, ask } = fixture(t);
  state.on = true;
  ask();
  requests.review();
  assert.deepEqual([windows.length, fs.existsSync(file)], [0, false]);
});
