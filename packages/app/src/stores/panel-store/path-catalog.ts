import { z } from "zod";

type PathRecord = Record<string, string[]>;
type Buckets = Map<number, PathRecord>;
interface EncodedGroup {
  json?: string;
  fetch?: () => Promise<string>;
  loading?: Promise<void>;
  parsed?: Record<string, unknown>;
}
type Groups = Map<number, Buckets | EncodedGroup>;

function parseFragment(fragment: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(`{${fragment}}`) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function isPathList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((path) => typeof path === "string");
}

function parseGroup(group: EncodedGroup): Record<string, unknown> {
  return (group.parsed ??= parseFragment(group.json ?? "") ?? {});
}

const bucketJson = new WeakMap<PathRecord, string | null>();
const groupJson = new WeakMap<Buckets, string | null>();

function hashWorkspaceKey(key: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < key.length; index++) {
    hash = Math.imul(hash ^ key.charCodeAt(index), 0x01000193);
  }
  return hash ^ (hash >>> 16);
}

function insertPath(groups: Map<number, Buckets>, key: string, paths: string[]) {
  const hash = hashWorkspaceKey(key);
  const groupId = hash & 255;
  const bucketId = (hash >>> 8) & 255;
  let group = groups.get(groupId);
  if (!group) {
    group = new Map();
    groups.set(groupId, group);
  }
  let bucket = group.get(bucketId);
  if (!bucket) {
    bucket = Object.create(null) as PathRecord;
    group.set(bucketId, bucket);
  }
  bucket[key] = paths;
}

