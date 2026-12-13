import { z } from "zod";

type PathRecord = Record<string, string[]>;
type Buckets = Map<number, PathRecord>;
interface EncodedGroup {
  json?: string;
  fetch?: () => Promise<string>;
  loading?: Promise<void>;
  entries?: Map<string, EncodedEntry | null | undefined>;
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
  if (!Array.isArray(value)) return false;
  for (const path of value) {
    if (typeof path !== "string") return false;
  }
  return true;
}

interface EncodedEntry {
  start: number;
  end: number;
  paths: string[];
}

function findEncodedEntry(json: string, key: string): EncodedEntry | null | undefined {
  const prefix = JSON.stringify(key) + ":";
  let position = json.indexOf(prefix);
  // Compact JSON only places an unescaped key after a comma or at the fragment start.
  while (position > 0 && json[position - 1] !== ",") {
    position = json.indexOf(prefix, position + prefix.length);
  }
  if (position < 0) return undefined;
  const start = position + prefix.length;
  if (json[start] !== "[") return null;
  let inString = false;
  for (let index = start + 1; index < json.length; index++) {
    const char = json[index];
    if (inString && char === "\\") index++;
    else if (char === '"') inString = !inString;
    else if (!inString && char === "]") {
      const end = index + 1;
      if (end < json.length && json[end] !== ",") return null;
      try {
        const paths: unknown = JSON.parse(json.slice(start, end));
        return isPathList(paths) ? { start, end, paths } : null;
      } catch {
        return null;
      }
    }
  }
  return null;
}

function groupEntry(group: EncodedGroup, key: string) {
  const entries = (group.entries ??= new Map());
  if (!entries.has(key)) {
    entries.set(key, findEncodedEntry(group.json ?? "", key));
  }
  return entries.get(key);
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
      return key === "__proto__" ? undefined : groupEntry(group, key)?.paths;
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
    const groups = new Map(this.groups);
    if (
      originalGroup &&
      !(originalGroup instanceof Map) &&
      key !== "__proto__" &&
      isPathList(paths)
    ) {
      const json = originalGroup.json ?? "";
      const entry = groupEntry(originalGroup, key);
      if (entry) {
        const encoded = JSON.stringify(paths);
        const next = json.slice(0, entry.start) + encoded + json.slice(entry.end);
        groups.set(groupId, {
          json: next,
          entries: new Map([
            [key, { start: entry.start, end: entry.start + encoded.length, paths }],
          ]),
        });
        return new PanelPathCatalog(groups);
      }
    }
    const group =
      originalGroup instanceof Map
        ? new Map(originalGroup)
        : this.decodeGroup(groupId, originalGroup);
    const bucket = group.get(bucketId);
    group.set(bucketId, { ...bucket, [key]: paths });
    groups.set(groupId, group);
    return new PanelPathCatalog(groups);
  }

  delete(key: string): PanelPathCatalog {
    if (this.get(key) === undefined) return this;
    const hash = hashWorkspaceKey(key);
    const groupId = hash & 255;
    const bucketId = (hash >>> 8) & 255;
    const original = this.groups.get(groupId);
    const group = original instanceof Map ? new Map(original) : this.decodeGroup(groupId, original);
    const bucket = { ...group.get(bucketId) };
    delete bucket[key];
    if (Object.keys(bucket).length) group.set(bucketId, bucket);
    else group.delete(bucketId);
    const groups = new Map(this.groups);
    if (group.size) groups.set(groupId, group);
    else groups.delete(groupId);
    return new PanelPathCatalog(groups);
  }

  private decodeGroup(id: number, group: EncodedGroup | undefined): Buckets {
    const decoded = new Map<number, Buckets>();
    if (group) {
      const record = parseFragment(group.json ?? "") ?? {};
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
