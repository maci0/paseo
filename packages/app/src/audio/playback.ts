/** One queue for voice and plugin audio, including cancellation while loading. */
export function createPlaybackQueue<Source>(
  start: (source: Source, signal: AbortSignal) => Promise<number>,
  onIdle: () => void = () => {},
) {
  interface Item {
    source: Source;
    controller: AbortController;
    resolve: (duration: number) => void;
    reject: (error: unknown) => void;
    release: () => void;
  }
  const pending: Array<Item | undefined> = [];
  let head = 0;
  let active: Item | null = null;
  let destroyed = false;

  async function drain() {
    if (active) return;
    while (head < pending.length && pending[head] === undefined) {
      head += 1;
    }
    const item = head < pending.length ? pending[head] : undefined;
    if (!item) {
      pending.length = 0;
      head = 0;
      onIdle();
      return;
    }
    pending[head] = undefined;
    head += 1;
    if (head === pending.length) {
      pending.length = 0;
      head = 0;
    } else if (head >= 64 && head * 2 >= pending.length) {
      pending.splice(0, head);
      head = 0;
    }
    active = item;
    try {
      if (item.controller.signal.aborted) throw new Error("Playback stopped");
      item.resolve(await start(item.source, item.controller.signal));
    } catch (error) {
      item.reject(error);
    } finally {
      item.release();
      active = null;
      void drain();
    }
  }

  const stopped = () => new Error("Playback stopped");
  return {
    play(source: Source, signal?: AbortSignal): Promise<number> {
      if (destroyed) return Promise.reject(new Error("Audio engine destroyed"));
      if (signal?.aborted) return Promise.reject(new Error("Playback stopped"));
      return new Promise((resolve, reject) => {
        const controller = new AbortController();
        const cancel = () => {
          controller.abort();
          const index = pending.indexOf(item, head);
          if (index !== -1) {
            pending[index] = undefined;
            if (index === head) {
              while (head < pending.length && pending[head] === undefined) {
                head += 1;
              }
              if (head === pending.length) {
                pending.length = 0;
                head = 0;
              }
            }
            item.release();
            reject(new Error("Playback stopped"));
          }
        };
        const item: Item = {
          source,
          controller,
          resolve,
          reject,
          release: () => signal?.removeEventListener("abort", cancel),
        };
        signal?.addEventListener("abort", cancel, { once: true });
        pending.push(item);
        void drain();
      });
    },
    stop() {
      active?.controller.abort();
    },
    clearQueue() {
      const queued = pending.slice(head);
      pending.length = 0;
      head = 0;
      for (const item of queued) {
        if (!item) continue;
        item.release();
        item.reject(stopped());
      }
    },
    isPlaying: () => active !== null,
    destroy() {
      destroyed = true;
      this.clearQueue();
      this.stop();
    },
  };
}
