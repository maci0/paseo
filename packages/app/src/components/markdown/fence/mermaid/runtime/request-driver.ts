import type { MermaidRenderRequest } from "../render-model";

function isCompletedLineCandidate(source: string): boolean {
  return source.endsWith("\n") && source.trim().includes("\n");
}

export class MermaidRuntimeRequestDriver {
  private readyState = false;
  private renderedOnce = false;
  private inFlight: MermaidRenderRequest | null = null;
  private queued: Array<MermaidRenderRequest | undefined> = [];
  private queueHead = 0;

  update(request: MermaidRenderRequest | null): MermaidRenderRequest | null {
    if (!request || this.hasRevision(request.revision)) {
      return null;
    }
    if (this.renderedOnce) {
      this.queued = [request];
      this.queueHead = 0;
    } else if (this.queueHead < this.queued.length) {
      const lastIndex = this.queued.length - 1;
      const last = this.queued[lastIndex];
      if (last && !isCompletedLineCandidate(last.source)) {
        this.queued[lastIndex] = request;
      } else {
        this.queued.push(request);
      }
    } else {
      this.queued.push(request);
    }
    return this.takeNext();
  }

  ready(): MermaidRenderRequest | null {
    this.readyState = true;
    return this.takeNext();
  }

  settled(revision: number, rendered: boolean): MermaidRenderRequest | null {
    if (this.inFlight?.revision !== revision) {
      return null;
    }
    this.inFlight = null;
    if (rendered) {
      this.renderedOnce = true;
      const latest =
        this.queueHead < this.queued.length ? this.queued[this.queued.length - 1] : undefined;
      this.queued = latest ? [latest] : [];
      this.queueHead = 0;
    }
    return this.takeNext();
  }

  private hasRevision(revision: number): boolean {
    if (this.inFlight?.revision === revision) {
      return true;
    }
    for (let index = this.queueHead; index < this.queued.length; index += 1) {
      if (this.queued[index]?.revision === revision) {
        return true;
      }
    }
    return false;
  }

  private takeNext(): MermaidRenderRequest | null {
    if (!this.readyState || this.inFlight || this.queueHead >= this.queued.length) {
      return null;
    }
    const next = this.queued[this.queueHead] ?? null;
    this.queued[this.queueHead] = undefined;
    this.queueHead += 1;
    if (this.queueHead === this.queued.length) {
      this.queued.length = 0;
      this.queueHead = 0;
    } else if (this.queueHead >= 64 && this.queueHead * 2 >= this.queued.length) {
      this.queued = this.queued.slice(this.queueHead);
      this.queueHead = 0;
    }
    this.inFlight = next;
    return this.inFlight;
  }
}
