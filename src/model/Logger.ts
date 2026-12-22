// SPDX-License-Identifier: GPL-3.0-or-later

// Shared logging for all layers, with a single session-wide level and
// subsystem prefixes. Even the pure model can log without importing GLib.

export type LogLevel = "error" | "warn" | "info" | "debug";

const LEVEL_RANK: Record<LogLevel, number> = {
  error: 0,
  warn: 1,
  info: 2,
  debug: 3,
};

const DEFAULT_LEVEL: LogLevel = "info";

// The level PARQUET_LOG_LEVEL asks for, or null when it is unset.
function parseEnvLevel(env: string | null): LogLevel | null {
  if (!env) return null;

  const normalized = env.toLowerCase() as LogLevel;
  if (Object.hasOwn(LEVEL_RANK, normalized)) {
    return normalized;
  }

  // Don't fail silently: a typo here is otherwise indistinguishable from the
  // variable having no effect at all.
  console.warn(
    `[parquet][Logger] ignoring PARQUET_LOG_LEVEL="${env}": ` +
      `expected one of ${Object.keys(LEVEL_RANK).join(", ")}`,
  );
  return null;
}

// When set, the env var pins the level for the whole session. It is the
// debugging escape hatch, so setLogLevel(), which Settings calls from the
// log-level key, must not be able to change it.
let envLevel: LogLevel | null = null;

let currentLevel: LogLevel = DEFAULT_LEVEL;

// Called with PARQUET_LOG_LEVEL's value at enable, before anything logs:
// reading the environment takes GLib, which this module does without so the
// unit-tested modules can log.
export function pinLogLevel(env: string | null): void {
  envLevel = parseEnvLevel(env);
  if (envLevel !== null) currentLevel = envLevel;
}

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
    this.prefix = `[parquet][${subsystem}]`;
  }

  // For a caller on a hot path, to skip building what debug() would only
  // throw away: its arguments are evaluated whatever the level.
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
