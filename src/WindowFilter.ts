import { Logger } from "./Logger.js";
import type { Settings } from "./Settings.js";
import type { MetaWindow } from "./types.js";

const BUILTIN_PATTERNS: RegExp[] = [
  /^xdg-desktop-portal/i,
];

export class WindowFilter {
  private readonly log = new Logger("WindowFilter");
  private readonly settings: Settings | undefined;

  constructor(settings?: Settings) {
    this.settings = settings;
  }

  shouldTile(window: MetaWindow): boolean {
    // On Wayland, app_id is the canonical identifier; wm_class is X11-only.
    const appId =
      typeof window.get_sandboxed_app_id === "function"
        ? window.get_sandboxed_app_id()
        : null;
    const wmClass =
      typeof window.get_wm_class === "function" ? window.get_wm_class() : null;

    const identifiers = [appId, wmClass].filter((id): id is string => id !== null && id !== "");

    if (identifiers.length === 0) return true;

    for (const id of identifiers) {
      for (const pattern of BUILTIN_PATTERNS) {
        if (pattern.test(id)) {
          this.log.debug("builtin blacklist match: %s", id);
          return false;
        }
      }
    }

    for (const raw of this.settings?.blacklist ?? []) {
      let re: RegExp;
      try {
        re = new RegExp(raw, "i");
      } catch {
        this.log.warn("invalid blacklist regex: %s", raw);
        continue;
      }
      for (const id of identifiers) {
        if (re.test(id)) {
          this.log.debug("user blacklist match '%s': %s", raw, id);
          return false;
        }
      }
    }

    return true;
  }
}
