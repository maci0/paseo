import type { ProviderSubagentDescriptorPayload } from "@getpaseo/protocol/messages";

type DescriptorBucket = ReadonlyMap<string, ProviderSubagentDescriptorPayload>;
type ParentShard = ReadonlyMap<string, DescriptorBucket>;
type ParentBranch = readonly (ParentShard | undefined)[];

function hashPrefix(prefix: string): number {
  let hash = 2166136261;
  for (let index = 0; index < prefix.length; index++) {
    hash = Math.imul(hash ^ prefix.charCodeAt(index), 16777619);
  }
  return hash ^ (hash >>> 16);
}

export class ProviderDescriptors {
  constructor(private readonly branches: readonly (ParentBranch | undefined)[] = []) {}

  get(prefix: string): DescriptorBucket | undefined {
    const hash = hashPrefix(prefix);
    return this.branches[hash & 255]?.[(hash >>> 8) & 255]?.get(prefix);
  }

  withBucket(prefix: string, bucket: DescriptorBucket): ProviderDescriptors {
    const hash = hashPrefix(prefix);
    const branchIndex = hash & 255;
    const shardIndex = (hash >>> 8) & 255;
    const previous = this.branches[branchIndex]?.[shardIndex];
    if (bucket.size === 0 && !previous?.has(prefix)) return this;

    // shortcut: shard copies grow with collisions, split shards if profiling shows costly writes.
    const shard = new Map(previous);
    if (bucket.size > 0) shard.set(prefix, bucket);
    else shard.delete(prefix);
    const branch = this.branches[branchIndex]?.slice() ?? [];
    branch[shardIndex] = shard.size > 0 ? shard : undefined;
    const branches = this.branches.slice();
    branches[branchIndex] = branch;
    return new ProviderDescriptors(branches);
  }
}

export function getProviderSubagentDescriptor(
  descriptors: ProviderDescriptors,
  key: string,
): ProviderSubagentDescriptorPayload | undefined {
  const separator = key.indexOf("\0", key.indexOf("\0") + 1);
  return descriptors.get(key.slice(0, separator + 1))?.get(key);
}

export function updateProviderDescriptor(
  descriptors: ProviderDescriptors,
  prefix: string,
  key: string,
  descriptor?: ProviderSubagentDescriptorPayload,
): ProviderDescriptors {
  const previous = descriptors.get(prefix);
  if (previous?.get(key) === descriptor) return descriptors;
  const bucket = new Map(previous);
  if (descriptor) bucket.set(key, descriptor);
  else bucket.delete(key);
  return descriptors.withBucket(prefix, bucket);
}
