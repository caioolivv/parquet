// SPDX-License-Identifier: GPL-3.0-or-later

// The harness's end of `test-session.sh bridge` (PR-69): Shell Eval over one
// kept-open connection, instead of a script and two gdbus processes per read.
// See scripts/eval-bridge.js for the protocol and for what it checks.
//
// A bridge that dies fails every call, with what it said; nothing falls back to
// another way of reaching the shell.

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createInterface } from "node:readline";

export type EvalReply = { ok: boolean; text: string };

// Longer than the bridge's own D-Bus timeout, so that one is what is reported.
const REQUEST_TIMEOUT_MS = 20000;
const START_TIMEOUT_MS = 15000;

type Waiter = { resolve: (r: EvalReply) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

export class EvalBridge {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly waiting = new Map<number, Waiter>();
  private readonly ready: Promise<void>;
  private readonly exited: Promise<void>;
  private serial = 0;
  private dead: Error | null = null;

  private constructor(script: string, dir: string) {
    const child = spawn(script, ["bridge", dir], { stdio: ["pipe", "pipe", "pipe"] });
    this.child = child;
    let stderr = "";
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    // A write to a bridge that has gone is reported by its exit, below.
    child.stdin.on("error", () => {});
    let isReady: () => void = () => {};
    let notReady: (e: Error) => void = () => {};
    this.ready = new Promise((resolve, reject) => {
      isReady = resolve;
      notReady = reject;
    });
    createInterface({ input: child.stdout }).on("line", (line) => {
      let m: "ready" | { id: number; ok?: boolean; text?: string; error?: string };
      try {
        m = JSON.parse(line) as typeof m;
      } catch {
        // Out of step with the protocol: end it, which fails every call.
        stderr += `\nnot a reply: ${line}`;
        child.kill("SIGKILL");
        return;
      }
      if (m === "ready") {
        isReady();
        return;
      }
      const w = this.waiting.get(m.id);
      if (!w) return;
      this.waiting.delete(m.id);
      clearTimeout(w.timer);
      if (m.error !== undefined) w.reject(new Error(`Eval call failed: ${m.error}`));
      else w.resolve({ ok: m.ok === true, text: m.text ?? "" });
    });
    this.exited = new Promise((resolve) => {
      const gone = (why: string): void => {
        this.dead ??= new Error(`eval bridge ${why}: ${stderr.trim()}`);
        notReady(this.dead);
        for (const w of this.waiting.values()) {
          clearTimeout(w.timer);
          w.reject(this.dead);
        }
        this.waiting.clear();
        resolve();
      };
      child.on("error", (e) => gone(`did not run (${e.message})`));
      child.on("close", (code, signal) => gone(`exited (${signal ?? code})`));
    });
  }

  static async open(script: string, dir: string): Promise<EvalBridge> {
    const bridge = new EvalBridge(script, dir);
    const timer = setTimeout(() => bridge.child.kill("SIGKILL"), START_TIMEOUT_MS);
    try {
      await bridge.ready;
    } finally {
      clearTimeout(timer);
    }
    return bridge;
  }

  eval(code: string): Promise<EvalReply> {
    if (this.dead) return Promise.reject(this.dead);
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error("eval bridge did not answer"));
      }, REQUEST_TIMEOUT_MS);
      this.waiting.set(id, { resolve, reject, timer });
      this.child.stdin.write(JSON.stringify({ id, code }) + "\n");
    });
  }

  // Ends its input, at which it exits.
  async close(): Promise<void> {
    this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill("SIGKILL"), 2000);
    await this.exited;
    clearTimeout(timer);
  }
}
