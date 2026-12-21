// SPDX-License-Identifier: GPL-3.0-or-later

// The size each app picks for its windows, remembered between
// sessions. A pre-sized window never shows the size its app would have picked
// (Wayland has no way to ask), and floating a window uses it, so an app is
// pre-sized only once that size is known. Free of gi:// imports: SpawnPresize
// reads and writes the file.

export interface Size {
  width: number;
  height: number;
}

interface Entry {
  size: Size;
  // The app opens dialogs that name their parent only after their first
  // configure, when they cannot be told from its other windows.
  lateDialogs: boolean;
}

// More apps than anyone uses; keeps the file from growing for good.
export const MAX_APPS = 200;

// Games pick their resolution from the window they are given, and gamescope
// runs them in a window of its own: left to open as they like.
export function isGame(identifiers: readonly string[]): boolean {
  return identifiers.some((id) => /^(steam_app_.*|gamescope)$/i.test(id));
}

function isLength(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

export class AppSizes {
  // The least recently used app first.
  private readonly apps = new Map<string, Entry>();

  sizeOf(app: string): Size | null {
    const entry = this.apps.get(app);
    if (!entry) return null;
    this.put(app, entry);
    return { ...entry.size };
  }

  // Returns whether it changed anything worth saving.
  learn(app: string, size: Size): boolean {
    if (app === "" || !isLength(size.width) || !isLength(size.height)) return false;
    const had = this.apps.get(app);
    this.put(app, {
      size: { width: size.width, height: size.height },
      lateDialogs: had?.lateDialogs ?? false,
    });
    return had?.size.width !== size.width || had.size.height !== size.height;
  }

  opensLateDialogs(app: string): boolean {
    return this.apps.get(app)?.lateDialogs ?? false;
  }

  // Only for an app whose size is known: no other is ever pre-sized.
  noteLateDialog(app: string): boolean {
    const entry = this.apps.get(app);
    if (!entry || entry.lateDialogs) return false;
    entry.lateDialogs = true;
    return true;
  }

  // Takes in what an earlier session saved, under what this one has already
  // learned. Text that is not ours, or damaged, is ignored entry by entry.
  load(text: string): void {
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      return;
    }
    if (typeof data !== "object" || data === null || Array.isArray(data)) return;
    const learned = [...this.apps];
    this.apps.clear();
    for (const [app, value] of Object.entries(data)) {
      const v = value as { width?: unknown; height?: unknown; lateDialogs?: unknown } | null;
      if (app === "" || !isLength(v?.width) || !isLength(v?.height)) continue;
      this.put(app, { size: { width: v.width, height: v.height }, lateDialogs: v.lateDialogs === true });
    }
    for (const [app, entry] of learned) {
      this.put(app, { ...entry, lateDialogs: entry.lateDialogs || this.opensLateDialogs(app) });
    }
  }

  serialize(): string {
    const entries = [...this.apps].map(([app, { size, lateDialogs }]) => [
      app,
      lateDialogs ? { ...size, lateDialogs } : size,
    ]);
    return JSON.stringify(Object.fromEntries(entries));
  }

  clear(): void {
    this.apps.clear();
  }

  private put(app: string, entry: Entry): void {
    this.apps.delete(app);
    this.apps.set(app, entry);
    while (this.apps.size > MAX_APPS) {
      const oldest = this.apps.keys().next().value;
      if (oldest === undefined) break;
      this.apps.delete(oldest);
    }
  }
}
