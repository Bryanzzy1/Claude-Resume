// Scans Claude Code's on-disk session store. Claude writes every conversation
// to ~/.claude/projects/<encoded-cwd>/<session-id>.jsonl and updates it on each
// message, so this data is always current with no separate save step.
//
// Two views are exported:
//   scanSessions      - one entry per directory (the most recent chat in it)
//   scanSessionGroups - every directory with several of its recent chats, so a
//                       folder that held multiple conversations shows them all

import { readdirSync, statSync, openSync, readSync, closeSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const PROJECTS_DIR = join(homedir(), ".claude", "projects");

// Read a session file's header once and pull out both the working directory and
// a short human title. Every event line carries a "cwd"; the title comes from
// the session summary Claude records, or failing that the first user prompt. We
// only read a bounded prefix because both live near the top of the file.
function readSessionMeta(file) {
  let fd;
  try {
    fd = openSync(file, "r");
    const buf = Buffer.alloc(64 * 1024);
    const bytes = readSync(fd, buf, 0, buf.length, 0);
    const text = buf.toString("utf8", 0, bytes);
    return { cwd: extractCwd(text), title: extractTitle(text) };
  } catch {
    return { cwd: null, title: null };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// The cwd value is JSON-escaped (backslashes doubled); decode it back to a real
// Windows path. Matching on the raw text avoids parsing the whole line.
function extractCwd(text) {
  const m = text.match(/"cwd":"((?:[^"\\]|\\.)*)"/);
  if (!m) return null;
  try {
    return JSON.parse(`"${m[1]}"`);
  } catch {
    return null;
  }
}

// Derive a one-line title for a chat. Prefer the "summary" record Claude writes
// (the same label its own --resume list shows), else the first genuine user
// prompt. Returns null when nothing readable is found.
function extractTitle(text) {
  let firstUser = null;
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    let obj;
    try {
      obj = JSON.parse(t); // the final line may be truncated by the read cap
    } catch {
      continue;
    }
    if (obj.type === "summary" && typeof obj.summary === "string") {
      const s = cleanTitle(obj.summary);
      if (s) return s;
    }
    if (!firstUser && obj.type === "user" && obj.message) {
      const raw = userText(obj.message);
      if (raw && !isMetaPrompt(raw.trim())) {
        const s = cleanTitle(raw);
        if (s) firstUser = s;
      }
    }
  }
  return firstUser;
}

// Extract plain text from a user message whose content is a string or an array
// of content blocks.
function userText(message) {
  const c = message.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    for (const b of c) {
      if (typeof b === "string") return b;
      if (b && b.type === "text" && typeof b.text === "string") return b.text;
    }
  }
  return null;
}

// Skip machine-generated user turns (slash-command echoes, injected caveats)
// that are not real prompts, so a chat's title reflects what you actually said.
function isMetaPrompt(s) {
  return /^(<command-|<local-command-|Caveat:)/i.test(s);
}

// Collapse whitespace, strip characters that would break a `wt --title` or cmd
// `title` line, and truncate. Returns null for empty input.
function cleanTitle(s) {
  if (!s) return null;
  const one = s
    .replace(/["&<>|%^`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!one) return null;
  return one.length > 60 ? one.slice(0, 57) + "..." : one;
}

// True if path exists and is a directory. Used to skip sessions whose folder is
// gone (deleted projects, recycled treehouse worktrees), so we never try to
// reopen a tab in a directory that no longer exists.
function dirExists(p) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

// Walk the whole store and return every readable session as a flat list of
// { cwd, sessionId, mtimeMs, title }. requireDir drops sessions whose recorded
// directory no longer exists on disk.
function collectSessions({ requireDir = true } = {}) {
  let projectDirs;
  try {
    projectDirs = readdirSync(PROJECTS_DIR, { withFileTypes: true });
  } catch {
    return [];
  }

  const out = [];
  for (const dirent of projectDirs) {
    if (!dirent.isDirectory()) continue;
    const dir = join(PROJECTS_DIR, dirent.name);

    let files;
    try {
      files = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
    } catch {
      continue;
    }

    for (const file of files) {
      const full = join(dir, file);
      let mtimeMs;
      try {
        mtimeMs = statSync(full).mtimeMs;
      } catch {
        continue;
      }
      const meta = readSessionMeta(full);
      if (!meta.cwd) continue;
      out.push({
        cwd: meta.cwd,
        sessionId: file.slice(0, -".jsonl".length),
        mtimeMs,
        title: meta.title,
      });
    }
  }

  return requireDir ? out.filter((s) => dirExists(s.cwd)) : out;
}

// Return one entry per directory: the most recently modified session in it.
// Sorted newest-first. limit caps how many directories come back. sinceMs drops
// sessions whose most recent activity is older than that many milliseconds; pass
// 0/Infinity to keep all ages. requireDir (default true) drops sessions whose
// recorded working directory no longer exists on disk.
export function scanSessions({ limit = Infinity, sinceMs = Infinity, requireDir = true } = {}) {
  const cutoffMs = sinceMs === Infinity || !sinceMs ? 0 : Date.now() - sinceMs;

  const byCwd = new Map();
  for (const s of collectSessions({ requireDir })) {
    const key = s.cwd.toLowerCase();
    const existing = byCwd.get(key);
    if (!existing || s.mtimeMs > existing.mtimeMs) byCwd.set(key, s);
  }

  return [...byCwd.values()]
    .filter((s) => s.mtimeMs >= cutoffMs)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, limit);
}

// Return directories with several of their recent chats, so a folder that held
// multiple conversations surfaces them all:
//   [{ cwd, mtimeMs, sessions: [{ cwd, sessionId, mtimeMs, title }, ...] }]
// Groups are sorted newest-first by their most recent chat; within a group the
// chats are newest-first and capped at perDir. dirLimit caps how many
// directories come back. sinceMs and requireDir behave as in scanSessions.
export function scanSessionGroups({
  dirLimit = Infinity,
  perDir = Infinity,
  sinceMs = Infinity,
  requireDir = true,
} = {}) {
  const cutoffMs = sinceMs === Infinity || !sinceMs ? 0 : Date.now() - sinceMs;

  const byCwd = new Map();
  for (const s of collectSessions({ requireDir })) {
    if (s.mtimeMs < cutoffMs) continue;
    const key = s.cwd.toLowerCase();
    let group = byCwd.get(key);
    if (!group) {
      group = { cwd: s.cwd, mtimeMs: s.mtimeMs, sessions: [] };
      byCwd.set(key, group);
    }
    group.sessions.push(s);
    if (s.mtimeMs > group.mtimeMs) group.mtimeMs = s.mtimeMs;
  }

  const groups = [...byCwd.values()];
  for (const g of groups) {
    g.sessions.sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (Number.isFinite(perDir)) g.sessions = g.sessions.slice(0, perDir);
  }
  return groups.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, dirLimit);
}
