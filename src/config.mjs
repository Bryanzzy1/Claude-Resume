// User settings for claude-resume. A small JSON file at ~/.claude-resume.json
// lets you tune how many recent chats per folder we surface and reopen. It is
// optional: with no file, the defaults below apply.
//
// Example ~/.claude-resume.json:
//   { "chatsPerDir": 3 }

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

export const CONFIG_PATH = join(homedir(), ".claude-resume.json");

export const DEFAULTS = {
  // How many of the most recent chats to show/open per directory. A directory
  // can hold several conversations; this caps how many we surface so you do not
  // drown in stale ones. Raise it if you juggle many chats per project.
  chatsPerDir: 3,
};

// Merge a parsed config object onto the defaults, validating each field. Pure and
// side-effect free, so it is unit-testable without touching the filesystem. Anything
// missing or malformed falls back to the default.
export function normalizeConfig(raw) {
  const cfg = { ...DEFAULTS };
  if (raw && typeof raw === "object") {
    const n = Number(raw.chatsPerDir);
    if (Number.isFinite(n) && n >= 1) cfg.chatsPerDir = Math.floor(n);
  }
  return cfg;
}

// Read and validate the config file, falling back to defaults for anything
// missing or malformed. Never throws: a broken file just yields defaults.
export function loadConfig() {
  let raw;
  try {
    raw = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
  } catch {
    return { ...DEFAULTS };
  }
  return normalizeConfig(raw);
}
