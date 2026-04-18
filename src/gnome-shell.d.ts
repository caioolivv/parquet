declare module "gi://Meta" {
  const Meta: {
    WindowType: {
      NORMAL: number;
    };
  };
  export default Meta;
}

declare module "gi://GLib" {
  const GLib: {
    PRIORITY_DEFAULT_IDLE: number;
    SOURCE_REMOVE: boolean;
    idle_add(priority: number, fn: () => boolean): number;
    source_remove(id: number): void;
  };
  export default GLib;
}

declare module "resource:///org/gnome/shell/extensions/extension.js" {
  export class Extension {
    enable(): void;
    disable(): void;
  }
}

declare const global: {
  display: {
    connect(signal: string, cb: (...args: unknown[]) => void): number;
    disconnect(id: number): void;
    get_primary_monitor?: () => number;
  };
  workspace_manager: {
    connect(signal: string, cb: (...args: unknown[]) => void): number;
    disconnect(id: number): void;
    get_active_workspace(): unknown;
    get_n_workspaces(): number;
    get_workspace_by_index(index: number): unknown;
  };
};
