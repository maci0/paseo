type PathRecord = Record<string, string[]>;
type Buckets = Map<number, PathRecord>;

function hashWorkspaceKey(key: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < key.length; index++) {
    hash = Math.imul(hash ^ key.charCodeAt(index), 0x01000193);
  }
  return hash ^ (hash >>> 16);
}

export class PanelPathCatalog {
  private constructor(
    private readonly groups: Map<number, Buckets>,
    private flat?: PathRecord,
  ) {}

  static fromRecord(record: PathRecord = {}): PanelPathCatalog {
    const groups = new Map<number, Buckets>();
    for (const key in record) {
      if (!Object.hasOwn(record, key)) continue;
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
      bucket[key] = record[key];
    }
    return new PanelPathCatalog(groups, record);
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

  toRecord(): PathRecord {
    if (this.flat) return this.flat;
    const record: PathRecord = Object.create(null);
    for (const group of this.groups.values()) {
      for (const bucket of group.values()) Object.assign(record, bucket);
    }
    this.flat = record;
    return record;
  }
}
