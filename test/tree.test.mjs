// Verifies the tree picker's non-TTY fallback returns exactly the chosen chats'
// refs. The TTY path cannot be driven headlessly, so we exercise the numbered
// fallback that runs under piped input.
import assert from "node:assert";
import { treeMultiSelect } from "../src/picker.mjs";

// Two projects; the first holds two chats, the second one. Numbering is
// sequential across projects: 1,2 under project one, 3 under project two.
const groups = [
  {
    label: "projA",
    sublabel: "",
    sessions: [
      { label: "chat one", sublabel: "", ref: { sessionId: "a1" } },
      { label: "chat two", sublabel: "", ref: { sessionId: "a2" } },
    ],
  },
  {
    label: "projB",
    sublabel: "",
    sessions: [{ label: "chat three", sublabel: "", ref: { sessionId: "b1" } }],
  },
];

async function choose(input) {
  const orig = { isTTY: process.stdin.isTTY };
  Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });

  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = () => true;

  const p = treeMultiSelect(groups, { title: "t" });
  process.stdin.push(input + "\n");
  const result = await p;

  process.stdout.write = origWrite;
  Object.defineProperty(process.stdin, "isTTY", { value: orig.isTTY, configurable: true });
  return result.map((r) => r.sessionId);
}

assert.deepStrictEqual(await choose("2"), ["a2"], "selecting '2' returns the second chat only");
assert.deepStrictEqual(await choose("1 3"), ["a1", "b1"], "'1 3' spans projects");
assert.deepStrictEqual(await choose("a"), ["a1", "a2", "b1"], "'a' returns every chat");
assert.deepStrictEqual(await choose(""), [], "blank cancels");

// Persistent mode: onOpen must fire with the picked refs (the launch step),
// and the picked refs are still returned.
async function chooseWithOpen(input) {
  Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = () => true;

  const opened = [];
  const p = treeMultiSelect(groups, {
    title: "t",
    onOpen: (refs) => opened.push(...refs.map((r) => r.sessionId)),
  });
  process.stdin.push(input + "\n");
  const result = await p;

  process.stdout.write = origWrite;
  return { returned: result.map((r) => r.sessionId), opened };
}

assert.deepStrictEqual(
  await chooseWithOpen("1 3"),
  { returned: ["a1", "b1"], opened: ["a1", "b1"] },
  "onOpen launches exactly the picked chats"
);
assert.deepStrictEqual(
  await chooseWithOpen(""),
  { returned: [], opened: [] },
  "blank opens nothing"
);

console.log("OK: tree picker returns exactly the chosen chats.");
console.log("OK: persistent picker launches picks via onOpen.");
process.exit(0);
