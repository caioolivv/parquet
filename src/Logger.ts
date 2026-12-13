// SPDX-License-Identifier: GPL-3.0-or-later

import GLib from "gi://GLib";

export type LogLevel = "error" | "warn" | "info" | "debug";

const LEVEL_RANK: Record<LogLevel, number> = {
  error: 0,
  warn: 1,
  info: 2,
  debug: 3,
};

const DEFAULT_LEVEL: LogLevel = "info";

// Level requested via GNOME_TILING_LOG_LEVEL, or null when unset. Read once,
// at module load.
function resolveEnvLevel(): LogLevel | null {
  const env = GLib.getenv("GNOME_TILING_LOG_LEVEL");
  if (!env) return null;

  const normalized = env.toLowerCase() as LogLevel;
  if (Object.hasOwn(LEVEL_RANK, normalized)) {
    return normalized;
  }

  // Don't fail silently: a typo here is otherwise indistinguishable from the
  // variable having no effect at all.
  console.warn(
    `[gnome-tiling][Logger] ignoring GNOME_TILING_LOG_LEVEL="${env}": ` +
      `expected one of ${Object.keys(LEVEL_RANK).join(", ")}`,
  );
  return null;
}

// When set, the env var pins the level for the whole session. It is the
// debugging escape hatch, so setLogLevel() must not be able to clobber it —
// Settings calls that from the log-level GSettings key on every enable(),
// which used to silently reset the level to "info" and made the variable
// dead on arrival.
const envLevel = resolveEnvLevel();

let currentLevel: LogLevel = envLevel ?? DEFAULT_LEVEL;

export function setLogLevel(level: LogLevel): void {
  if (envLevel !== null) return;
  currentLevel = level;
}

export function isLogLevelPinnedByEnv(): boolean {
  return envLevel !== null;
}

export function getLogLevel(): LogLevel {
  return currentLevel;
}

export class Logger {
  private readonly prefix: string;

  constructor(subsystem: string) {
    this.prefix = `[gnome-tiling][${subsystem}]`;
  }

  // For a caller on a hot path, to skip building what debug() would only
  // throw away: its arguments are evaluated whatever the level (PR-67).
  get debugEnabled(): boolean {
    return LEVEL_RANK.debug <= LEVEL_RANK[currentLevel];
  }

  error(msg: string, ...args: unknown[]): void {
    if (LEVEL_RANK.error <= LEVEL_RANK[currentLevel]) {
      console.error(`${this.prefix} ${msg}`, ...args);
    }
  }

  warn(msg: string, ...args: unknown[]): void {
    if (LEVEL_RANK.warn <= LEVEL_RANK[currentLevel]) {
      console.warn(`${this.prefix} ${msg}`, ...args);
    }
  }

  info(msg: string, ...args: unknown[]): void {
    if (LEVEL_RANK.info <= LEVEL_RANK[currentLevel]) {
      console.log(`${this.prefix} ${msg}`, ...args);
    }
  }

  debug(msg: string, ...args: unknown[]): void {
    if (LEVEL_RANK.debug <= LEVEL_RANK[currentLevel]) {
      console.debug(`${this.prefix} ${msg}`, ...args);
    }
  }
}