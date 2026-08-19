#!/usr/bin/env node
// claude-resume (ars): quickly reopen your recent Claude Code sessions.
//
// Sessions are read live from ~/.claude/projects (Claude keeps them current),
// so there is nothing to save beforehand. We take the most recent session per
// directory, deduped, and reopen each in its own Windows Terminal tab that
// auto-resumes the conversation in the right folder.
//
// Launch design: Windows Terminal's `wt` command parser treats backslash as an
// escape character, so a backslash path handed to `wt ... cmd /k "C:\Users\..."`
// gets mangled (\U dropped, \b turned into a backspace: C:\Users\bzhong ->
// C:Userzhong). Windows accepts forward slashes in file paths and they have no
// escape meaning, so:
//   1. Per session, write a wrapper .cmd whose body is literal text: it `cd`s
//      into the session dir and runs `claude --resume <id>`. Backslashes inside
//      a file are just bytes, so paths there stay correct.
//   2. Write one master .cmd that runs `wt` opening a tab per wrapper, passing
//      each wrapper path with FORWARD SLASHES so wt does not mangle it.
//   3. Run the master with `cmd /c <master>` via a clean argv (shell:false).

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { scanSessionGroups } from "./scan.mjs";
import { parseDuration, formatDuration } from "./duration.mjs";
import { treeMultiSelect } from "./picker.mjs";
import { loadConfig, CONFIG_PATH } from "./config.mjs";

const DEFAULT_OPEN_MS = 24 * 60 * 60 * 1000; // bare `ars`: last 24h
const DEFAULT_BROWSE_MS = 7 * 24 * 60 * 60 * 1000; // --list: last week
const DEFAULT_OPEN_LIMIT = 8; // bare `ars` / --list
const DEFAULT_PICK_LIMIT = 10; // --pick: last 10 sessions to choose from

function parseArgs(argv) {
  const opts = {
    limit: null, // resolved after parsing, based on mode
    limitExplicit: false,
    perDir: null, // null means "use the configured chatsPerDir"
    sinceMs: null, // resolved after parsing, based on mode
    sinceExplicit: false,
    dryRun: false,
    list: false,
    pick: false,
    debug: false,
    skipPermissions: true, // resume with --dangerously-skip-permissions
    config: false,
    badSince: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--list" || a === "-l") opts.list = true;
    else if (a === "--pick" || a === "-p") opts.pick = true;
    else if (a === "--dry-run" || a === "-n") opts.dryRun = true;
    else if (a === "--debug") opts.debug = true;
    else if (a === "--config") opts.config = true;
    else if (a === "--safe") opts.skipPermissions = false;
    else if (a === "--limit") {
      const n = parseInt(argv[++i], 10);
      if (n > 0) {
        opts.limit = n;
        opts.limitExplicit = true;
      }
    } else if (a === "--per-dir") {
      const n = parseInt(argv[++i], 10);
      if (n >= 1) opts.perDir = n;
    } else if (a === "--since") {
      const raw = argv[++i];
      const ms = parseDuration(raw);
      if (ms == null) opts.badSince = raw;
      else {
        opts.sinceMs = ms;
        opts.sinceExplicit = true;
      }
    } else if (a === "--all-time") {
      opts.sinceMs = Infinity;
      opts.sinceExplicit = true;
    } else if (a === "--help" || a === "-h") opts.help = true;
  }
  // --pick shows the last 10 sessions by last-modified with no age cutoff, so a
  // chat started long ago but touched recently still appears. --list looks back
  // a week; bare `ars` opens the last 24h. Explicit --since / --all-time /
  // --limit always win.
  if (!opts.sinceExplicit) {
    if (opts.pick) opts.sinceMs = Infinity;
    else opts.sinceMs = opts.list || opts.dryRun ? DEFAULT_BROWSE_MS : DEFAULT_OPEN_MS;
  }
  if (!opts.limitExplicit) {
    opts.limit = opts.pick ? DEFAULT_PICK_LIMIT : DEFAULT_OPEN_LIMIT;
  }
  return opts;
}

