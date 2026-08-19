// Guards the duplicated-rows fix: the tree picker must draw into the alternate
// screen and emit only self-contained frames (home -> lines -> clear-below), so
// no external cursor move can leave a ghost copy. Drives it with fake TTY
// streams and inspects the raw escape sequences it writes.
import assert from "node:assert";
import { EventEmitter } from "node:events";
import { treeMultiSelect } from "../src/picker.mjs";

const log = [];
const fakeOut = { isTTY: true, columns: 100, rows: 40, write: (s) => (log.push(s), true), on() {}, removeListener() {} };
class FakeIn extends EventEmitter {
  isTTY = true;
  setRawMode() {}
  resume() {}
  pause() {}
  setEncoding() {}
}
const fakeIn = new FakeIn();

const realIn = process.stdin, realOut = process.stdout;
Object.defineProperty(process, "stdin", { value: fakeIn, configurable: true });
Object.defineProperty(process, "stdout", { value: fakeOut, configurable: true });

const view = [
  { label: "A", sublabel: "1h  C:\\a", sessions: [{ label: "a1", sublabel: "1h  aaaa", ref: { sessionId: "a1" } }] },
  { label: "B", sublabel: "2h  C:\\b", sessions: [
    { label: "b1", sublabel: "2h  bbb1", ref: { sessionId: "b1" } },
    { label: "b2", sublabel: "3h  bbb2", ref: { sessionId: "b2" } } ] },
];

const tick = () => new Promise((r) => setImmediate(r));
async function key(k) { fakeIn.emit("data", k); await tick(); await tick(); }

const done = treeMultiSelect(view, { title: "t", onOpen: async () => true });

const results = await (async () => {
  await tick();
  await key("\x1b[B"); // down to B
  await key(" ");      // expand B
  await key("\x1b[B"); // into b1
  await key(" ");      // select b1
  await key("\r");     // launch (the old dup trigger)
  await key("q");      // quit
  await done;
  return log.join("");
})();

Object.defineProperty(process, "stdin", { value: realIn, configurable: true });
Object.defineProperty(process, "stdout", { value: realOut, configurable: true });

assert.strictEqual((results.match(/\x1b\[\?1049h/g) || []).length, 1, "enters alt screen exactly once");
assert.strictEqual((results.match(/\x1b\[\?1049l/g) || []).length, 1, "leaves alt screen exactly once");
assert.ok(results.includes("\x1b[?25l") && results.includes("\x1b[?25h"), "hides then shows the cursor");
assert.ok(!/\x1b\[\d+A/.test(results), "uses no relative cursor-up (the fragile bit)");

// Every frame (a write containing the clear-below) must be self-contained.
for (const s of log) {
  if (!s.includes("\x1b[0J")) continue;
  assert.ok(s.startsWith("\x1b[H"), "frame homes the cursor before drawing");
  assert.ok(s.endsWith("\x1b[0J"), "frame clears everything below");
}

console.log("OK: tree picker renders only self-contained frames in the alt screen.");
