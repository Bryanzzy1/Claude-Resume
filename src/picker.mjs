// An arrow-key, colored multi-select picker in the style of Claude Code's
// interactive menus. Up/Down (or k/j) move, Space toggles, A toggles all,
// Enter confirms, Esc/q/Ctrl-C cancels. Falls back to a numbered prompt when
// the terminal is not a TTY (e.g. piped input).

const C = {
  reset: "\x1b[0m",
  dim: "\x1b[2m",
  cyan: "\x1b[36m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  bold: "\x1b[1m",
  invert: "\x1b[7m",
};

// Visible length of a string, ignoring ANSI color escapes.
export function visibleLen(s) {
  return s.replace(/\x1b\[[0-9;]*m/g, "").length;
}

// Truncate a string to maxVisible columns without cutting an ANSI escape,
// appending a reset so color never bleeds. Lines are truncated (not wrapped)
// so each logical line stays exactly one physical row, which keeps the
// cursor-up redraw count correct.
export function truncateVisible(s, maxVisible) {
  if (maxVisible <= 0) return "";
  let out = "";
  let vis = 0;
  for (let i = 0; i < s.length; ) {
    if (s[i] === "\x1b") {
      const m = /^\x1b\[[0-9;]*m/.exec(s.slice(i));
      if (m) {
        out += m[0];
        i += m[0].length;
        continue;
      }
    }
    if (vis >= maxVisible) return out + C.reset;
    out += s[i];
    vis++;
    i++;
  }
  return out;
}

// Stable identity for a visible tree row, so the highlight can follow the same
// logical row across an expand/collapse that shifts every index below it.
export function rowKey(r) {
  return r.kind === "group" ? `g${r.gi}` : `c${r.gi}.${r.ci}`;
}

// Index of the row with `key` in the new visible list; if that row is gone
// (its group just collapsed), land on that group instead, else clamp to 0.
export function indexOfRow(visible, key, fallbackGi) {
  const exact = visible.findIndex((r) => rowKey(r) === key);
  if (exact >= 0) return exact;
  const group = visible.findIndex((r) => r.kind === "group" && r.gi === fallbackGi);
  return group >= 0 ? group : 0;
}

// items: [{ label, sublabel }]. Returns an array of selected indices, or [] if
// cancelled. preselect controls whether rows start checked (default false).
export async function multiSelect(items, { title = "Select sessions", preselect = false } = {}) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    return numberedFallback(items, title);
  }

  const selected = items.map(() => preselect);
  let cursor = 0;

  const { stdin, stdout } = process;
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");

  let rendered = 0;
  const render = () => {
    // Cap line width to the terminal so nothing wraps to a second physical row
    // (wrapping would desync the cursor-up count and stack the header).
    const width = (stdout.columns || 80) - 1;

    if (rendered > 0) stdout.write(`\x1b[${rendered}A`); // move to the first row
    const lines = [];
    lines.push(`${C.bold}${title}${C.reset}  ${C.dim}(Space select, A all, Enter open, Esc cancel)${C.reset}`);
    items.forEach((it, i) => {
      const isCursor = i === cursor;
      const box = selected[i] ? `${C.green}◉${C.reset}` : `${C.dim}◯${C.reset}`;
      const pointer = isCursor ? `${C.cyan}❯${C.reset}` : " ";
      const label = isCursor ? `${C.cyan}${it.label}${C.reset}` : it.label;
      const sub = it.sublabel ? `  ${C.dim}${it.sublabel}${C.reset}` : "";
      lines.push(`${pointer} ${box} ${label}${sub}`);
    });
    // Clear each line, truncate to one physical row, and clear anything below.
    const body = lines.map((l) => `\r\x1b[2K${truncateVisible(l, width)}`).join("\n");
    stdout.write(body + "\x1b[0J");
    rendered = lines.length - 1; // rows below the first line we can move back up
  };

  render();

  return new Promise((resolve) => {
    const cleanup = () => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener("data", onData);
    };

    const onData = (key) => {
      // Ctrl-C or Esc or q cancels.
      if (key === "\x03" || key === "\x1b" || key === "q") {
        cleanup();
        resolve([]);
        return;
      }
      // Enter confirms. If nothing is checked, open just the cursor's row, so
      // "arrow to a session and press Enter" opens only that one.
      if (key === "\r" || key === "\n") {
        cleanup();
        const checked = items.map((_, i) => i).filter((i) => selected[i]);
        resolve(checked.length > 0 ? checked : [cursor]);
        return;
      }
      // Space toggles current row.
      if (key === " ") {
        selected[cursor] = !selected[cursor];
        render();
        return;
      }
      // A toggles all on/off.
      if (key === "a" || key === "A") {
        const allOn = selected.every(Boolean);
        selected.fill(!allOn);
        render();
        return;
      }
      // Arrow keys arrive as escape sequences; also accept k/j.
      if (key === "\x1b[A" || key === "k") {
        cursor = (cursor - 1 + items.length) % items.length;
        render();
        return;
      }
      if (key === "\x1b[B" || key === "j") {
        cursor = (cursor + 1) % items.length;
        render();
        return;
      }
    };

    stdin.on("data", onData);
  });
}

