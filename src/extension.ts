import { Extension } from "resource:///org/gnome/shell/extensions/extension.js";
import { Coordinator } from "./Coordinator.js";
import { Settings } from "./Settings.js";

export default class GnomeTilingExtension extends Extension {
  private coordinator: Coordinator | null = null;
  private settings: Settings | null = null;

  enable(): void {
    this.settings = new Settings(this.getSettings());
    this.coordinator = new Coordinator(this.settings);
    this.coordinator.start();
  }

  disable(): void {
    this.coordinator?.destroy();
    this.coordinator = null;
    this.settings?.destroy();
    this.settings = null;
  }
}
