// SPDX-License-Identifier: GPL-3.0-or-later

// The program that asks what to do with a picked window, in a process of its
// own: GTK cannot be loaded into the shell's.

import Gio from "gi://Gio";

import { Extension } from "resource:///org/gnome/shell/extensions/extension.js";

import { Logger } from "../model/Logger.js";
import type { MetaWindow } from "../model/types.js";
import type { RuleRequest } from "../model/WindowChoice.js";

export class RuleWindowProcess {
  private readonly log = new Logger("RulePicker");
  private readonly cancellable = new Gio.Cancellable();
  private process: Gio.Subprocess | null = null;
  // Stops watching the target, whose window is not otherwise kept.
  private unwatch: (() => void) | null = null;

  // `done` is given what the program printed, unless close() came first. The
  // program is closed with the window it asks about.
  constructor(request: RuleRequest, target: MetaWindow, done: (reply: string) => void) {
    const extension = Extension.lookupByURL(import.meta.url)!;
    const path = (name: string): string => extension.dir.resolve_relative_path(name).get_path()!;
    try {
      this.process = Gio.Subprocess.new(
        ["gjs", "-m", path("ruleWindow.js")],
        Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE,
      );
    } catch (e) {
      this.log.warn("could not start the rule window: %s", String(e));
      return;
    }
    const unmanagedId = target.connect("unmanaged", () => this.close());
    this.unwatch = (): void => target.disconnect(unmanagedId);
    const input = { ...request, domain: extension.uuid, localeDir: path("locale") };
    this.process.communicate_utf8_async(`${JSON.stringify(input)}\n`, this.cancellable, (process, result) => {
      if (this.cancellable.is_cancelled()) return;
      try {
        const [, reply] = process!.communicate_utf8_finish(result);
        const failed = !process!.get_successful();
        this.close();
        if (failed) this.log.warn("the rule window ended in an error");
        else done(reply ?? "");
      } catch (e) {
        this.close();
        this.log.warn("the rule window failed: %s", String(e));
      }
    });
  }

  // Ends the program, if it is still running. Safe at any time.
  close(): void {
    const process = this.process;
    if (process === null) return;
    this.process = null;
    this.cancellable.cancel();
    process.force_exit();
    this.unwatch?.();
    this.unwatch = null;
  }
}