// Non-TTY fallback: print a numbered list and read one line of choices.
async function numberedFallback(items, title) {
  console.log(`${title}:\n`);
  items.forEach((it, i) => {
    console.log(`  [${i + 1}] ${it.label}${it.sublabel ? "  " + it.sublabel : ""}`);
  });
  console.log("\nEnter numbers to reopen (e.g. 1 3 4), 'a' for all, or Enter to cancel.");

  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question("> ")).trim();
  rl.close();

  if (answer === "" || answer.toLowerCase() === "q") return [];
  if (answer.toLowerCase() === "a") return items.map((_, i) => i);

  const chosen = [];
  for (const tok of answer.split(/[\s,]+/).filter(Boolean)) {
    const n = parseInt(tok, 10);
    if (n >= 1 && n <= items.length) chosen.push(n - 1);
  }
  return [...new Set(chosen)];
}

// A two-level tree picker. groups: [{ label, sublabel, sessions: [{ label,
// sublabel, ref }] }]. Each project is a top-level bullet; Space on it expands
// to reveal its chats as indented bullets, and Space on a chat toggles it.
//
// Without onOpen: returns the chosen chats' `ref` values on Enter (the classic
// one-shot pick). With onOpen: the window PERSISTS. Enter calls onOpen(refs) to
// launch them, marks those chats as opened (a dim ✓), and redraws the same menu
// so you can open more without re-running; Esc/q quits and returns every ref
// opened this session. Falls back to a numbered prompt when not a TTY.
export async function treeMultiSelect(groups, { title = "Reopen which chats?", onOpen = null } = {}) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    return treeFallback(groups, title, onOpen);
  }

  // Projects start collapsed so the menu opens compact: just the directory
  // rows, nothing indented until you expand one with Space/Right.
  const expanded = groups.map(() => false);
  const selected = groups.map((g) => g.sessions.map(() => false));
  const launched = new Set(); // sessionIds already opened this run (loop mode)
  const openedRefs = []; // every ref opened this run, returned on quit
  let cursor = 0;

  // The flat list of currently visible rows, recomputed as projects expand.
  const rows = () => {
    const out = [];
    groups.forEach((g, gi) => {
      out.push({ kind: "group", gi });
      if (expanded[gi]) g.sessions.forEach((_, ci) => out.push({ kind: "child", gi, ci }));
    });
    return out;
  };

  const groupBox = (gi) => {
    const flags = selected[gi];
    if (flags.length && flags.every(Boolean)) return `${C.green}◉${C.reset}`;
    if (flags.some(Boolean)) return `${C.yellow}◐${C.reset}`;
    // Nothing selected now, but if every chat in this folder was opened this run
    // show a dim check so a fully-reopened folder reads at a glance.
    const sess = groups[gi].sessions;
    if (sess.length && sess.every((s) => launched.has(s.ref.sessionId))) return `${C.dim}✓${C.reset}`;
    return `${C.dim}◯${C.reset}`;
  };

  const { stdin, stdout } = process;
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");
  // Draw into the alternate screen buffer so the menu owns the screen: every
  // frame homes the cursor and repaints from the top, so nothing that moves the
  // cursor between frames (a launched child process, a resize) can leave a
  // stacked or half-overwritten copy behind. Hide the cursor while we draw.
  stdout.write("\x1b[?1049h\x1b[?25l");

  // Restore the screen exactly once, whether we exit cleanly or the process dies
  // mid-menu (an unhandled error): without this the terminal would be stranded
  // in the alternate buffer with the cursor hidden.
  let restored = false;
  const restoreScreen = () => {
    if (restored) return;
    restored = true;
    stdout.write("\x1b[?25h\x1b[?1049l");
  };
  process.once("exit", restoreScreen);

  const render = () => {
    const visible = rows();
    if (cursor >= visible.length) cursor = Math.max(0, visible.length - 1);
    // Cap line width to the terminal so nothing wraps to a second physical row.
    const width = (stdout.columns || 80) - 1;
    const lines = [];
    const quitWord = onOpen ? "Esc quit" : "Esc cancel";
    lines.push(
      `${C.bold}${title}${C.reset}  ${C.dim}(Space expand/select, A all, Enter open, ${quitWord})${C.reset}`
    );
    visible.forEach((row, i) => {
      const isCursor = i === cursor;
      const pointer = isCursor ? `${C.cyan}❯${C.reset}` : " ";
      if (row.kind === "group") {
        const g = groups[row.gi];
        const caret = expanded[row.gi] ? "▾" : "▸";
        const label = isCursor ? `${C.cyan}${g.label}${C.reset}` : `${C.bold}${g.label}${C.reset}`;
        const sub = g.sublabel ? `  ${C.dim}${g.sublabel}${C.reset}` : "";
        lines.push(`${pointer} ${caret} ${groupBox(row.gi)} ${label}${sub}`);
      } else {
        const s = groups[row.gi].sessions[row.ci];
        const opened = launched.has(s.ref.sessionId);
        const box = selected[row.gi][row.ci]
          ? `${C.green}◉${C.reset}`
          : opened
            ? `${C.dim}✓${C.reset}`
            : `${C.dim}◯${C.reset}`;
        const label = isCursor ? `${C.cyan}${s.label}${C.reset}` : s.label;
        const sub = s.sublabel ? `  ${C.dim}${s.sublabel}${C.reset}` : "";
        lines.push(`    ${pointer} ${box} ${label}${sub}`);
      }
    });
    // Home, clear each line, truncate to one physical row, clear anything below.
    // Absolute positioning (\x1b[H) means we never depend on where the cursor
    // was left, so an external cursor move cannot ghost a partial frame.
    const body = lines.map((l) => `\x1b[2K${truncateVisible(l, width)}`).join("\r\n");
    stdout.write("\x1b[H" + body + "\x1b[0J");
  };

  render();

  // Repaint on resize: the new width changes truncation, and the alternate
  // buffer needs a fresh home-and-clear frame at the new size.
  const onResize = () => render();
  stdout.on("resize", onResize);

  return new Promise((resolve) => {
    const cleanup = () => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener("data", onData);
      stdout.removeListener("resize", onResize);
      process.removeListener("exit", restoreScreen);
      // Restore the cursor and leave the alternate screen; the original terminal
      // contents (prompt, scrollback) come back exactly as they were.
      restoreScreen();
    };

    // Flatten every checked chat's ref, in project then chat order.
    const checkedRefs = () => {
      const refs = [];
      groups.forEach((g, gi) =>
        g.sessions.forEach((s, ci) => selected[gi][ci] && refs.push(s.ref))
      );
      return refs;
    };

    const onData = async (key) => {
      if (key === "\x03" || key === "\x1b" || key === "q") {
        cleanup();
        resolve(onOpen ? openedRefs : []);
        return;
      }
      const visible = rows();
      const row = visible[cursor];

      // Enter opens every checked chat. If none are checked, open what the
      // cursor points at: a chat opens itself, a project opens all its chats.
      if (key === "\r" || key === "\n") {
        let refs = checkedRefs();
        if (refs.length === 0 && row) {
          if (row.kind === "child") {
            refs = [groups[row.gi].sessions[row.ci].ref];
          } else {
            // Open the group's chats, but skip any already opened this run so a
            // second Enter on the folder does not relaunch the same tabs.
            refs = groups[row.gi].sessions
              .filter((s) => onOpen === null || !launched.has(s.ref.sessionId))
              .map((s) => s.ref);
          }
        }
        // Classic one-shot: resolve the picks and let the caller launch.
        if (!onOpen) {
          cleanup();
          resolve(refs);
          return;
        }
        // Persistent mode: launch quietly and redraw the SAME menu in place,
        // marking the opened chats. onOpen must not write to stdout: any output
        // would push the menu down and leave a duplicate copy behind. Because
        // nothing prints, the cursor stays put and render() overwrites the
        // existing menu in place (the ✓ marks are the only visible change).
        if (refs.length === 0) return;
        // Tally only chats not already opened this run, so openedRefs stays unique.
        const fresh = refs.filter((r) => !launched.has(r.sessionId));
        refs.forEach((r) => launched.add(r.sessionId));
        openedRefs.push(...fresh);
        groups.forEach((g, gi) =>
          g.sessions.forEach((s, ci) => {
            if (launched.has(s.ref.sessionId)) selected[gi][ci] = false;
          })
        );
        await onOpen(refs);
        render();
        return;
      }
      // Space: on a project, expand/collapse; on a chat, toggle its selection.
      if (key === " ") {
        if (row.kind === "group") {
          expanded[row.gi] = !expanded[row.gi];
          cursor = indexOfRow(rows(), rowKey(row), row.gi); // stay on this group
        } else {
          selected[row.gi][row.ci] = !selected[row.gi][row.ci];
        }
        render();
        return;
      }
      // A toggles every chat on or off, expanding all so the state is visible.
      if (key === "a" || key === "A") {
        const allOn = selected.every((g) => g.every(Boolean));
        selected.forEach((g) => g.fill(!allOn));
        if (!allOn) expanded.fill(true); // expanding all shifts every row down
        cursor = indexOfRow(rows(), rowKey(row), row.gi); // don't let the highlight jump
        render();
        return;
      }
      // Right/l expands a project, Left/h collapses it.
      if ((key === "\x1b[C" || key === "l") && row.kind === "group") {
        expanded[row.gi] = true;
        render();
        return;
      }
      if ((key === "\x1b[D" || key === "h") && row.kind === "group") {
        expanded[row.gi] = false;
        render();
        return;
      }
      if (key === "\x1b[A" || key === "k") {
        cursor = (cursor - 1 + visible.length) % visible.length;
        render();
        return;
      }
      if (key === "\x1b[B" || key === "j") {
        cursor = (cursor + 1) % visible.length;
        render();
        return;
      }
    };

    stdin.on("data", onData);
  });
}

