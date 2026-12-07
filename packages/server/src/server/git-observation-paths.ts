import { realpath } from "node:fs";
import { readlink } from "node:fs/promises";
import { promisify } from "node:util";
import pLimit from "p-limit";
import { dirname, resolve as resolvePath, sep } from "node:path";
import {
  createPathContainmentMatcher,
  looksLikeDefiniteWindowsPath,
  normalizePathPreservingCase,
} from "../utils/path.js";

const nativeRealpath = promisify(realpath.native);
const jsRealpath = promisify(realpath);
const identityIo = pLimit(2);

/** A subscription owns its lexical namespace, including the OS's real-root alias. */
export class GitObservationPaths {
  private constructor(
    private readonly root: string,
    readonly identity: string,
    private readonly aliases: string[],
    private readonly windows: boolean,
  ) {}

  static async create(root: string): Promise<GitObservationPaths> {
    const windows = looksLikeDefiniteWindowsPath(root);
    const normalizePath = (value: string) =>
      windows
        ? normalizePathPreservingCase(value, true).replaceAll("\\", "/").toLowerCase()
        : normalizePathPreservingCase(value, false);
    const lexicalRoot = normalizePath(root);
    const aliases = new Set([lexicalRoot]);
    let identity: string | undefined;
    // Sequential: foreign paths must not fan out into the shared libuv pool.
    for (const resolve of [nativeRealpath, jsRealpath]) {
      try {
        const alias = normalizePath(await identityIo(() => resolve(root)));
        identity ??= alias;
        aliases.add(alias);
      } catch {
        /* Missing roots retain lexical identity. */
      }
    }
    // A link may name /var/... while realpath returns /private/var/... on macOS.
    // Retain literal targets too, including chains, without following links in callbacks.
    let current = root;
    const visited = new Set<string>();
    for (let remaining = 40; remaining > 0; remaining--) {
      const alias = normalizePath(current);
      if (visited.has(alias)) break;
      visited.add(alias);
      aliases.add(alias);
      try {
        const target = await identityIo(() => readlink(current));
        current = resolvePath(dirname(current), target);
      } catch {
        break;
      }
    }
    return new GitObservationPaths(root, identity ?? lexicalRoot, [...aliases], windows);
  }

  static createOwnerIndex() {
    const indexes = new Map<
      boolean,
      {
        paths: GitObservationPaths;
        owners: Map<string, string | Set<string>>;
      }
    >();
    const keyFor = (alias: string) => (alias.endsWith("/") ? alias.slice(0, -1) : alias);

    function remove(owner: string, paths: GitObservationPaths): void {
      const index = indexes.get(paths.windows);
      if (!index) return;
      for (const alias of paths.aliases) {
        const key = keyFor(alias);
        const owners = index.owners.get(key);
        if (owners instanceof Set) {
          owners.delete(owner);
          if (owners.size === 1) index.owners.set(key, owners.values().next().value!);
        } else if (owners === owner) {
          index.owners.delete(key);
        }
      }
    }

    function add(owner: string, paths: GitObservationPaths): void {
      let index = indexes.get(paths.windows);
      if (!index) {
        index = { paths, owners: new Map() };
        indexes.set(paths.windows, index);
      }
      for (const alias of paths.aliases) {
        const key = keyFor(alias);
        const owners = index.owners.get(key);
        if (owners instanceof Set) owners.add(owner);
        else if (owners !== owner)
          index.owners.set(key, owners === undefined ? owner : new Set([owners, owner]));
      }
    }

    function find(candidate: string): Set<string> {
      const matches = new Set<string>();
      for (const { paths, owners } of indexes.values()) {
        const normalized = paths.normalizeEventPath(candidate);
        let current = keyFor(paths.windows ? normalized.toLowerCase() : normalized);
        for (;;) {
          const found = owners.get(current);
          if (typeof found === "string") matches.add(found);
          else if (found) for (const owner of found) matches.add(owner);
          const slash = current.lastIndexOf("/");
          if (slash < 0) break;
          current = current.slice(0, slash);
        }
      }
      return matches;
    }

    return { add, remove, find };
  }

  relative(candidate: string): string | null {
    const normalized = this.normalizeEventPath(candidate);
    const comparable = this.windows ? normalized.toLowerCase() : normalized;
    for (const alias of this.aliases) {
      if (comparable === alias) return "";
      const prefix = alias.endsWith("/") ? alias : `${alias}/`;
      if (comparable.startsWith(prefix)) {
        // Slice the original spelling, preserving case in ref names on Windows.
        return normalized.slice(prefix.length);
      }
    }
    return null;
  }

  // Compile excluded subtrees in every established root namespace. The event callback
  // only compares strings; neither an ignored root nor an event needs another realpath.
  createEventFilter(excludedRoots: Iterable<string>): (candidate: string) => boolean {
    const excluded: string[] = [];
    for (const root of excludedRoots) {
      const relative = this.relative(root);
      if (relative === null) continue;
      for (const alias of this.aliases) {
        const subtree = relative ? `${alias}/${relative}` : alias;
        excluded.push(this.windows ? subtree.toLowerCase() : subtree);
      }
    }
    const excludedMatcher = createPathContainmentMatcher({
      roots: excluded,
      compareAsWindows: this.windows,
    });
    return (candidate) => {
      const normalized = this.normalizeEventPath(candidate);
      const comparable = this.windows ? normalized.toLowerCase() : normalized;
      if (this.aliases.includes(comparable)) return false;
      return !excludedMatcher.matches(comparable);
    };
  }

  private normalizeEventPath(candidate: string): string {
    if (this.windows) return normalizePathPreservingCase(candidate, true).replaceAll("\\", "/");
    if (candidate.includes("/.") || candidate.includes("//") || candidate.endsWith("/"))
      return normalizePathPreservingCase(candidate, false);
    return candidate;
  }

  matches = (candidate: string): boolean => this.relative(candidate) === "";

  toWatchPath(candidate: string): string {
    const relative = this.relative(candidate);
    if (relative === null) return candidate;
    return relative ? `${this.root}${sep}${relative}` : this.root;
  }
}
