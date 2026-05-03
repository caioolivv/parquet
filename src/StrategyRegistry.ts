import { HyprDwindleStrategy } from "./strategies/HyprDwindleStrategy.js";
import type { LayoutStrategy } from "./strategies/LayoutStrategy.js";

export class StrategyRegistry {
  private readonly workspaceStrategies = new Map<number, LayoutStrategy>();
  private readonly defaultStrategy: LayoutStrategy = new HyprDwindleStrategy();

  getForWorkspace(workspaceId: number): LayoutStrategy {
    return this.workspaceStrategies.get(workspaceId) ?? this.defaultStrategy;
  }

  setForWorkspace(workspaceId: number, strategy: LayoutStrategy): void {
    this.workspaceStrategies.set(workspaceId, strategy);
  }
}