// Non-TTY fallback for the tree: print projects with their chats numbered
// sequentially, read one line of choices, return the chosen refs.
async function treeFallback(groups, title, onOpen = null) {
  console.log(`${title}\n`);
  const refs = [];
  groups.forEach((g) => {
    console.log(`  ${g.label}${g.sublabel ? "  " + g.sublabel : ""}`);
    g.sessions.forEach((s) => {
      refs.push(s.ref);
      console.log(`    [${refs.length}] ${s.label}${s.sublabel ? "  " + s.sublabel : ""}`);
    });
  });
  console.log("\nEnter numbers to reopen (e.g. 1 3 4), 'a' for all, or Enter to cancel.");

  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question("> ")).trim();
  rl.close();

  let picked;
  if (answer === "" || answer.toLowerCase() === "q") picked = [];
  else if (answer.toLowerCase() === "a") picked = refs.slice();
  else {
    const chosen = new Set();
    for (const tok of answer.split(/[\s,]+/).filter(Boolean)) {
      const n = parseInt(tok, 10);
      if (n >= 1 && n <= refs.length) chosen.add(n - 1);
    }
    picked = [...chosen].map((i) => refs[i]);
  }
  // Non-TTY can't loop interactively; in persistent mode just launch once.
  if (onOpen && picked.length) await onOpen(picked);
  return picked;
}