function yieldToBrowser(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export class PanelPathCatalog {
  private constructor(private readonly groups: Groups) {}

  static fromRecord(record: PathRecord = {}): PanelPathCatalog {
    return PanelPathCatalog.fromRecords([record]);
  }

  static fromRecords(records: Iterable<PathRecord>): PanelPathCatalog {
    const groups = new Map<number, Buckets>();
    for (const record of records) {
      for (const key in record) {
        if (!Object.hasOwn(record, key)) continue;
        insertPath(groups, key, record[key]);
      }
    }
    return new PanelPathCatalog(groups);
  }

  static async fromFragments(fragments: Iterable<string>): Promise<PanelPathCatalog | null> {
    const groups = new Map<number, Buckets>();
    let deadline = performance.now() + 8;
    let entries = 0;
    for (const fragment of fragments) {
      if (performance.now() >= deadline) {
        await yieldToBrowser();
        deadline = performance.now() + 8;
      }
      const record = parseFragment(fragment);
      if (!record) return null;
      for (const key in record) {
        if (!Object.hasOwn(record, key) || key === "__proto__") continue;
        const paths = record[key];
        if (!isPathList(paths)) return null;
        insertPath(groups, key, paths);
        if (++entries % 256 === 0 && performance.now() >= deadline) {
          await yieldToBrowser();
          deadline = performance.now() + 8;
        }
      }
    }
    return new PanelPathCatalog(groups);
  }

  static fromEncodedGroups(fragments: ReadonlyMap<number, string>): PanelPathCatalog {
    const groups: Groups = new Map();
    for (const [id, json] of fragments) groups.set(id, { json });
    return new PanelPathCatalog(groups);
  }

  static fromStoredGroups(
    ids: Iterable<number>,
    read: (id: number) => Promise<string>,
  ): PanelPathCatalog {
    const groups: Groups = new Map();
    for (const id of ids) groups.set(id, { fetch: () => read(id) });
    return new PanelPathCatalog(groups);
  }

  needsLoad(key: string): boolean {
    const group = this.groups.get(hashWorkspaceKey(key) & 255);
    return !!group && !(group instanceof Map) && group.json === undefined;
  }

  load(key: string): Promise<void> | undefined {
    const group = this.groups.get(hashWorkspaceKey(key) & 255);
    if (!group || group instanceof Map || group.json !== undefined || !group.fetch)
      return undefined;
    group.loading ??= group
      .fetch()
      .then((json) => {
        group.json = json;
        return undefined;
      })
      .finally(() => {
        group.loading = undefined;
      });
    return group.loading;
  }

  get(key: string): string[] | undefined {
    const hash = hashWorkspaceKey(key);
    const group = this.groups.get(hash & 255);
    if (!group) return undefined;
    if (!(group instanceof Map)) {
      if (group.json === undefined) return undefined;
      const record = parseGroup(group);
      const paths = Object.hasOwn(record, key) ? record[key] : undefined;
      return key !== "__proto__" && isPathList(paths) ? paths : undefined;
    }
    const bucket = group.get((hash >>> 8) & 255);
    return bucket && Object.hasOwn(bucket, key) ? bucket[key] : undefined;
  }

  set(key: string, paths: string[]): PanelPathCatalog {
    const hash = hashWorkspaceKey(key);
    const groupId = hash & 255;
    const bucketId = (hash >>> 8) & 255;
    const originalGroup = this.groups.get(groupId);
    if (this.needsLoad(key))
      throw new Error("Load saved panel workspace paths before editing them");
    const previous = this.get(key);
    if (
      previous === paths ||
      (previous?.length === paths.length && paths.every((path, index) => path === previous[index]))
    ) {
      return this;
    }
    const group =
      originalGroup instanceof Map
        ? new Map(originalGroup)
        : this.decodeGroup(groupId, originalGroup);
    const bucket = group.get(bucketId);
    group.set(bucketId, { ...bucket, [key]: paths });
    const groups = new Map(this.groups);
    groups.set(groupId, group);
    return new PanelPathCatalog(groups);
  }

  private decodeGroup(id: number, group: EncodedGroup | undefined): Buckets {
    const decoded = new Map<number, Buckets>();
    if (group) {
      const record = parseGroup(group);
      for (const key in record) {
        if (!Object.hasOwn(record, key) || key === "__proto__") continue;
        const paths = record[key];
        if (isPathList(paths) && (hashWorkspaceKey(key) & 255) === id) {
          insertPath(decoded, key, paths);
        }
      }
    }
    return decoded.get(id) ?? new Map();
  }

  fragments(): ReadonlyMap<number, string | undefined> | null {
    if (this.encodedGroups !== undefined) return this.encodedGroups;
    const fragments = new Map<number, string | undefined>();
    for (const [id, group] of this.groups) {
      if (!(group instanceof Map)) {
        fragments.set(id, group.fetch ? undefined : group.json);
        continue;
      }
      let groupFragment = groupJson.get(group);
      if (groupFragment === undefined) {
        const buckets = [];
        for (const bucket of group.values()) {
          let fragment = bucketJson.get(bucket);
          if (fragment === undefined) {
            fragment = encodeBucket(bucket);
            bucketJson.set(bucket, fragment);
          }
          if (fragment === null) {
            groupJson.set(group, null);
            return (this.encodedGroups = null);
          }
          if (fragment) buckets.push(fragment);
        }
        groupFragment = buckets.join(",");
        groupJson.set(group, groupFragment);
      }
      if (groupFragment === null) return (this.encodedGroups = null);
      if (groupFragment) fragments.set(id, groupFragment);
    }
    return (this.encodedGroups = fragments);
  }

  encode(): string | null {
    if (this.encoded === undefined) {
      const fragments = this.fragments();
      this.encoded =
        fragments && [...fragments.values()].every((part) => part !== undefined)
          ? `{${[...fragments.values()].join(",")}}`
          : null;
    }
    return this.encoded;
  }

  private encodedGroups?: ReadonlyMap<number, string | undefined> | null;
  private encoded?: string | null;
}

const pathBucketSchema = z.record(z.string(), z.array(z.string()));

function encodeBucket(bucket: PathRecord): string | null {
  const result = pathBucketSchema.safeParse(bucket);
  return result.success ? JSON.stringify(result.data).slice(1, -1) : null;
}
