export type WorkspaceSetupOperation = (signal: AbortSignal) => Promise<void>;

interface WorkspaceSetupRun {
  controller: AbortController;
  completion: Promise<void>;
}

export class WorkspaceSetupRuntime {
  private readonly runs = new Map<string, WorkspaceSetupRun>();

  start(workspaceId: string, operation: WorkspaceSetupOperation): void {
    const previous = this.runs.get(workspaceId);
    const controller = new AbortController();
    const run: WorkspaceSetupRun = {
      controller,
      completion: Promise.resolve(),
    };
    this.runs.set(workspaceId, run);
    // Supersede any in-flight run for this workspace: abort it and start the
    // new operation only after it settles, so two setups never run concurrently
    // on the same checkout and stop() always tracks the live run.
    previous?.controller.abort();
    run.completion = Promise.resolve()
      .then(() => previous?.completion)
      .then(() => (controller.signal.aborted ? undefined : operation(controller.signal)))
      .catch(() => undefined)
      .finally(() => {
        if (this.runs.get(workspaceId) === run) {
          this.runs.delete(workspaceId);
        }
      });
  }

  async stop(workspaceId: string): Promise<void> {
    // A stop must settle the run it aborted, not whichever run replaced it
    // afterwards: a concurrent start() installs its run synchronously, and
    // its operation begins as soon as the aborted run settles. Waiting only
    // for the aborted run would resolve while the replacement setup is live
    // (e.g. archive deleting the worktree under it).
    while (this.runs.has(workspaceId)) {
      const run = this.runs.get(workspaceId)!;
      run.controller.abort();
      await run.completion;
    }
  }
}
