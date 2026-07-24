// Verifies scanSessionGroups groups multiple chats under one directory, caps
// them at perDir, sorts newest-first at both levels, and reads a title from the
// session summary or the first user message. Uses a fake ~/.claude/projects.
import { mkdirSync, writeFileSync, rmSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert";

const fakeHome = join(tmpdir(), "ar-groups-home");
rmSync(fakeHome, { recursive: true, force: true });
process.env.USERPROFILE = fakeHome;
process.env.HOME = fakeHome;

const projects = join(fakeHome, ".claude", "projects");

// A real directory two chats can point at, so requireDir keeps them.
const workA = join(tmpdir(), "ar-groups-A");
const workB = join(tmpdir(), "ar-groups-B");
mkdirSync(workA, { recursive: true });
mkdirSync(workB, { recursive: true });

// lines: array of jsonl records. ageDays sets the file mtime.
function makeSession(projName, sessionId, lines, ageDays) {
  const dir = join(projects, projName);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, sessionId + ".jsonl");
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");
  const when = new Date(Date.now() - ageDays * 86400000);
  utimesSync(file, when, when);
}

// Directory A: three chats (should group together, newest-first).
makeSession("projA", "a-newest", [{ type: "summary", summary: "Fix the login bug" }, { type: "x", cwd: workA }], 0.05);
makeSession("projA", "a-mid", [{ type: "x", cwd: workA }, { type: "user", message: { role: "user", content: "add a dark mode toggle" } }], 0.2);
makeSession("projA", "a-old", [{ type: "x", cwd: workA }, { type: "user", message: { role: "user", content: "write tests" } }], 0.5);
// Directory B: one chat, with a meta first-message that must be skipped.
makeSession("projB", "b-only", [
  { type: "x", cwd: workB },
  { type: "user", message: { role: "user", content: "<command-name>/clear</command-name>" } },
  { type: "user", message: { role: "user", content: "refactor the parser" } },
], 0.1);

const { scanSessionGroups } = await import("../src/scan.mjs");

const groups = scanSessionGroups({ perDir: 2 });
console.log("groups:", JSON.stringify(groups.map((g) => ({ cwd: g.cwd, ids: g.sessions.map((s) => s.sessionId), titles: g.sessions.map((s) => s.title) })), null, 2));

assert.strictEqual(groups.length, 2, "two directories");
assert.strictEqual(groups[0].cwd, workA, "directory A is newest, sorted first");

const a = groups[0].sessions;
assert.strictEqual(a.length, 2, "perDir caps A's three chats to two");
assert.deepStrictEqual(a.map((s) => s.sessionId), ["a-newest", "a-mid"], "chats newest-first, oldest dropped");
assert.strictEqual(a[0].title, "Fix the login bug", "title from summary record");
assert.strictEqual(a[1].title, "add a dark mode toggle", "title from first user message");

const b = groups[1].sessions[0];
assert.strictEqual(b.title, "refactor the parser", "meta first message skipped for title");

// perDir defaults to all when unset.
const allB = scanSessionGroups({});
assert.strictEqual(allB[0].sessions.length, 3, "no perDir keeps all three chats");

rmSync(workA, { recursive: true, force: true });
rmSync(workB, { recursive: true, force: true });
rmSync(fakeHome, { recursive: true, force: true });
console.log("\nOK: grouping, perDir cap, ordering, and title extraction behave correctly.");
