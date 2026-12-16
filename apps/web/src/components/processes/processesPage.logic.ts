import type {
  EnvironmentId,
  ProjectId,
  ResourceTelemetryProcess,
  ResourceTelemetrySnapshot,
  ResourceTelemetrySourceStatus,
  ThreadId,
} from "@t3tools/contracts";

export type ProcessSortMode = "sidebar" | "cpu" | "memory";

export interface ThreadProcessItem {
  readonly environmentId: EnvironmentId;
  readonly process: ResourceTelemetryProcess;
  /** Depth relative to this thread's own root processes (0 for top-level thread roots). */
  readonly relativeDepth: number;
  /** Direct children belonging to the same thread subtree. */
  readonly childPids: ReadonlyArray<number>;
}

export interface ThreadProcessSummary {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly threadId: ThreadId;
  readonly title: string | null;
  readonly projectId: ProjectId | null;
  readonly isPinned: boolean;
  readonly isSettled: boolean;
  readonly isSnoozed: boolean;
  readonly isWorking: boolean;
  readonly groupId: string | null;
  readonly groupName: string | null;
  readonly processCount: number;
  readonly agentCount: number;
  readonly terminalCount: number;
  readonly totalCpuPercent: number;
  readonly totalRssBytes: number;
  readonly totalPeakRssBytes: number;
  readonly totalIoReadBytesPerSecond: number;
  readonly totalIoWriteBytesPerSecond: number;
  readonly processes: ReadonlyArray<ThreadProcessItem>;
}

export interface ProcessGroupSection {
  readonly key: string;
  readonly kind: "pinned" | "project" | "section" | "other";
  readonly title: string;
  readonly projectKey?: string | undefined;
  readonly isScratch?: boolean | undefined;
  readonly threads: ReadonlyArray<ThreadProcessSummary>;
  readonly threadCount: number;
  readonly processCount: number;
  readonly totalCpuPercent: number;
  readonly totalRssBytes: number;
}

export interface SharedSystemProcessRow {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly process: ResourceTelemetryProcess;
  readonly relativeDepth: number;
  readonly childPids: ReadonlyArray<number>;
}

export interface ProcessesPageModel {
  readonly sections: ReadonlyArray<ProcessGroupSection>;
  readonly sharedAndSystem: ReadonlyArray<SharedSystemProcessRow>;
  readonly totals: {
    readonly threadCount: number;
    readonly threadProcessCount: number;
    readonly sharedAndSystemCount: number;
    readonly totalProcessCount: number;
    readonly totalCpuPercent: number;
    readonly totalRssBytes: number;
    readonly threadCpuPercent: number;
    readonly threadRssBytes: number;
  };
}

export interface EnvironmentTelemetryInput {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly snapshot: ResourceTelemetrySnapshot | null;
}

export interface ProcessThreadMetadata {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly projectId: ProjectId;
  readonly isPinned: boolean;
  readonly isSettled: boolean;
  readonly isSnoozed: boolean;
  readonly isWorking: boolean;
  readonly groupId: string | null;
  readonly groupName: string | null;
  /** Index in the sidebar's rendered thread order, when present. */
  readonly sidebarOrder: number | null;
}

export interface ProcessProjectGroupInput {
  readonly projectKey: string;
  readonly displayName: string;
  readonly isScratch: boolean;
  readonly memberProjectKeys: ReadonlySet<string>;
}

export interface BuildProcessesPageModelInput {
  readonly environments: ReadonlyArray<EnvironmentTelemetryInput>;
  readonly threadsByKey: ReadonlyMap<string, ProcessThreadMetadata>;
  readonly projectGroups: ReadonlyArray<ProcessProjectGroupInput>;
  readonly groupByProjects: boolean;
  readonly sortMode: ProcessSortMode;
  readonly searchQuery: string;
  readonly selectedEnvironmentId: EnvironmentId | "all";
  readonly sectionLabels: {
    readonly pinned: string;
    readonly active: string;
    readonly working: string;
    readonly snoozed: string;
    readonly settled: string;
    readonly other: string;
  };
}

export const HIGH_CPU_WARNING = 100;
export const HIGH_CPU_DANGER = 200;
export const HIGH_MEM_WARNING = 1024 ** 3;
export const HIGH_MEM_DANGER = 4 * 1024 ** 3;

