import type { TerminalSession } from "./terminal.js";

export class TerminalWorkspaceIndex {
  private readonly byWorkspace = new Map<string, Set<TerminalSession>>();

  add(terminal: TerminalSession): void {
    const existing = this.byWorkspace.get(terminal.workspaceId);
    if (existing) existing.add(terminal);
    else this.byWorkspace.set(terminal.workspaceId, new Set([terminal]));
  }

  delete(terminal: TerminalSession): void {
    const existing = this.byWorkspace.get(terminal.workspaceId);
    if (!existing) return;
    existing.delete(terminal);
    if (existing.size === 0) this.byWorkspace.delete(terminal.workspaceId);
  }

  list(workspaceId: string): TerminalSession[] {
    return [...(this.byWorkspace.get(workspaceId) ?? [])];
  }
}
