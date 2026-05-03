import GLib from "gi://GLib";

export type LogLevel = "error" | "warn" | "info" | "debug";

const LEVEL_RANK: Record<LogLevel, number> = {
    error: 0,
    warn: 1,
    info: 2,
    debug: 3,
};

const DEFAULT_LEVEL: LogLevel = "info";

function resolveInitialLevel(): LogLevel {
    const env = GLib.getenv("GNOME_TILING_LOG_LEVEL");
    if (env) {
        const normalized = env.toLowerCase() as LogLevel;
        if (normalized in LEVEL_RANK) {
            return normalized;
        }
    }
    return DEFAULT_LEVEL;
}

let currentLevel: LogLevel = resolveInitialLevel();

export function setLogLevel(level: LogLevel): void {
    currentLevel = level;
}

export function getLogLevel(): LogLevel {
    return currentLevel;
}

export class Logger {
    private readonly prefix: string;

    constructor(subsystem: string) {
        this.prefix = `[gnome-tiling][${subsystem}]`;
    }

    error(msg: string, ...args: unknown[]): void {
        if (LEVEL_RANK.error <= LEVEL_RANK[currentLevel]) {
            console.error(this.prefix, msg, ...args);
        }
    }

    warn(msg: string, ...args: unknown[]): void {
        if (LEVEL_RANK.warn <= LEVEL_RANK[currentLevel]) {
            console.warn(this.prefix, msg, ...args);
        }
    }

    info(msg: string, ...args: unknown[]): void {
        if (LEVEL_RANK.info <= LEVEL_RANK[currentLevel]) {
            console.log(this.prefix, msg, ...args);
        }
    }

    debug(msg: string, ...args: unknown[]): void {
        if (LEVEL_RANK.debug <= LEVEL_RANK[currentLevel]) {
            console.log(this.prefix, msg, ...args);
        }
    }
}