export function processDisplayName(
  process: Pick<ResourceTelemetryProcess, "name" | "command">,
): string {
  if (process.name.trim().length > 0) return process.name;
  const firstToken = process.command.trim().split(/\s+/)[0] ?? process.command;
  const normalized = firstToken.replace(/^['"]|['"]$/g, "");
  return normalized.split(/[\\/]/).findLast((segment) => segment.length > 0) ?? normalized;
}

export function canSignalTelemetryProcess(process: ResourceTelemetryProcess): boolean {
  return (
    process.category === "server-child" ||
    process.category === "provider-root" ||
    process.category === "terminal-root"
  );
}

export function scopedProcessThreadKey(environmentId: EnvironmentId, threadId: ThreadId): string {
  return `${environmentId}:${threadId}`;
}

export function scopedProcessProjectKey(
  environmentId: EnvironmentId,
  projectId: ProjectId,
): string {
  return `${environmentId}:${projectId}`;
}

export function processRowKey(
  environmentId: EnvironmentId,
  process: Pick<ResourceTelemetryProcess, "identity">,
): string {
  return `${environmentId}:${process.identity.pid}:${process.identity.startTimeMs}`;
}

/** Formats process tree rows with relative depths within a single subset (e.g. one thread). */
function buildRelativeProcessTree(
  environmentId: EnvironmentId,
  processes: ReadonlyArray<ResourceTelemetryProcess>,
): ReadonlyArray<ThreadProcessItem> {
  if (processes.length === 0) return [];
  const byPid = new Map(processes.map((entry) => [entry.identity.pid, entry] as const));
  const childrenByParent = new Map<number, Array<ResourceTelemetryProcess>>();
  const roots: Array<ResourceTelemetryProcess> = [];

  for (const entry of processes) {
    if (entry.ppid > 0 && entry.ppid !== entry.identity.pid && byPid.has(entry.ppid)) {
      const siblings = childrenByParent.get(entry.ppid) ?? [];
      siblings.push(entry);
      childrenByParent.set(entry.ppid, siblings);
    } else {
      roots.push(entry);
    }
  }

  const sortPeers = (list: Array<ResourceTelemetryProcess>) =>
    list.sort(
      (left, right) =>
        right.cpuPercent - left.cpuPercent ||
        right.residentBytes - left.residentBytes ||
        left.identity.pid - right.identity.pid,
    );

  sortPeers(roots);
  for (const list of childrenByParent.values()) sortPeers(list);

  const ordered: Array<ThreadProcessItem> = [];
  const visited = new Set<number>();
  const visit = (entry: ResourceTelemetryProcess, depth: number) => {
    if (visited.has(entry.identity.pid)) return;
    visited.add(entry.identity.pid);
    const children = childrenByParent.get(entry.identity.pid) ?? [];
    ordered.push({
      environmentId,
      process: entry,
      relativeDepth: depth,
      childPids: children.map((child) => child.identity.pid),
    });
    for (const child of children) {
      visit(child, depth + 1);
    }
  };

  for (const root of roots) visit(root, 0);
  // Defensive pass for any cycle in pid/ppid.
  for (const entry of processes) visit(entry, 0);
  return ordered;
}

export interface ThreadDetailsProcessesSummary {
  readonly processes: ReadonlyArray<ThreadProcessItem>;
  readonly processCount: number;
  readonly agentCount: number;
  readonly terminalCount: number;
  readonly totalCpuPercent: number;
  readonly totalRssBytes: number;
  readonly monitorStatus: ResourceTelemetrySourceStatus | null;
}

/** Extracts live processes attributed to a single thread for the Thread Details row. */
export function extractThreadProcesses(
  environmentId: EnvironmentId,
  snapshot: ResourceTelemetrySnapshot | null,
  threadId: ThreadId,
): ThreadDetailsProcessesSummary {
  if (snapshot === null) {
    return {
      processes: [],
      processCount: 0,
      agentCount: 0,
      terminalCount: 0,
      totalCpuPercent: 0,
      totalRssBytes: 0,
      monitorStatus: null,
    };
  }
  const matching = snapshot.processes.filter((proc) => proc.threadId === threadId);
  const tree = buildRelativeProcessTree(environmentId, matching);
  let totalCpuPercent = 0;
  let totalRssBytes = 0;
  let agentCount = 0;
  let terminalCount = 0;
  for (const item of matching) {
    totalCpuPercent += item.cpuPercent;
    totalRssBytes += item.residentBytes;
    if (item.ownerKind === "terminal") terminalCount += 1;
    else agentCount += 1;
  }
  return {
    processes: tree,
    processCount: matching.length,
    agentCount,
    terminalCount,
    totalCpuPercent,
    totalRssBytes,
    monitorStatus: snapshot.health.native.status,
  };
}

export interface VisibleProcessTreeRow<
  T extends { readonly process: ResourceTelemetryProcess; readonly relativeDepth: number },
> {
  readonly item: T;
  readonly hiddenDescendantCount: number;
  readonly displayCpuPercent: number;
  readonly displayRssBytes: number;
}

/** Filters collapsed process subtrees and rolls hidden children's CPU/RAM into their collapsed parent. */
export function visibleRolledUpProcessTree<
  T extends {
    readonly environmentId: EnvironmentId;
    readonly process: ResourceTelemetryProcess;
    readonly relativeDepth: number;
  },
>(
  items: ReadonlyArray<T>,
  collapsedKeys: ReadonlySet<string>,
): ReadonlyArray<VisibleProcessTreeRow<T>> {
  const result: Array<VisibleProcessTreeRow<T>> = [];
  let index = 0;
  while (index < items.length) {
    const current = items[index]!;
    const key = processRowKey(current.environmentId, current.process);
    if (!collapsedKeys.has(key)) {
      result.push({
        item: current,
        hiddenDescendantCount: 0,
        displayCpuPercent: current.process.cpuPercent,
        displayRssBytes: current.process.residentBytes,
      });
      index += 1;
      continue;
    }

    let hiddenCount = 0;
    let rolledCpu = current.process.cpuPercent;
    let rolledRss = current.process.residentBytes;
    let cursor = index + 1;
    while (cursor < items.length && items[cursor]!.relativeDepth > current.relativeDepth) {
      hiddenCount += 1;
      rolledCpu += items[cursor]!.process.cpuPercent;
      rolledRss += items[cursor]!.process.residentBytes;
      cursor += 1;
    }
    result.push({
      item: current,
      hiddenDescendantCount: hiddenCount,
      displayCpuPercent: rolledCpu,
      displayRssBytes: rolledRss,
    });
    index = cursor;
  }
  return result;
}

function matchesSearch(
  query: string,
  parts: ReadonlyArray<string | number | null | undefined>,
): boolean {
  if (!query) return true;
  return parts.some(
    (part) => part !== null && part !== undefined && String(part).toLowerCase().includes(query),
  );
}

function compareThreadSummaries(
  left: ThreadProcessSummary,
  right: ThreadProcessSummary,
  sortMode: ProcessSortMode,
  sidebarOrderByKey: ReadonlyMap<string, number>,
): number {
  if (sortMode === "cpu") {
    return (
      right.totalCpuPercent - left.totalCpuPercent ||
      right.totalRssBytes - left.totalRssBytes ||
      left.threadId.localeCompare(right.threadId)
    );
  }
  if (sortMode === "memory") {
    return (
      right.totalRssBytes - left.totalRssBytes ||
      right.totalCpuPercent - left.totalCpuPercent ||
      left.threadId.localeCompare(right.threadId)
    );
  }
  const leftOrder = sidebarOrderByKey.get(
    scopedProcessThreadKey(left.environmentId, left.threadId),
  );
  const rightOrder = sidebarOrderByKey.get(
    scopedProcessThreadKey(right.environmentId, right.threadId),
  );
  if (leftOrder !== undefined && rightOrder !== undefined && leftOrder !== rightOrder) {
    return leftOrder - rightOrder;
  }
  if (leftOrder !== undefined) return -1;
  if (rightOrder !== undefined) return 1;
  return (
    right.totalCpuPercent - left.totalCpuPercent ||
    right.totalRssBytes - left.totalRssBytes ||
    left.threadId.localeCompare(right.threadId)
  );
}

/** Groups all live processes across connected environments matching the user's sidebar organization. */
export function buildProcessesPageModel(input: BuildProcessesPageModelInput): ProcessesPageModel {
  const normalizedQuery = input.searchQuery.trim().toLowerCase();
  const filteredEnvironments =
    input.selectedEnvironmentId === "all"
      ? input.environments
      : input.environments.filter((env) => env.environmentId === input.selectedEnvironmentId);

  const sidebarOrderByKey = new Map<string, number>();
  for (const [key, meta] of input.threadsByKey) {
    if (meta.sidebarOrder !== null) sidebarOrderByKey.set(key, meta.sidebarOrder);
  }

  const projectGroupByMemberKey = new Map<string, ProcessProjectGroupInput>();
  for (const group of input.projectGroups) {
    for (const memberKey of group.memberProjectKeys) {
      projectGroupByMemberKey.set(memberKey, group);
    }
  }

  const threadSummaries: Array<ThreadProcessSummary> = [];
  const sharedAndSystem: Array<SharedSystemProcessRow> = [];

  for (const env of filteredEnvironments) {
    if (env.snapshot === null) continue;
    const byThread = new Map<ThreadId, Array<ResourceTelemetryProcess>>();
    const unattributed: Array<ResourceTelemetryProcess> = [];

    for (const proc of env.snapshot.processes) {
      if (proc.threadId !== undefined) {
        const list = byThread.get(proc.threadId) ?? [];
        list.push(proc);
        byThread.set(proc.threadId, list);
      } else {
        unattributed.push(proc);
      }
    }

    for (const [threadId, procs] of byThread) {
      const key = scopedProcessThreadKey(env.environmentId, threadId);
      const meta = input.threadsByKey.get(key);
      const projectGroup =
        meta !== undefined
          ? projectGroupByMemberKey.get(scopedProcessProjectKey(env.environmentId, meta.projectId))
          : undefined;
      const matchesThreadOrProcess =
        !normalizedQuery ||
        matchesSearch(normalizedQuery, [
          meta?.title,
          threadId,
          projectGroup?.displayName,
          env.environmentLabel,
          meta?.groupName,
        ]) ||
        procs.some((proc) =>
          matchesSearch(normalizedQuery, [
            proc.name,
            proc.command,
            proc.identity.pid,
            proc.ownerLabel,
          ]),
        );
      if (!matchesThreadOrProcess) continue;

      const tree = buildRelativeProcessTree(env.environmentId, procs);
      let totalCpuPercent = 0;
      let totalRssBytes = 0;
      let totalPeakRssBytes = 0;
      let totalIoReadBytesPerSecond = 0;
      let totalIoWriteBytesPerSecond = 0;
      let agentCount = 0;
      let terminalCount = 0;
      for (const proc of procs) {
        totalCpuPercent += proc.cpuPercent;
        totalRssBytes += proc.residentBytes;
        totalPeakRssBytes += proc.peakResidentBytes;
        totalIoReadBytesPerSecond += proc.ioReadBytesPerSecond;
        totalIoWriteBytesPerSecond += proc.ioWriteBytesPerSecond;
        if (proc.ownerKind === "terminal") terminalCount += 1;
        else agentCount += 1;
      }

      threadSummaries.push({
        environmentId: env.environmentId,
        environmentLabel: env.environmentLabel,
        threadId,
        title: meta?.title ?? null,
        projectId: meta?.projectId ?? null,
        isPinned: meta?.isPinned ?? false,
        isSettled: meta?.isSettled ?? false,
        isSnoozed: meta?.isSnoozed ?? false,
        isWorking: meta?.isWorking ?? false,
        groupId: meta?.groupId ?? null,
        groupName: meta?.groupName ?? null,
        processCount: procs.length,
        agentCount,
        terminalCount,
        totalCpuPercent,
        totalRssBytes,
        totalPeakRssBytes,
        totalIoReadBytesPerSecond,
        totalIoWriteBytesPerSecond,
        processes: tree,
      });
    }

    const filteredUnattributed = normalizedQuery
      ? unattributed.filter((proc) =>
          matchesSearch(normalizedQuery, [
            proc.name,
            proc.command,
            proc.identity.pid,
            proc.ownerLabel,
            proc.category,
            env.environmentLabel,
          ]),
        )
      : unattributed;
    for (const item of buildRelativeProcessTree(env.environmentId, filteredUnattributed)) {
      sharedAndSystem.push({
        environmentId: env.environmentId,
        environmentLabel: env.environmentLabel,
        process: item.process,
        relativeDepth: item.relativeDepth,
        childPids: item.childPids,
      });
    }
  }

  const sectionBuckets = new Map<
    string,
    {
      readonly key: string;
      readonly kind: ProcessGroupSection["kind"];
      readonly title: string;
      readonly projectKey?: string | undefined;
      readonly isScratch?: boolean | undefined;
      readonly order: number;
      readonly threads: Array<ThreadProcessSummary>;
    }
  >();

  const projectOrderByKey = new Map(
    input.projectGroups.map((group, index) => [group.projectKey, index] as const),
  );

  const addToBucket = (
    bucket: {
      readonly key: string;
      readonly kind: ProcessGroupSection["kind"];
      readonly title: string;
      readonly projectKey?: string | undefined;
      readonly isScratch?: boolean | undefined;
      readonly order: number;
    },
    thread: ThreadProcessSummary,
  ) => {
    const existing = sectionBuckets.get(bucket.key);
    if (existing !== undefined) {
      existing.threads.push(thread);
    } else {
      sectionBuckets.set(bucket.key, { ...bucket, threads: [thread] });
    }
  };

  for (const thread of threadSummaries) {
    if (thread.isPinned) {
      addToBucket(
        {
          key: "pinned",
          kind: "pinned",
          title: input.sectionLabels.pinned,
          order: -100,
        },
        thread,
      );
      continue;
    }

    if (input.groupByProjects) {
      const projectGroup =
        thread.projectId === null
          ? undefined
          : projectGroupByMemberKey.get(
              scopedProcessProjectKey(thread.environmentId, thread.projectId),
            );
      if (projectGroup !== undefined) {
        addToBucket(
          {
            key: `project:${projectGroup.projectKey}`,
            kind: "project",
            title: projectGroup.displayName,
            projectKey: projectGroup.projectKey,
            isScratch: projectGroup.isScratch,
            order: projectOrderByKey.get(projectGroup.projectKey) ?? 1_000,
          },
          thread,
        );
      } else {
        addToBucket(
          {
            key: "other",
            kind: "other",
            title: input.sectionLabels.other,
            order: 10_000,
          },
          thread,
        );
      }
      continue;
    }

    if (thread.isSettled) {
      addToBucket(
        { key: "section:settled", kind: "section", title: input.sectionLabels.settled, order: 40 },
        thread,
      );
    } else if (thread.isSnoozed) {
      addToBucket(
        { key: "section:snoozed", kind: "section", title: input.sectionLabels.snoozed, order: 30 },
        thread,
      );
    } else if (thread.isWorking) {
      addToBucket(
        { key: "section:working", kind: "section", title: input.sectionLabels.working, order: 20 },
        thread,
      );
    } else if (thread.title !== null) {
      addToBucket(
        { key: "section:active", kind: "section", title: input.sectionLabels.active, order: 10 },
        thread,
      );
    } else {
      addToBucket(
        { key: "other", kind: "other", title: input.sectionLabels.other, order: 50 },
        thread,
      );
    }
  }

  const sections: Array<ProcessGroupSection> = [...sectionBuckets.values()]
    .map((bucket) => {
      const threads = bucket.threads.toSorted((left, right) =>
        compareThreadSummaries(left, right, input.sortMode, sidebarOrderByKey),
      );
      return {
        key: bucket.key,
        kind: bucket.kind,
        title: bucket.title,
        ...(bucket.projectKey === undefined ? {} : { projectKey: bucket.projectKey }),
        ...(bucket.isScratch === undefined ? {} : { isScratch: bucket.isScratch }),
        threads,
        threadCount: threads.length,
        processCount: threads.reduce((sum, item) => sum + item.processCount, 0),
        totalCpuPercent: threads.reduce((sum, item) => sum + item.totalCpuPercent, 0),
        totalRssBytes: threads.reduce((sum, item) => sum + item.totalRssBytes, 0),
        order: bucket.order,
      };
    })
    .toSorted((left, right) => {
      if (input.sortMode === "cpu") {
        return (
          right.totalCpuPercent - left.totalCpuPercent ||
          right.totalRssBytes - left.totalRssBytes ||
          left.order - right.order
        );
      }
      if (input.sortMode === "memory") {
        return (
          right.totalRssBytes - left.totalRssBytes ||
          right.totalCpuPercent - left.totalCpuPercent ||
          left.order - right.order
        );
      }
      return left.order - right.order || left.title.localeCompare(right.title);
    })
    .map(({ order: _order, ...section }) => section);

  const threadProcessCount = threadSummaries.reduce((sum, item) => sum + item.processCount, 0);
  const threadCpuPercent = threadSummaries.reduce((sum, item) => sum + item.totalCpuPercent, 0);
  const threadRssBytes = threadSummaries.reduce((sum, item) => sum + item.totalRssBytes, 0);
  const sharedCpuPercent = sharedAndSystem.reduce((sum, item) => sum + item.process.cpuPercent, 0);
  const sharedRssBytes = sharedAndSystem.reduce((sum, item) => sum + item.process.residentBytes, 0);

  return {
    sections,
    sharedAndSystem,
    totals: {
      threadCount: threadSummaries.length,
      threadProcessCount,
      sharedAndSystemCount: sharedAndSystem.length,
      totalProcessCount: threadProcessCount + sharedAndSystem.length,
      totalCpuPercent: threadCpuPercent + sharedCpuPercent,
      totalRssBytes: threadRssBytes + sharedRssBytes,
      threadCpuPercent,
      threadRssBytes,
    },
  };
}
