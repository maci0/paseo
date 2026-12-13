import { readdir, mkdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { Task, TaskStore, CreateTaskOptions } from "./types.js";
import {
  buildChildrenMap,
  buildTaskMap,
  isBlockedTask,
  isReadyTask,
  loadScopedTaskGraph,
  sortByPriorityThenCreated,
} from "./task-graph.js";
import { readTaskDocument, writeTaskDocument } from "./task-document.js";

function generateId(): string {
  return randomBytes(4).toString("hex");
}

export class FileTaskStore implements TaskStore {
  // Serializes read-modify-write cycles per task id. Without this, concurrent
  // update/addNote/etc. each read the same file version and the last writer
  // silently drops the others' changes (await between read and write).
  private readonly mutations = new Map<string, Promise<unknown>>();

  constructor(private readonly dir: string) {}

  private async withLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.mutations.get(id) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(fn);
    this.mutations.set(id, next);
    try {
      return await next;
    } finally {
      if (this.mutations.get(id) === next) this.mutations.delete(id);
    }
  }

  // Acquires locks in sorted id order so concurrent setParent calls cannot deadlock.
  private async withLocks<T>(ids: readonly string[], fn: () => Promise<T>): Promise<T> {
    const sorted = [...new Set(ids)].sort();
    const [first, ...rest] = sorted;
    if (!first) return fn();
    if (rest.length === 0) return this.withLock(first, fn);
    return this.withLock(first, () => this.withLocks(rest, fn));
  }

  private taskPath(id: string): string {
    return join(this.dir, `${id}.md`);
  }

  private async ensureDir(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
  }

  private async readTask(id: string): Promise<Task | null> {
    try {
      return await readTaskDocument(this.taskPath(id));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      throw error;
    }
  }

  private async writeTask(task: Task): Promise<void> {
    await this.ensureDir();
    await writeTaskDocument(this.taskPath(task.id), task);
  }

  async list(): Promise<Task[]> {
    await this.ensureDir();
    try {
      const files = await readdir(this.dir);
      const ids = files.filter((file) => file.endsWith(".md")).map((file) => file.slice(0, -3));
      const loaded = await Promise.all(ids.map((id) => this.readTask(id)));
      const tasks: Task[] = loaded.filter((task): task is Task => task !== null);
      // Sort by created date (oldest first) for consistent ordering
      return tasks.sort((a, b) => a.created.localeCompare(b.created));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return [];
      }
      throw error;
    }
  }

  async get(id: string): Promise<Task | null> {
    return this.readTask(id);
  }

  async getDepTree(id: string): Promise<Task[]> {
    const taskMap = buildTaskMap(await this.list());
    const root = taskMap.get(id);
    if (!root) {
      throw new Error(`Task not found: ${id}`);
    }

    const visited = new Set<string>([id]);
    const result: Task[] = [];
    const traverse = (taskId: string): void => {
      for (const depId of taskMap.get(taskId)?.deps ?? []) {
        if (visited.has(depId)) continue;
        visited.add(depId);
        const dep = taskMap.get(depId);
        if (!dep) continue;
        result.push(dep);
        traverse(depId);
      }
    };
    traverse(id);
    return result;
  }

  async getAncestors(id: string): Promise<Task[]> {
    const task = await this.get(id);
    if (!task) {
      throw new Error(`Task not found: ${id}`);
    }

    const ancestors: Task[] = [];
    let currentId = task.parentId;

    while (currentId) {
      const parent = await this.get(currentId);
      if (!parent) break;
      ancestors.push(parent);
      currentId = parent.parentId;
    }

    return ancestors;
  }

  async getChildren(id: string): Promise<Task[]> {
    const allTasks = await this.list();
    return allTasks.filter((t) => t.parentId === id).sort(sortByPriorityThenCreated);
  }

  async getDescendants(id: string): Promise<Task[]> {
    const childrenMap = buildChildrenMap(await this.list());
    for (const children of childrenMap.values()) children.sort(sortByPriorityThenCreated);
    const result: Task[] = [];
    const visited = new Set<string>([id]);
    const traverse = (parentId: string): void => {
      for (const child of childrenMap.get(parentId) ?? []) {
        if (visited.has(child.id)) continue;
        visited.add(child.id);
        result.push(child);
        traverse(child.id);
      }
    };
    traverse(id);
    return result;
  }

  async getReady(scopeId?: string): Promise<Task[]> {
    const graph = await loadScopedTaskGraph(this, scopeId);
    return graph.candidates
      .filter((task) => isReadyTask(graph, task))
      .sort(sortByPriorityThenCreated);
  }

  async getBlocked(scopeId?: string): Promise<Task[]> {
    const graph = await loadScopedTaskGraph(this, scopeId);
    return graph.candidates.filter((task) => isBlockedTask(graph, task));
  }

  async getClosed(scopeId?: string): Promise<Task[]> {
    const { candidates } = await loadScopedTaskGraph(this, scopeId);

    return candidates
      .filter((t) => t.status === "done")
      .sort((a, b) => b.created.localeCompare(a.created));
  }

  async create(title: string, opts?: CreateTaskOptions): Promise<Task> {
    // Validate parent exists if provided
    if (opts?.parentId) {
      const parent = await this.get(opts.parentId);
      if (!parent) {
        throw new Error(`Parent task not found: ${opts.parentId}`);
      }
    }

    // Claim the id with an exclusive create under its per-id lock, so concurrent
    // creates that drew the same random id cannot both pass the existence check
    // and overwrite each other (check-then-act across an await).
    for (;;) {
      const id = generateId();
      const claimed = await this.withLock(id, async () => {
        if (await this.get(id)) return false;
        const task: Task = {
          id,
          title,
          status: opts?.status ?? "open",
          deps: opts?.deps ?? [],
          parentId: opts?.parentId,
          body: opts?.body ?? "",
          acceptanceCriteria: opts?.acceptanceCriteria ?? [],
          notes: [],
          created: new Date().toISOString(),
          assignee: opts?.assignee,
          priority: opts?.priority,
          raw: "",
        };
        await this.ensureDir();
        try {
          await writeFile(this.taskPath(id), "", { flag: "wx" });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
          throw error;
        }
        await this.writeTask(task);
        return task;
      });
      if (claimed) {
        // Re-read to get the raw content
        const saved = await this.get(claimed.id);
        return saved!;
      }
    }
  }

  async update(id: string, changes: Partial<Omit<Task, "id" | "created">>): Promise<Task> {
    return this.withLock(id, () => this.updateLocked(id, changes));
  }

  private async updateLocked(
    id: string,
    changes: Partial<Omit<Task, "id" | "created">>,
  ): Promise<Task> {
    const task = await this.get(id);
    if (!task) {
      throw new Error(`Task not found: ${id}`);
    }
    const updated: Task = { ...task, ...changes };
    await this.writeTask(updated);
    return updated;
  }

  async delete(id: string): Promise<void> {
    await this.withLock(id, async () => {
      const task = await this.get(id);
      if (!task) {
        throw new Error(`Task not found: ${id}`);
      }
      await unlink(this.taskPath(id));
    });
  }

  async addDep(id: string, depId: string): Promise<void> {
    // Re-check under both locks: the pre-check alone races a concurrent delete
    // of the dependency between the check and the write.
    await this.withLocks([id, depId], async () => {
      if (!(await this.get(depId))) {
        throw new Error(`Dependency not found: ${depId}`);
      }
      const task = await this.get(id);
      if (!task) {
        throw new Error(`Task not found: ${id}`);
      }
      if (!task.deps.includes(depId)) {
        task.deps.push(depId);
        await this.writeTask(task);
      }
    });
  }

  async removeDep(id: string, depId: string): Promise<void> {
    await this.withLock(id, async () => {
      const task = await this.get(id);
      if (!task) {
        throw new Error(`Task not found: ${id}`);
      }
      task.deps = task.deps.filter((d) => d !== depId);
      await this.writeTask(task);
    });
  }

  async setParent(id: string, parentId: string | null): Promise<void> {
    await this.withLocks(parentId ? [id, parentId] : [id], async () => {
      const task = await this.get(id);
      if (!task) {
        throw new Error(`Task not found: ${id}`);
      }
      if (parentId) {
        const parent = await this.get(parentId);
        if (!parent) {
          throw new Error(`Parent task not found: ${parentId}`);
        }
        if (parentId === id) {
          throw new Error("Task cannot be its own parent");
        }
        const ancestors = await this.getAncestorsFrom(parentId);
        if (ancestors.some((a) => a.id === id)) {
          throw new Error("Cannot set parent: would create circular reference");
        }
      }
      await this.updateLocked(id, { parentId: parentId ?? undefined });
    });
  }

  private async getAncestorsFrom(id: string): Promise<Task[]> {
    const ancestors: Task[] = [];
    let currentId: string | undefined = id;

    while (currentId) {
      const task = await this.get(currentId);
      if (!task) break;
      ancestors.push(task);
      currentId = task.parentId;
    }

    return ancestors;
  }

  async addNote(id: string, content: string): Promise<void> {
    await this.withLock(id, async () => {
      const task = await this.get(id);
      if (!task) {
        throw new Error(`Task not found: ${id}`);
      }
      task.notes.push({
        timestamp: new Date().toISOString(),
        content,
      });
      await this.writeTask(task);
    });
  }

  async open(id: string): Promise<void> {
    await this.withLock(id, () => this.updateLocked(id, { status: "open" }));
  }

  async start(id: string): Promise<void> {
    await this.withLock(id, async () => {
      const task = await this.get(id);
      if (!task) {
        throw new Error(`Task not found: ${id}`);
      }
      if (task.status !== "open") {
        throw new Error(`Cannot start task with status: ${task.status}`);
      }
      await this.updateLocked(id, { status: "in_progress" });
    });
  }

  async close(id: string): Promise<void> {
    await this.withLock(id, () => this.updateLocked(id, { status: "done" }));
  }

  async fail(id: string): Promise<void> {
    await this.withLock(id, () => this.updateLocked(id, { status: "failed" }));
  }

  async addAcceptanceCriteria(id: string, criterion: string): Promise<void> {
    await this.withLock(id, async () => {
      const task = await this.get(id);
      if (!task) {
        throw new Error(`Task not found: ${id}`);
      }
      task.acceptanceCriteria.push(criterion);
      await this.writeTask(task);
    });
  }
}
