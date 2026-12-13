import type { AggregatedAgent } from "@/hooks/use-aggregated-agents";
import { isSidebarActiveAgent } from "@/utils/sidebar-agent-state";

/**
 * Derives the project key for grouping agents.
 * For worktrees, returns the parent repo path.
 * For regular repos/directories, returns the cwd.
 */
export function deriveProjectKey(cwd: string): string {
  const worktreeMarker = ".paseo/worktrees/";
  const idx = cwd.indexOf(worktreeMarker);
  if (idx !== -1) {
    // Return parent repo path (before .paseo/worktrees/)
    return cwd.slice(0, idx).replace(/\/$/, "");
  }
  return cwd;
}

/**
 * Produces a stable grouping key from a git remote URL.
 *
 * Waterfall:
 * - Prefer a GitHub key (normalizes SSH/HTTPS to the same key).
 * - Fallback to a generic host/path key (still normalized across SSH/HTTPS).
 */
export function deriveRemoteProjectKey(remoteUrl: string | null): string | null {
  if (!remoteUrl) {
    return null;
  }

  const trimmed = remoteUrl.trim();
  if (!trimmed) {
    return null;
  }

  // Support the common forms:
  // - git@github.com:owner/repo.git
  // - https://github.com/owner/repo(.git)
  // - ssh://git@github.com/owner/repo(.git)
  let host: string | null = null;
  let path: string | null = null;

  // SSH scp-like form: user@host:owner/repo(.git)
  const scpLike = trimmed.match(/^[^@]+@([^:]+):(.+)$/);
  if (scpLike) {
    host = scpLike[1] ?? null;
    path = scpLike[2] ?? null;
  } else if (trimmed.includes("://")) {
    try {
      const parsed = new URL(trimmed);
      host = parsed.hostname || null;
      path = parsed.pathname ? parsed.pathname.replace(/^\//, "") : null;
    } catch {
      // Fall through to best-effort parsing below.
    }
  }

  if (!host || !path) {
    return null;
  }

  let cleanedPath = path.trim().replace(/^\/+/, "").replace(/\/+$/, "");
  if (cleanedPath.endsWith(".git")) {
    cleanedPath = cleanedPath.slice(0, -4);
  }

  // Best-effort: owner/repo is the common case.
  // If the path is longer (e.g. groups/subgroups/repo), still keep it.
  if (!cleanedPath.includes("/")) {
    return null;
  }

  const cleanedHost = host.toLowerCase();

  // GitHub normalization: treat github.com as a special "well-known" host to
  // match the intended UX: group by repo even across different local worktrees.
  if (cleanedHost === "github.com") {
    return `remote:github.com/${cleanedPath}`;
  }

  return `remote:${cleanedHost}/${cleanedPath}`;
}

/**
 * Extracts the repo name from a git remote URL.
 * Examples:
 *   git@github.com:anthropics/claude-code.git -> anthropics/claude-code
 *   https://github.com/anthropics/claude-code.git -> anthropics/claude-code
 *   https://github.com/anthropics/claude-code -> anthropics/claude-code
 */
export function parseRepoNameFromRemoteUrl(remoteUrl: string | null): string | null {
  if (!remoteUrl) {
    return null;
  }

  let cleaned = remoteUrl;

  // Handle SSH format: git@github.com:owner/repo.git
  if (cleaned.startsWith("git@")) {
    const colonIdx = cleaned.indexOf(":");
    if (colonIdx !== -1) {
      cleaned = cleaned.slice(colonIdx + 1);
    }
  }
  // Handle HTTPS format: https://github.com/owner/repo.git
  else if (cleaned.includes("://")) {
    const urlPath = cleaned.split("://")[1];
    if (urlPath) {
      // Remove host (e.g., github.com/)
      const slashIdx = urlPath.indexOf("/");
      if (slashIdx !== -1) {
        cleaned = urlPath.slice(slashIdx + 1);
      }
    }
  }

  // Remove .git suffix
  if (cleaned.endsWith(".git")) {
    cleaned = cleaned.slice(0, -4);
  }

  // Should be in format owner/repo now
  if (cleaned.includes("/")) {
    return cleaned;
  }

  return null;
}

/**
 * Extracts just the repo name (without owner) from a remote URL.
 * Examples:
 *   git@github.com:anthropics/claude-code.git -> claude-code
 */
export function parseRepoShortNameFromRemoteUrl(remoteUrl: string | null): string | null {
  const fullName = parseRepoNameFromRemoteUrl(remoteUrl);
  if (!fullName) {
    return null;
  }
  const parts = fullName.split("/");
  return parts[parts.length - 1] || null;
}

/**
 * Extracts the project name from a path (last segment).
 */
export function deriveProjectName(projectKey: string): string {
  const githubRemotePrefix = "remote:github.com/";
  if (projectKey.startsWith(githubRemotePrefix)) {
    return projectKey.slice(githubRemotePrefix.length) || projectKey;
  }
  const segments = projectKey.split("/").filter(Boolean);
  return segments[segments.length - 1] || projectKey;
}

/**
 * Formats a project name for display in the UI.
 *
 * - GitHub remotes show owner/repo
 * - Other remotes show the remote path when possible
 * - Local projects prefer the provided projectName, then fallback to cwd tail
 */
export function deriveProjectDisplayName(input: {
  projectKey: string;
  projectName: string;
}): string {
  const githubPrefix = "remote:github.com/";
  if (input.projectKey.startsWith(githubPrefix)) {
    return input.projectKey.slice(githubPrefix.length);
  }

  if (input.projectKey.startsWith("remote:")) {
    const withoutPrefix = input.projectKey.slice("remote:".length);
    const slashIdx = withoutPrefix.indexOf("/");
    if (slashIdx >= 0) {
      const remotePath = withoutPrefix.slice(slashIdx + 1).trim();
      if (remotePath.length > 0) {
        return remotePath;
      }
    }
    return withoutPrefix;
  }

  const trimmedProjectName = input.projectName.trim();
  if (trimmedProjectName.length > 0) {
    return trimmedProjectName;
  }

  const normalized = input.projectKey.replace(/\\/g, "/").replace(/\/+$/, "");
  const segments = normalized.split("/").filter(Boolean);
  return segments[segments.length - 1] ?? input.projectKey;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const DATE_GROUP_LABELS = ["Recent", "Yesterday", "This week", "This month", "Older"] as const;

interface DateGroupCutoffs {
  recent: number;
  yesterday: number;
  thisWeek: number;
  thisMonth: number;
}

function findCutoffForMaxDiffDays(
  year: number,
  month: number,
  day: number,
  todayMs: number,
  maxDiffDays: number,
): number {
  const limitMs = (maxDiffDays + 1) * MS_PER_DAY;
  for (let offset = maxDiffDays + 1; offset >= maxDiffDays - 1; offset--) {
    const candidate = new Date(year, month, day - offset).getTime();
    if (todayMs - candidate < limitMs) {
      return candidate;
    }
  }
  return new Date(year, month, day - maxDiffDays).getTime();
}

function computeDateGroupCutoffs(now: Date | number): DateGroupCutoffs {
  const nowDate = typeof now === "number" ? new Date(now) : now;
  const year = nowDate.getFullYear();
  const month = nowDate.getMonth();
  const day = nowDate.getDate();
  const todayMs = new Date(year, month, day).getTime();
  const yesterdayMidnight = new Date(year, month, day - 1).getTime();
  const yesterdayCutoff = yesterdayMidnight >= todayMs - MS_PER_DAY ? yesterdayMidnight : todayMs;

  return {
    recent: todayMs,
    yesterday: yesterdayCutoff,
    thisWeek: findCutoffForMaxDiffDays(year, month, day, todayMs, 7),
    thisMonth: findCutoffForMaxDiffDays(year, month, day, todayMs, 30),
  };
}

function classifyDateGroupIndex(time: number, cutoffs: DateGroupCutoffs): number {
  if (time >= cutoffs.recent) {
    return 0;
  }
  if (time >= cutoffs.yesterday) {
    return 1;
  }
  if (time >= cutoffs.thisWeek) {
    return 2;
  }
  if (time >= cutoffs.thisMonth) {
    return 3;
  }
  return 4;
}

/**
 * Determines the date group label for an agent based on lastActivityAt.
 */
export function deriveDateGroup(lastActivityAt: Date, now: Date | number = Date.now()): string {
  const cutoffs = computeDateGroupCutoffs(now);
  return DATE_GROUP_LABELS[classifyDateGroupIndex(lastActivityAt.getTime(), cutoffs)]!;
}

export interface ProjectGroup {
  projectKey: string;
  projectName: string;
  agents: AggregatedAgent[];
  /** Number of truly active agents (running, needs input, or requires attention) */
  activeCount: number;
  /** Total agents before any limit was applied */
  totalCount: number;
}

export interface DateGroup {
  label: string;
  agents: AggregatedAgent[];
}

export interface GroupedAgents {
  activeGroups: ProjectGroup[];
  inactiveGroups: DateGroup[];
}

const ACTIVE_GRACE_PERIOD_MS = 2 * 24 * 60 * 60 * 1000; // 2 days (temporary for screenshots)

interface GroupAgentsOptions {
  /**
   * Optional function to read a remote URL for an agent.
   * If present and a remote URL is available, agents are grouped by remote.
   */
  getRemoteUrl?: (agent: AggregatedAgent) => string | null;
}

const MAX_INACTIVE_PER_PROJECT = 5;

/**
 * Groups agents into active (by project) and inactive (by date) sections.
 * Active = running, needs input, requires attention, or had activity within the grace period.
 *
 * Within each project group:
 * - All truly active agents (running/needs input/requires attention) are always shown
 * - Recently active (within grace period but not truly active) are limited to MAX_INACTIVE_PER_PROJECT
 */
function activityStatus(agent: AggregatedAgent): AggregatedAgent["status"] {
  if (agent.turn.phase !== "idle") return "running";
  return agent.status === "running" ? "idle" : agent.status;
}

interface ActiveAgentStateInput {
  status: AggregatedAgent["status"];
  backgroundWork: AggregatedAgent["backgroundWork"];
  waitingOn: AggregatedAgent["waitingOn"];
  requiresAttention: AggregatedAgent["requiresAttention"];
  attentionReason: AggregatedAgent["attentionReason"];
  pendingPermissionCount: AggregatedAgent["pendingPermissionCount"];
}

function isAgentTrulyActive(agent: AggregatedAgent, scratch: ActiveAgentStateInput): boolean {
  scratch.status = activityStatus(agent);
  scratch.backgroundWork = agent.backgroundWork;
  scratch.waitingOn = agent.waitingOn;
  scratch.requiresAttention = agent.requiresAttention;
  scratch.attentionReason = agent.attentionReason;
  scratch.pendingPermissionCount = agent.pendingPermissionCount;
  return isSidebarActiveAgent(scratch);
}

interface TimedAgent {
  agent: AggregatedAgent;
  time: number;
}

interface ProjectActivityBucket {
  trulyActive: TimedAgent[];
  topRecentAgents: AggregatedAgent[];
  topRecentTimes: number[];
  recentlyActiveCount: number;
}

function byTimedActivityDescending(a: TimedAgent, b: TimedAgent): number {
  return b.time - a.time;
}

function insertTopRecent(
  bucket: ProjectActivityBucket,
  agent: AggregatedAgent,
  time: number,
): void {
  bucket.recentlyActiveCount++;
  const times = bucket.topRecentTimes;
  const agents = bucket.topRecentAgents;
  const len = times.length;

  if (len === MAX_INACTIVE_PER_PROJECT && !(time > times[MAX_INACTIVE_PER_PROJECT - 1]!)) {
    return;
  }

  let pos = len < MAX_INACTIVE_PER_PROJECT ? len : MAX_INACTIVE_PER_PROJECT - 1;
  while (pos > 0 && times[pos - 1]! < time) {
    times[pos] = times[pos - 1]!;
    agents[pos] = agents[pos - 1]!;
    pos--;
  }
  times[pos] = time;
  agents[pos] = agent;
}

function mergeSortedAgents(
  trulyActive: TimedAgent[],
  topRecentAgents: AggregatedAgent[],
  topRecentTimes: number[],
): AggregatedAgent[] {
  const activeLen = trulyActive.length;
  const recentLen = topRecentAgents.length;

  if (activeLen === 0) {
    return topRecentAgents;
  }

  if (activeLen > 1) {
    trulyActive.sort(byTimedActivityDescending);
  }

  if (recentLen === 0) {
    const result: AggregatedAgent[] = [];
    for (let i = 0; i < activeLen; i++) {
      result.push(trulyActive[i]!.agent);
    }
    return result;
  }

  const combined: AggregatedAgent[] = [];
  let i = 0;
  let j = 0;

  while (i < activeLen && j < recentLen) {
    if (trulyActive[i]!.time >= topRecentTimes[j]!) {
      combined.push(trulyActive[i++]!.agent);
    } else {
      combined.push(topRecentAgents[j++]!);
    }
  }

  while (i < activeLen) {
    combined.push(trulyActive[i++]!.agent);
  }

  while (j < recentLen) {
    combined.push(topRecentAgents[j++]!);
  }

  return combined;
}

interface TimedProjectGroup {
  group: ProjectGroup;
  mostRecent: number;
}

function byMostRecentDescending(a: TimedProjectGroup, b: TimedProjectGroup): number {
  return b.mostRecent - a.mostRecent;
}

function buildActiveProjectGroups(projectMap: Map<string, ProjectActivityBucket>): ProjectGroup[] {
  const groupCount = projectMap.size;
  if (groupCount === 0) {
    return [];
  }

  const timedGroups: TimedProjectGroup[] = [];

  for (const [projectKey, bucket] of projectMap) {
    const { trulyActive, topRecentAgents, topRecentTimes, recentlyActiveCount } = bucket;
    const combinedAgents = mergeSortedAgents(trulyActive, topRecentAgents, topRecentTimes);

    let mostRecent = 0;
    if (trulyActive.length > 0 && topRecentTimes.length > 0) {
      mostRecent =
        trulyActive[0]!.time >= topRecentTimes[0]! ? trulyActive[0]!.time : topRecentTimes[0]!;
    } else if (trulyActive.length > 0) {
      mostRecent = trulyActive[0]!.time;
    } else if (topRecentTimes.length > 0) {
      mostRecent = topRecentTimes[0]!;
    }

    timedGroups.push({
      group: {
        projectKey,
        projectName: deriveProjectName(projectKey),
        agents: combinedAgents,
        activeCount: trulyActive.length,
        totalCount: trulyActive.length + recentlyActiveCount,
      },
      mostRecent,
    });
  }

  if (groupCount > 1) {
    timedGroups.sort(byMostRecentDescending);
  }

  const activeGroups: ProjectGroup[] = [];
  for (let i = 0; i < groupCount; i++) {
    activeGroups.push(timedGroups[i]!.group);
  }
  return activeGroups;
}

function buildInactiveDateGroups(inactiveBuckets: TimedAgent[][]): DateGroup[] {
  const inactiveGroups: DateGroup[] = [];
  for (let b = 0; b < DATE_GROUP_LABELS.length; b++) {
    const bucket = inactiveBuckets[b]!;
    const len = bucket.length;
    if (len === 0) {
      continue;
    }

    if (len > 1) {
      bucket.sort(byTimedActivityDescending);
    }

    const sortedAgents: AggregatedAgent[] = [];
    for (let i = 0; i < len; i++) {
      sortedAgents.push(bucket[i]!.agent);
    }

    inactiveGroups.push({
      label: DATE_GROUP_LABELS[b]!,
      agents: sortedAgents,
    });
  }
  return inactiveGroups;
}

function resolveProjectKey(
  agent: AggregatedAgent,
  getRemoteUrl: ((agent: AggregatedAgent) => string | null) | undefined,
  remoteKeyCache: Map<string, string | null> | null,
): string {
  if (!getRemoteUrl) {
    return deriveProjectKey(agent.cwd);
  }

  const remoteUrl = getRemoteUrl(agent);
  if (!remoteUrl) {
    return deriveProjectKey(agent.cwd);
  }

  let remoteKey = remoteKeyCache!.get(remoteUrl);
  if (remoteKey === undefined) {
    remoteKey = deriveRemoteProjectKey(remoteUrl);
    remoteKeyCache!.set(remoteUrl, remoteKey);
  }
  return remoteKey ?? deriveProjectKey(agent.cwd);
}

export function groupAgents(
  agents: AggregatedAgent[],
  options?: GroupAgentsOptions,
): GroupedAgents {
  if (agents.length === 0) {
    return { activeGroups: [], inactiveGroups: [] };
  }

  const now = Date.now();
  const getRemoteUrl = options?.getRemoteUrl;
  const remoteKeyCache = getRemoteUrl ? new Map<string, string | null>() : null;
  const projectMap = new Map<string, ProjectActivityBucket>();
  const inactiveBuckets: TimedAgent[][] = [[], [], [], [], []];
  let dateCutoffs: DateGroupCutoffs | null = null;
  const stateInput: ActiveAgentStateInput = {
    status: "idle",
    backgroundWork: undefined,
    waitingOn: undefined,
    requiresAttention: false,
    attentionReason: null,
    pendingPermissionCount: 0,
  };

  for (let i = 0; i < agents.length; i++) {
    const agent = agents[i]!;
    const time = agent.lastActivityAt.getTime();

    if (agent.archivedAt) {
      if (dateCutoffs === null) {
        dateCutoffs = computeDateGroupCutoffs(now);
      }
      inactiveBuckets[classifyDateGroupIndex(time, dateCutoffs)]!.push({ agent, time });
      continue;
    }

    const isRecentlyActive = now - time < ACTIVE_GRACE_PERIOD_MS;
    const trulyActive = isAgentTrulyActive(agent, stateInput);

    if (trulyActive || isRecentlyActive) {
      const projectKey = resolveProjectKey(agent, getRemoteUrl, remoteKeyCache);

      let bucket = projectMap.get(projectKey);
      if (!bucket) {
        bucket = {
          trulyActive: [],
          topRecentAgents: [],
          topRecentTimes: [],
          recentlyActiveCount: 0,
        };
        projectMap.set(projectKey, bucket);
      }

      if (trulyActive) {
        bucket.trulyActive.push({ agent, time });
      } else {
        insertTopRecent(bucket, agent, time);
      }
    } else {
      if (dateCutoffs === null) {
        dateCutoffs = computeDateGroupCutoffs(now);
      }
      inactiveBuckets[classifyDateGroupIndex(time, dateCutoffs)]!.push({ agent, time });
    }
  }

  const activeGroups = buildActiveProjectGroups(projectMap);
  const inactiveGroups = buildInactiveDateGroups(inactiveBuckets);
  return { activeGroups, inactiveGroups };
}
