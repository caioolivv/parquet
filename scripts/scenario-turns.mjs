// SPDX-License-Identifier: GPL-3.0-or-later
// Whose turn it is among the serial scenarios: sessions start together, but a
// scenario runs only while no session starts and no other scenario runs.
//
// Each scenario holds one connection to a Unix socket. It writes "start",
// waits for "go", starts its session, writes "alone", waits for "go", and runs.
// Closing the connection ends its turn, so a scenario that dies ends it too.
//
// Scenarios whose session is up go before new starts. The starts asked for
// meanwhile pile up, and then run together.

import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

// `limit` bounds the sessions starting at once, and so those up at once.
export async function serveTurns(limit) {
  const dir = mkdtempSync(join(tmpdir(), "sc-turns-"));
  const path = join(dir, "sock");
  // Connection -> "wants start" | "starting" | "wants alone" | "alone".
  const states = new Map();
  const having = (state) => [...states].filter(([, s]) => s === state).map(([c]) => c);
  const grant = (conn, state) => {
    states.set(conn, state);
    conn.write("go\n");
  };

  function next() {
    if (having("alone").length > 0) return;
    const ready = having("wants alone");
    const starting = having("starting").length;
    if (ready.length > 0) {
      if (starting === 0) grant(ready[0], "alone");
      return;
    }
    for (const conn of having("wants start").slice(0, limit - starting)) grant(conn, "starting");
  }

  const server = createServer((conn) => {
    conn.setEncoding("utf8");
    conn.on("data", (text) => {
      for (const line of text.split("\n").filter(Boolean)) states.set(conn, `wants ${line}`);
      next();
    });
    conn.on("error", () => conn.destroy());
    conn.on("close", () => {
      states.delete(conn);
      next();
    });
  });
  await new Promise((ok, fail) => server.once("error", fail).listen(path, ok));
  return {
    path,
    close() {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
