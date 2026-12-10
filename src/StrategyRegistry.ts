// SPDX-License-Identifier: GPL-3.0-or-later

import { DwindleStrategy } from "./strategies/DwindleStrategy.js";
import type { LayoutStrategy } from "./strategies/LayoutStrategy.js";

export class StrategyRegistry {
  private readonly strategies = new Map<string, LayoutStrategy>();
  private readonly defaultStrategy: LayoutStrategy = new DwindleStrategy();

  getFor(workspaceId: number, monitorIndex: number): LayoutStrategy {
    return this.strategies.get(this.key(workspaceId, monitorIndex)) ?? this.defaultStrategy;
  }

  setFor(workspaceId: number, monitorIndex: number, strategy: LayoutStrategy): void {
    this.strategies.set(this.key(workspaceId, monitorIndex), strategy);
  }

  private key(workspaceId: number, monitorIndex: number): string {
    return `${workspaceId}:${monitorIndex}`;
  }
}
