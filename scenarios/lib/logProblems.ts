// SPDX-License-Identifier: GPL-3.0-or-later

// Finds the extension's warnings and errors in a session log. Pure (no
// gi://, no node:fs), so it is unit-tested under `npm test`.
//
// A problem is a message whose first line is a warning or error (`GNOME Shell-WARNING/CRITICAL`,
// `JS ERROR`, `JS WARNING`, `Gjs-CRITICAL`, `Gjs-WARNING`) that carries the
// `[gnome-tiling]` prefix or names the extension's UUID anywhere in it. GJS
// logs an uncaught exception as one message over several lines, the error
// first and then the stack, and an exception thrown from one of the
// extension's signal handlers or GLib callbacks names the extension only in
// the stack: so the whole message is read, not its first line.
// The shell's own complaints about the sandbox (no logind, ...) are not ours
// and are not matched.

// Logged at every start in the sandbox, whose GNOME_TILING_LOG_LEVEL outranks
// the log-level key (see Settings): expected, so always allowed.
export const ALWAYS_ALLOWED: readonly RegExp[] = [/log-level setting \(\w+\) ignored/];

const GJS_PROBLEM = /JS ERROR|JS WARNING|Gjs-CRITICAL|Gjs-WARNING/;
const SHELL_PROBLEM = /GNOME Shell-(WARNING|CRITICAL)/;
// The first line of a log record: "(gnome-shell:2): ...", "** Message: ...",
// "libmutter-Message: ...".
const NEW_RECORD = [/^\([^\s():]+:\d+\):/, /^\*\* [A-Z]\w*:/, /^[\w.-]+-(Message|DEBUG|INFO|WARNING|CRITICAL)\b/];

// Groups the log into messages: each record's first line with the lines that
// continue it. A blank line ends a message, except before "Stack trace:":
// console.error (the shell's logError) writes the error, a blank line, then
// the stack. Lines after a blank that start no record (other processes'
// output) form a message of their own.
export function logMessages(lines: readonly string[]): string[][] {
  const messages: string[][] = [];
  let current: string[] | null = null;
  let afterBlank = false;
  for (const line of lines) {
    if (line.trim() === "") {
      afterBlank = true;
      continue;
    }
    if (current !== null && line.startsWith("Stack trace:")) {
      current.push(line);
    } else if (current === null || afterBlank || NEW_RECORD.some((re) => re.test(line))) {
      current = [line];
      messages.push(current);
    } else {
      current.push(line);
    }
    afterBlank = false;
  }
  return messages;
}

// The extension's warnings and errors in `lines`, one entry per message (its
// lines joined), except those matching `allow` or ALWAYS_ALLOWED.
export function findProblems(lines: readonly string[], uuid: string, allow: readonly RegExp[] = []): string[] {
  const allowed = [...ALWAYS_ALLOWED, ...allow];
  return logMessages(lines)
    .filter((m) => SHELL_PROBLEM.test(m[0]) || GJS_PROBLEM.test(m[0]))
    .map((m) => m.join("\n"))
    .filter((m) => (m.includes("[gnome-tiling]") || m.includes(uuid)) && !allowed.some((re) => re.test(m)));
}
