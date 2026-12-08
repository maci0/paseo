import { raceAbort } from "../../../utils/race-abort.js";

interface Search<T> {
  controller: AbortController;
  promise: Promise<T>;
  waiters: number;
}

export class SharedTimelineSearches<T> {
  private readonly active = new Map<string, Search<T>>();

  async run(
    key: string,
    signal: AbortSignal | undefined,
    search: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    signal?.throwIfAborted();
    let task = this.active.get(key);
    if (!task) {
      const controller = new AbortController();
      const created = {
        controller,
        promise: Promise.resolve().then(() => search(controller.signal)),
        waiters: 0,
      };
      this.active.set(key, created);
      const finish = () => {
        if (this.active.get(key) === created) this.active.delete(key);
      };
      void created.promise.then(finish, finish);
      task = created;
    }
    task.waiters++;
    try {
      return await raceAbort(signal, task.promise);
    } finally {
      if (--task.waiters === 0 && this.active.get(key) === task) {
        this.active.delete(key);
        task.controller.abort();
      }
    }
  }
}
