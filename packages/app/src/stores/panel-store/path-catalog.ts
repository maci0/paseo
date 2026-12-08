import { z } from "zod";

type PathRecord = Record<string, string[]>;
type Buckets = Map<number, PathRecord>;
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
  private constructor(private readonly groups: Map<number, Buckets>) {}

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
      let record: Record<string, unknown>;
      try {
        record = JSON.parse(`{${fragment}}`) as Record<string, unknown>;
      } catch {
        return null;
      }
      for (const key in record) {
        if (!Object.hasOwn(record, key) || key === "__proto__") continue;
        const paths = record[key];
        if (!Array.isArray(paths) || !paths.every((path) => typeof path === "string")) return null;
        insertPath(groups, key, paths as string[]);
        if (++entries % 256 === 0 && performance.now() >= deadline) {
          await yieldToBrowser();
          deadline = performance.now() + 8;
        }
      }
    }
    return new PanelPathCatalog(groups);
  }

  get(key: string): string[] | undefined {
    const hash = hashWorkspaceKey(key);
    const bucket = this.groups.get(hash & 255)?.get((hash >>> 8) & 255);
    return bucket && Object.hasOwn(bucket, key) ? bucket[key] : undefined;
  }

  set(key: string, paths: string[]): PanelPathCatalog {
    const hash = hashWorkspaceKey(key);
    const groupId = hash & 255;
    const bucketId = (hash >>> 8) & 255;
    const originalGroup = this.groups.get(groupId);
    const bucket = originalGroup?.get(bucketId);
    const previous = bucket && Object.hasOwn(bucket, key) ? bucket[key] : undefined;
    if (
      previous === paths ||
      (previous?.length === paths.length && paths.every((path, index) => path === previous[index]))
    ) {
      return this;
    }
    const group = new Map(originalGroup);
    group.set(bucketId, { ...bucket, [key]: paths });
    const groups = new Map(this.groups);
    groups.set(groupId, group);
    return new PanelPathCatalog(groups);
  }

  fragments(): ReadonlyMap<number, string> | null {
    if (this.encodedGroups !== undefined) return this.encodedGroups;
    const fragments = new Map<number, string>();
    for (const [id, group] of this.groups) {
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
      this.encoded = fragments ? `{${[...fragments.values()].join(",")}}` : null;
    }
    return this.encoded;
  }

  private encodedGroups?: ReadonlyMap<number, string> | null;
  private encoded?: string | null;
}

const pathBucketSchema = z.record(z.string(), z.array(z.string()));

function encodeBucket(bucket: PathRecord): string | null {
  const result = pathBucketSchema.safeParse(bucket);
  return result.success ? JSON.stringify(result.data).slice(1, -1) : null;
}
