// SPDX-License-Identifier: GPL-3.0-or-later

// A serial scenario's side of scripts/scenario-turns.mjs. Without the runner
// (SCENARIO_TURNS unset: the parallel group, or a file run by hand) every
// wait returns at once.

import { connect, type Socket } from "node:net";

export class Turn {
  private constructor(private readonly conn: Socket | null) {}

  // Resolves when this scenario may start its session.
  static async toStart(): Promise<Turn> {
    const path = process.env.SCENARIO_TURNS;
    const turn = new Turn(path ? connect(path) : null);
    await turn.ask("start");
    return turn;
  }

  // Resolves when every session is up and no other scenario is running.
  alone(): Promise<void> {
    return this.ask("alone");
  }

  end(): void {
    this.conn?.destroy();
  }

  private ask(what: string): Promise<void> {
    const conn = this.conn;
    if (!conn) return Promise.resolve();
    return new Promise((ok, fail) => {
      const gone = (): void => fail(new Error(`no turn to ${what}: the runner's socket closed`));
      conn.once("error", fail);
      conn.once("close", gone);
      conn.once("data", () => {
        conn.off("error", fail);
        conn.off("close", gone);
        ok();
      });
      conn.write(`${what}\n`);
    });
  }
}
