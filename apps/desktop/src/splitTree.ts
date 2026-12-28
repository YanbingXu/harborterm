import type { PaneKind, SshConnectSpec } from "./terminalController";

export type SplitDirection = "horizontal" | "vertical";

export interface PaneDescriptor {
  id: string;
  title: string;
  kind: PaneKind;
  sshSpec?: SshConnectSpec;
}

export type SplitNode =
  | {
      type: "pane";
      pane: PaneDescriptor;
    }
  | {
      type: "split";
      id: string;
      direction: SplitDirection;
      /** Fraction (0.15..0.85) allocated to `first` child */
      ratio: number;
      first: SplitNode;
      second: SplitNode;
    };

export function collectPanes(node: SplitNode): PaneDescriptor[] {
  if (node.type === "pane") return [node.pane];
  return [...collectPanes(node.first), ...collectPanes(node.second)];
}

export function countPanes(node: SplitNode): number {
  if (node.type === "pane") return 1;
  return countPanes(node.first) + countPanes(node.second);
}

export function splitPaneInTree(
  node: SplitNode,
  targetPaneId: string,
  direction: SplitDirection,
  newPane: PaneDescriptor,
  splitId: string
): SplitNode {
  if (node.type === "pane") {
    if (node.pane.id !== targetPaneId) return node;
    return {
      type: "split",
      id: splitId,
      direction,
      ratio: 0.5,
      first: node,
      second: { type: "pane", pane: newPane },
    };
  }
  const nextFirst = splitPaneInTree(node.first, targetPaneId, direction, newPane, splitId);
  if (nextFirst !== node.first) {
    return { ...node, first: nextFirst };
  }
  const nextSecond = splitPaneInTree(node.second, targetPaneId, direction, newPane, splitId);
  if (nextSecond !== node.second) {
    return { ...node, second: nextSecond };
  }
  return node;
}

export function removePaneFromTree(node: SplitNode, targetPaneId: string): SplitNode | null {
  if (node.type === "pane") {
    return node.pane.id === targetPaneId ? null : node;
  }
  const nextFirst = removePaneFromTree(node.first, targetPaneId);
  const nextSecond = removePaneFromTree(node.second, targetPaneId);
  if (nextFirst === null && nextSecond === null) return null;
  if (nextFirst === null) return nextSecond;
  if (nextSecond === null) return nextFirst;
  if (nextFirst === node.first && nextSecond === node.second) return node;
  return { ...node, first: nextFirst, second: nextSecond };
}

export function updateSplitRatio(node: SplitNode, splitId: string, ratio: number): SplitNode {
  const clamped = Math.max(0.15, Math.min(0.85, ratio));
  if (node.type === "pane") return node;
  if (node.id === splitId) {
    return { ...node, ratio: clamped };
  }
  const nextFirst = updateSplitRatio(node.first, splitId, clamped);
  const nextSecond = updateSplitRatio(node.second, splitId, clamped);
  if (nextFirst === node.first && nextSecond === node.second) return node;
  return { ...node, first: nextFirst, second: nextSecond };
}

export function findFirstPaneId(node: SplitNode): string {
  if (node.type === "pane") return node.pane.id;
  return findFirstPaneId(node.first);
}
