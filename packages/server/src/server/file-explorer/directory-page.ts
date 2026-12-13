import type {
  FileExplorerDirectoryPageRequest,
  FileExplorerPageCursor,
} from "@getpaseo/protocol/messages";
import type { FileExplorerEntry } from "./service.js";

export class DirectoryPage {
  private readonly entries: FileExplorerEntry[] = [];
  private readonly limit: number;
  private readonly after: FileExplorerPageCursor | undefined;

  constructor(
    { limit, after }: FileExplorerDirectoryPageRequest,
    private readonly compareOrder: (
      left: FileExplorerPageCursor,
      right: FileExplorerPageCursor,
    ) => number,
  ) {
    this.limit = limit;
    this.after = after;
  }

  private compare(left: FileExplorerPageCursor, right: FileExplorerPageCursor): number {
    // Names can collate equally, but exact directory child names are unique.
    return (
      this.compareOrder(left, right) ||
      (left.name < right.name ? -1 : Number(left.name !== right.name))
    );
  }

  add(entry: FileExplorerEntry): void {
    if (this.after && this.compare(entry, this.after) <= 0) return;
    const heap = this.entries;
    if (heap.length <= this.limit) {
      let index = heap.length;
      heap.push(entry);
      while (index > 0) {
        const parent = Math.floor((index - 1) / 2);
        if (this.compare(heap[parent]!, entry) >= 0) break;
        heap[index] = heap[parent]!;
        index = parent;
      }
      heap[index] = entry;
      return;
    }

    if (this.compare(entry, heap[0]!) >= 0) return;
    let index = 0;
    while (index * 2 + 1 < heap.length) {
      const left = index * 2 + 1;
      const right = left + 1;
      const child =
        right < heap.length && this.compare(heap[right]!, heap[left]!) > 0 ? right : left;
      if (this.compare(entry, heap[child]!) >= 0) break;
      heap[index] = heap[child]!;
      index = child;
    }
    heap[index] = entry;
  }

  finish(): { entries: FileExplorerEntry[]; next: FileExplorerPageCursor | null } {
    const entries = this.entries.sort((left, right) => this.compare(left, right));
    if (entries.length <= this.limit) return { entries, next: null };

    entries.pop();
    const { name, kind, size, modifiedAt } = entries.at(-1)!;
    return { entries, next: { name, kind, size, modifiedAt } };
  }
}
