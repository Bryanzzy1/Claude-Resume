// The highlight follows a row across expand/collapse via rowKey + indexOfRow.
import assert from "node:assert";
import { rowKey, indexOfRow } from "../src/picker.mjs";

assert.strictEqual(rowKey({ kind: "group", gi: 2 }), "g2");
assert.strictEqual(rowKey({ kind: "child", gi: 1, ci: 3 }), "c1.3");

// Collapsed: A, B, C. After expanding A, B moves from index 1 to 2.
const expanded = [
  { kind: "group", gi: 0 },
  { kind: "child", gi: 0, ci: 0 },
  { kind: "group", gi: 1 },
  { kind: "group", gi: 2 },
];
assert.strictEqual(indexOfRow(expanded, "g1", 1), 2, "B is found at its shifted index");

// A row that vanished (its group collapsed) falls back to that group's row.
const collapsed = [
  { kind: "group", gi: 0 },
  { kind: "group", gi: 1 },
];
assert.strictEqual(indexOfRow(collapsed, "c1.0", 1), 1, "gone child lands on its group");

// Nothing matches at all -> clamp to 0, never -1.
assert.strictEqual(indexOfRow([], "g9", 9), 0, "empty view clamps to 0");

console.log("OK: cursor identity survives expand/collapse.");