function printHelp() {
  console.log(`claude-resume (ars) - reopen recent Claude Code conversations

Usage:
  ars                 Reopen every recent chat, in every recent directory
  ars --pick          Tree menu of recent directories; expand to pick chats
  ars --list          Show recent chats grouped by directory, open nothing
  ars --since <dur>   Window like 12h, 2d, 90m, 1w (bare number = hours)
  ars --all-time      No age cutoff (every directory)
  ars --limit N       Cap how many directories to show/restore
  ars --per-dir N     Cap chats reopened per directory (default from config)
  ars --safe          Resume without --dangerously-skip-permissions
  ars --dry-run       Print what would open, open nothing
  ars --debug         Keep each tab open with a pause if resume fails
  ars --config        Show the settings file path and current values

A directory can hold several conversations. Bare 'ars' reopens the recent chats
in each recent directory (up to chatsPerDir each), not just one, looking back
24h. --pick shows your recent directories (any age, newest first) as a tree to
expand and choose from; --list looks back a week. --since / --all-time / --limit
override.

Set how many chats per directory in ${CONFIG_PATH}
  { "chatsPerDir": 3 }

Each reopened chat opens as a Windows Terminal tab that runs
'claude --resume <session-id> --dangerously-skip-permissions' in that chat's own
directory. Pass --safe to drop the skip-permissions flag.`);
}

