// SPDX-License-Identifier: GPL-3.0-or-later

// Minimal declarations for the preferences window (PR-21), which runs in its
// own GTK 4 / libadwaita process, not in the shell: only what src/prefs/
// uses. Constructors take GObject properties, as in GJS.

type Props = Record<string, unknown>;

declare module "gi://Gtk" {
  export interface GtkWidget {
    visible: boolean;
    height_request: number;
    sensitive: boolean;
    add_css_class(name: string): void;
    remove_css_class(name: string): void;
    add_controller(controller: unknown): void;
    connect(signal: string, cb: (...args: never[]) => unknown): number;
    disconnect(id: number): void;
    get_root(): GtkWidget | null;
    grab_focus(): boolean;
  }
  // The window's surface, which can have the desktop's shortcuts passed to it.
  export interface GdkToplevel {
    inhibit_system_shortcuts(event: null): void;
    restore_system_shortcuts(): void;
  }
  export interface GtkStringList {
    get_n_items(): number;
    get_string(position: number): string | null;
  }
  export interface GtkShortcutLabel extends GtkWidget {
    accelerator: string;
  }
  export interface GtkLabel extends GtkWidget {
    label: string;
  }
  export interface GtkDropDown extends GtkWidget {
    selected: number;
  }
  const Gtk: {
    Align: { START: number; CENTER: number; END: number; FILL: number };
    Orientation: { HORIZONTAL: number; VERTICAL: number };
    PropagationPhase: { CAPTURE: number; BUBBLE: number };
    Button: new (props?: Props) => GtkWidget & { label: string };
    Box: new (props?: Props) => GtkWidget & {
      append(child: GtkWidget): void;
      remove(child: GtkWidget): void;
      get_first_child(): GtkWidget | null;
    };
    Label: new (props?: Props) => GtkLabel;
    Image: new (props?: Props) => GtkWidget;
    Picture: { new_for_filename(path: string): GtkWidget & { can_shrink: boolean; content_fit: number } };
    ContentFit: { FILL: number; CONTAIN: number; COVER: number; SCALE_DOWN: number };
    ToggleButton: new (props?: Props) => GtkWidget & { active: boolean; group: GtkWidget | null };
    Justification: { LEFT: number; CENTER: number };
    Overflow: { VISIBLE: number; HIDDEN: number };
    License: { GPL_3_0: number };
    ShortcutLabel: new (props?: Props) => GtkShortcutLabel;
    DropDown: new (props?: Props) => GtkDropDown;
    StringList: { new: (strings: string[]) => GtkStringList };
    EventControllerKey: new (props?: Props) => {
      connect(
        signal: "key-pressed",
        cb: (controller: unknown, keyval: number, keycode: number, state: number) => boolean,
      ): number;
    };
    IconTheme: { get_for_display(display: unknown): { add_search_path(path: string): void } };
    accelerator_get_default_mod_mask(): number;
    accelerator_valid(keyval: number, modifiers: number): boolean;
    accelerator_name(keyval: number, modifiers: number): string;
    // [ok, keyval, modifiers]
    accelerator_parse(accelerator: string): [boolean, number, number];
    accelerator_get_label(keyval: number, modifiers: number): string;
  };
  export default Gtk;
}

declare module "gi://Gdk" {
  export interface GdkMonitor {
    get_connector(): string | null;
    get_model(): string | null;
    get_description?(): string | null;
    connect(signal: string, cb: () => void): number;
    disconnect(id: number): void;
  }
  const Gdk: {
    KEY_Escape: number;
    KEY_BackSpace: number;
    KEY_F1: number;
    KEY_F12: number;
    ModifierType: { SHIFT_MASK: number };
    keyval_to_lower(keyval: number): number;
    Display: {
      get_default(): {
        get_monitors(): {
          get_n_items(): number;
          get_item(position: number): GdkMonitor | null;
          connect(signal: "items-changed", cb: () => void): number;
          disconnect(id: number): void;
        };
      } | null;
    };
  };
  export default Gdk;
}

declare module "gi://Adw" {
  import type { GtkWidget, GtkStringList } from "gi://Gtk";
  export interface AdwPreferencesGroup extends GtkWidget {
    title: string;
    description: string;
    add(child: GtkWidget): void;
    remove(child: GtkWidget): void;
    set_header_suffix(suffix: GtkWidget | null): void;
  }
  export interface AdwPreferencesPage extends GtkWidget {
    add(group: AdwPreferencesGroup): void;
  }
  export interface AdwActionRow extends GtkWidget {
    title: string;
    subtitle: string;
    activatable_widget: GtkWidget | null;
    add_suffix(widget: GtkWidget): void;
    add_prefix(widget: GtkWidget): void;
  }
  export interface AdwSpinRow extends AdwActionRow {
    value: number;
    digits: number;
  }
  export interface AdwComboRow extends AdwActionRow {
    selected: number;
    model: GtkStringList;
  }
  export interface AdwEntryRow extends GtkWidget {
    title: string;
    text: string;
    show_apply_button: boolean;
    add_suffix(widget: GtkWidget): void;
  }
  export interface AdwPreferencesWindow extends GtkWidget {
    add(page: AdwPreferencesPage): void;
    add_toast(toast: unknown): void;
    search_enabled: boolean;
    set_default_size(width: number, height: number): void;
    get_surface(): import("gi://Gtk").GdkToplevel | null;
  }
  export interface AdwDialog extends GtkWidget {
    present(parent: GtkWidget | null): void;
    close(): boolean;
  }
  export interface AdwCarousel extends GtkWidget {
    readonly n_pages: number;
    readonly position: number;
    append(child: GtkWidget): void;
    get_nth_page(n: number): GtkWidget;
    scroll_to(widget: GtkWidget, animate: boolean): void;
  }
  const Adw: {
    PreferencesPage: new (props?: Props) => AdwPreferencesPage;
    PreferencesGroup: new (props?: Props) => AdwPreferencesGroup;
    ActionRow: new (props?: Props) => AdwActionRow;
    SwitchRow: new (props?: Props) => AdwActionRow & { active: boolean };
    SpinRow: {
      new (props?: Props): AdwSpinRow;
      new_with_range(min: number, max: number, step: number): AdwSpinRow;
    };
    ComboRow: new (props?: Props) => AdwComboRow;
    EntryRow: new (props?: Props) => AdwEntryRow;
    ButtonRow?: new (props?: Props) => GtkWidget;
    Carousel: new (props?: Props) => AdwCarousel;
    CarouselIndicatorDots: new (props?: Props) => GtkWidget;
    AboutDialog: new (props?: Props) => AdwDialog;
    Toast: new (props?: Props) => unknown;
    Dialog: new (props?: Props) => AdwDialog;
    StatusPage: new (props?: Props) => GtkWidget & { description: string };
    ToolbarView: new (props?: Props) => GtkWidget & {
      add_top_bar(bar: GtkWidget): void;
      add_bottom_bar(bar: GtkWidget): void;
    };
    HeaderBar: new (props?: Props) => GtkWidget;
  };
  export default Adw;
}

declare module "resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js" {
  import type { GioSettings } from "gi://Gio";
  import type { AdwPreferencesWindow } from "gi://Adw";
  export function gettext(text: string): string;
  export function ngettext(singular: string, plural: string, n: number): string;
  export class ExtensionPreferences {
    // metadata.json, as the Extensions app read it.
    readonly metadata: Record<string, unknown>;
    // The extension's directory.
    readonly path: string;
    getSettings(schemaId?: string): GioSettings;
    fillPreferencesWindow(window: AdwPreferencesWindow): Promise<void> | void;
  }
}
