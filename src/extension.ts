import { Extension } from "resource:///org/gnome/shell/extensions/extension.js";
import { Coordinator } from "./Coordinator.js";

export default class GnomeTilingExtension extends Extension {
  private coordinator: Coordinator | null = null;

  enable(): void {
    this.coordinator = new Coordinator();
    this.coordinator.start();
  }

  disable(): void {
    this.coordinator?.destroy();
    this.coordinator = null;
  }
}