function relTime(ms) {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

function shortTitle(cwd) {
  const parts = cwd.replace(/[/\\]+$/, "").split(/[/\\]/);
  return parts[parts.length - 1] || cwd;
}

// Tab/window title for a reopened chat. The folder name anchors it; the chat's
// own title is appended when known so sibling tabs from the same folder stay
// distinguishable. Kept short so it fits a terminal tab.
function tabTitle(session) {
  const dir = shortTitle(session.cwd);
  if (!session.title) return dir;
  const combined = `${dir}: ${session.title}`;
  return combined.length > 50 ? combined.slice(0, 47) + "..." : combined;
}

// Resolve claude.exe's full path. We only read `where` output as text (no path
// is passed as an argument), so backslashes are preserved. Cached: the path does
// not change within a run, and the persistent picker launches many times.
let _claudePath = null;
function resolveClaude() {
  if (_claudePath) return _claudePath;
  const r = spawnSync("where", ["claude"], { encoding: "utf8", shell: true });
  if (r.status === 0 && r.stdout) {
    const first = r.stdout.split(/\r?\n/).find((l) => l.trim().toLowerCase().endsWith(".exe"));
    if (first) return (_claudePath = first.trim());
  }
  return (_claudePath = "claude"); // fall back to PATH lookup inside the tab
}

// Write a wrapper .cmd for one session. Its body is literal text: backslashes
// need no escaping inside a file. Returns the (space-free) wrapper path.
// skipPermissions adds --dangerously-skip-permissions so the resumed session
// starts without a permission prompt (on by default; --safe turns it off).
export function writeWrapper(dir, index, claude, session, debug, skipPermissions = true) {
  const file = join(dir, `restore-${index}.cmd`);
  const flags = `--resume ${session.sessionId}${skipPermissions ? " --dangerously-skip-permissions" : ""}`;
  const lines = [
    "@echo off",
    `cd /d "${session.cwd}"`,
    `title ${tabTitle(session)}`,
    `"${claude}" ${flags}`,
  ];
  if (debug) {
    lines.push(
      "if errorlevel 1 (",
      "  echo.",
      "  echo [agent-restore] claude exited with an error above. Directory / session id shown below:",
      `  echo   dir: ${session.cwd}`,
      `  echo   session: ${session.sessionId}`,
      "  pause",
      ")"
    );
  }
  writeFileSync(file, lines.join("\r\n") + "\r\n", "utf8");
  return file;
}

// Write the master .cmd that opens the tabs. `wt` is a Windows App Execution
// Alias in %LOCALAPPDATA%\Microsoft\WindowsApps, which a non-interactive cmd
// may not have on PATH, so we invoke it by full path. If Windows Terminal is
// not present, we fall back to a separate console window per session via
// `start`. Every real path is literal text here, so backslashes survive.
export function writeMaster(dir, wrappers) {
  const file = join(dir, "restore-all.cmd");

  // wt mangles backslash paths, so hand it forward-slash wrapper paths. Windows
  // accepts `/` in paths and it has no escape meaning to wt's parser.
  const fwd = (p) => p.replace(/\\/g, "/");

  // Single wt invocation opening all tabs; `;` separates tab actions.
  const wtTabs = wrappers
    .map((w, i) => {
      const nt = `new-tab --title "${w.title}" cmd /k "${fwd(w.path)}"`;
      return i === 0 ? nt : `; ${nt}`;
    })
    .join(" ");

  // Fallback: one detached console window per session (also forward-slash).
  const startLines = wrappers.map((w) => `start "${w.title}" cmd /k "${fwd(w.path)}"`);

  const body = [
    "@echo off",
    'set "WT=%LOCALAPPDATA%\\Microsoft\\WindowsApps\\wt.exe"',
    'if exist "%WT%" (',
    `  "%WT%" ${wtTabs}`,
    ") else (",
    ...startLines.map((l) => "  " + l),
    ")",
  ].join("\r\n");

  writeFileSync(file, body + "\r\n", "utf8");
  return file;
}

// Open the given sessions, one Windows Terminal tab each, auto-resumed.
// quiet mode (the persistent --pick loop) fires the launcher detached and
// returns immediately, printing nothing, so the picker's screen is untouched.
// Non-quiet (bare `ars`) waits and exits with a message if the launch fails.
function launch(sessions, debug, skipPermissions, quiet = false) {
  const claude = resolveClaude();
  const wrapDir = join(tmpdir(), "agent-restore");
  mkdirSync(wrapDir, { recursive: true });

  const wrappers = sessions.map((s, i) => ({
    path: writeWrapper(wrapDir, i, claude, s, debug, skipPermissions),
    title: tabTitle(s),
  }));

  const master = writeMaster(wrapDir, wrappers);

  const comspec = process.env.ComSpec || "C:\\Windows\\System32\\cmd.exe";
  // Persistent-picker path: fire the launcher fully detached (own process group,
  // no shared console, unref'd) so opening tabs never blocks the loop and never
  // moves the picker's terminal cursor. Best-effort: we do not wait on it.
  if (quiet) {
    const child = spawn(comspec, ["/c", master], {
      stdio: "ignore",
      detached: true,
      windowsHide: true,
    });
    child.on("error", () => {}); // swallow spawn errors; the menu stays up
    child.unref();
    return true;
  }
  console.log(`Reopening ${sessions.length} session(s) in Windows Terminal...`);
  // Clean argv, shell:false: nothing re-parses the master path, and the master
  // itself holds every real path as literal file text.
  const res = spawnSync(comspec, ["/c", master], { stdio: "inherit", shell: false });
  if (res.error || res.status !== 0) {
    console.error(
      "Failed to launch Windows Terminal:",
      res.error ? res.error.message : "exit code " + res.status
    );
    console.error(`You can inspect/run the generated launcher directly:\n  ${master}`);
    process.exit(1);
  }
  return true;
}

// Tree picker: one bullet per directory, expandable to its recent chats. The
// window persists: Enter launches the checked chats via onOpen and the menu
// stays open (opened chats marked) so you can pick more without re-running
// `ars --pick`; Esc/q quits. Returns every chat object opened this run.
async function pick(groups, opts) {
  const view = groups.map((g) => ({
    label: shortTitle(g.cwd),
    sublabel: `${relTime(g.mtimeMs)}  ${g.cwd}${
      g.sessions.length > 1 ? `  (${g.sessions.length} chats)` : ""
    }`,
    sessions: g.sessions.map((s) => ({
      label: s.title || s.sessionId.slice(0, 8),
      sublabel: `${relTime(s.mtimeMs)}  ${s.sessionId.slice(0, 8)}`,
      ref: s,
    })),
  }));
  return treeMultiSelect(view, {
    title: "Reopen which chats?",
    onOpen: (refs) => launch(refs, opts.debug, opts.skipPermissions, /* quiet */ true),
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) return printHelp();

  const config = loadConfig();
  const perDir = opts.perDir != null ? opts.perDir : config.chatsPerDir;

  if (opts.config) {
    console.log(`Settings file: ${CONFIG_PATH}`);
    console.log(`  chatsPerDir: ${config.chatsPerDir}${opts.perDir != null ? ` (overridden to ${opts.perDir} for this run)` : ""}`);
    console.log(`\nEdit that file to change it, e.g. { "chatsPerDir": 5 }`);
    return;
  }

  if (opts.badSince != null) {
    console.error(
      `Could not read --since "${opts.badSince}". Use forms like 12h, 2d, 90m, 1w (a bare number means hours).`
    );
    process.exit(1);
  }

  const groups = scanSessionGroups({ dirLimit: opts.limit, perDir, sinceMs: opts.sinceMs });

  if (groups.length === 0) {
    const window =
      opts.sinceMs === Infinity ? "" : ` active in the last ${formatDuration(opts.sinceMs)}`;
    console.log(`No Claude sessions found${window}. Try --since 7d or --all-time.`);
    return;
  }

  if (opts.list || opts.dryRun) {
    const perm = opts.skipPermissions ? " --dangerously-skip-permissions" : "";
    const total = groups.reduce((n, g) => n + g.sessions.length, 0);
    console.log(`Recent chats (${total} across ${groups.length} director${groups.length === 1 ? "y" : "ies"}):\n`);
    for (const g of groups) {
      console.log(`  ${relTime(g.mtimeMs).padEnd(8)}  ${g.cwd}`);
      for (const s of g.sessions) {
        const title = s.title ? `  ${s.title}` : "";
        console.log(`      ${relTime(s.mtimeMs).padEnd(8)}${title}`);
        console.log(`              claude --resume ${s.sessionId}${perm}`);
      }
    }
    if (opts.dryRun) console.log("\n(dry run: nothing was opened)");
    return;
  }

  if (opts.pick) {
    // pick() launches each Enter via onOpen and keeps the menu open; it returns
    // every chat opened this run once you quit with Esc/q.
    const opened = await pick(groups, opts);
    // The menu drew in the alternate screen and is gone now; leave a one-line
    // record of what was opened on the restored terminal.
    console.log(opened.length ? `Opened ${opened.length} chat(s) in Windows Terminal.` : "Nothing opened.");
    return;
  }

  // Bare `ars`: reopen every recent chat across every recent directory (up to
  // perDir per directory), not just one per directory.
  launch(groups.flatMap((g) => g.sessions), opts.debug, opts.skipPermissions);
}

// Run as a CLI unless imported by a test. A full-path compare of
// import.meta.url against process.argv[1] is unreliable: `npm install -g .`
// symlinks the global package back to this source, so the two paths differ and
// main() would silently never run. Instead we detect by entry-file basename:
// when node is launched with cli.mjs as the entry (directly or via the npm
// shim), run; when a test imports this module, its own file is the entry, so
// we skip. AGENT_RESTORE_NO_MAIN lets a test force-skip if ever needed.
function isMain() {
  if (process.env.AGENT_RESTORE_NO_MAIN) return false;
  const entry = process.argv[1];
  if (!entry) return false;
  return /(^|[\\/])cli\.mjs$/i.test(entry);
}

if (isMain()) {
  main().catch((e) => {
    console.error("claude-resume error:", e.message);
    process.exit(1);
  });
}
