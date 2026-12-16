import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
  type ResourceTelemetryProcess,
  type ResourceTelemetrySnapshot,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import {
  buildProcessesPageModel,
  extractThreadProcesses,
  processRowKey,
  scopedProcessProjectKey,
  scopedProcessThreadKey,
  visibleRolledUpProcessTree,
  type ProcessProjectGroupInput,
  type ProcessThreadMetadata,
} from "./processesPage.logic";

const ENV_LOCAL = EnvironmentId.make("env:local");
const ENV_REMOTE = EnvironmentId.make("env:remote");
const PROJECT_A = ProjectId.make("proj:a");
const PROJECT_B = ProjectId.make("proj:b");
const THREAD_PINNED = ThreadId.make("thread:pinned");
const THREAD_A = ThreadId.make("thread:a");
const THREAD_B = ThreadId.make("thread:b");
const SEEN_AT = DateTime.makeUnsafe("2026-12-16T12:00:00.000Z");

const EMPTY_AGG = {
  processCount: 0,
  currentCpuPercent: 0,
  cpuTimeMs: 0,
  currentRssBytes: 0,
  peakRssBytes: 0,
  ioReadBytes: 0,
  ioWriteBytes: 0,
  ioReadBytesPerSecond: 0,
  ioWriteBytesPerSecond: 0,
  processStarts: 0,
  processExits: 0,
};

function proc({
  pid,
  ...rest
}: Partial<ResourceTelemetryProcess> & {
  readonly pid: number;
  readonly ppid: number;
  readonly name: string;
}): ResourceTelemetryProcess {
  return {
    identity: { pid, startTimeMs: 1_000 },
    childPids: [],
    depth: 1,
    command: rest.name,
    status: "Running",
    category: "server-child",
    cpuPercent: 0,
    cpuTimeMs: 0,
    residentBytes: 0,
    peakResidentBytes: 0,
    virtualBytes: 0,
    ioReadBytes: 0,
    ioWriteBytes: 0,
    ioReadBytesPerSecond: 0,
    ioWriteBytesPerSecond: 0,
    ioSemantics: "storage",
    runTimeMs: 5_000,
    firstSeenAt: SEEN_AT,
    lastSeenAt: SEEN_AT,
    ...rest,
  };
}

function snapshot(processes: ReadonlyArray<ResourceTelemetryProcess>): ResourceTelemetrySnapshot {
  return {
    readAt: SEEN_AT,
    sampleIntervalMs: 1_000,
    processes: [...processes],
    groups: { backend: EMPTY_AGG, electron: EMPTY_AGG, monitor: EMPTY_AGG, allT3: EMPTY_AGG },
    power: {
      source: "unknown",
      idle: "unknown",
      idleSeconds: null,
      locked: "unknown",
      suspended: false,
      onBattery: "unknown",
      lowPowerMode: "unknown",
      thermalState: "unknown",
      stale: true,
      updatedAt: SEEN_AT,
    },
    speedLimitPercent: Option.none(),
    attribution: { readAt: SEEN_AT, entries: [] },
    health: {
      native: { status: "healthy", lastSampleAt: Option.some(SEEN_AT), lastError: Option.none() },
      desktop: { status: "unavailable", lastSampleAt: Option.none(), lastError: Option.none() },
      sidecarVersion: Option.some(TrimmedNonEmptyString.make("0.1.0")),
      sidecarPid: Option.some(999),
      restartCount: 0,
      collectionDurationMicros: 100,
      scannedProcessCount: processes.length,
      retainedProcessCount: processes.length,
      inaccessibleProcessCount: 0,
    },
  };
}

const SECTION_LABELS = {
  pinned: "Pinned",
  active: "Active",
  working: "Working",
  snoozed: "Snoozed",
  settled: "Settled",
  other: "Other threads",
};

describe("processesPage.logic", () => {
  it("groups threads in sidebar project order and supports CPU/RAM sorting", () => {
    const threadsByKey = new Map<string, ProcessThreadMetadata>([
      [
        scopedProcessThreadKey(ENV_LOCAL, THREAD_PINNED),
        {
          environmentId: ENV_LOCAL,
          threadId: THREAD_PINNED,
          title: "Pinned chat",
          projectId: PROJECT_B,
          isPinned: true,
          isSettled: false,
          isSnoozed: false,
          isWorking: false,
          groupId: null,
          groupName: null,
          sidebarOrder: 0,
        },
      ],
      [
        scopedProcessThreadKey(ENV_LOCAL, THREAD_A),
        {
          environmentId: ENV_LOCAL,
          threadId: THREAD_A,
          title: "Light thread",
          projectId: PROJECT_A,
          isPinned: false,
          isSettled: false,
          isSnoozed: false,
          isWorking: false,
          groupId: null,
          groupName: null,
          sidebarOrder: 1,
        },
      ],
      [
        scopedProcessThreadKey(ENV_REMOTE, THREAD_B),
        {
          environmentId: ENV_REMOTE,
          threadId: THREAD_B,
          title: "Heavy compiler",
          projectId: PROJECT_B,
          isPinned: false,
          isSettled: false,
          isSnoozed: false,
          isWorking: true,
          groupId: null,
          groupName: null,
          sidebarOrder: 2,
        },
      ],
    ]);

    const projectGroups: ReadonlyArray<ProcessProjectGroupInput> = [
      {
        projectKey: "group:a",
        displayName: "Alpha",
        isScratch: false,
        memberProjectKeys: new Set([scopedProcessProjectKey(ENV_LOCAL, PROJECT_A)]),
      },
      {
        projectKey: "group:b",
        displayName: "Beta",
        isScratch: false,
        memberProjectKeys: new Set([
          scopedProcessProjectKey(ENV_LOCAL, PROJECT_B),
          scopedProcessProjectKey(ENV_REMOTE, PROJECT_B),
        ]),
      },
    ];

    const environments = [
      {
        environmentId: ENV_LOCAL,
        environmentLabel: "omarchy",
        snapshot: snapshot([
          proc({
            pid: 10,
            ppid: 1,
            name: "node",
            category: "server",
            cpuPercent: 2,
            residentBytes: 100,
          }),
          proc({
            pid: 20,
            ppid: 10,
            name: "claude",
            category: "provider-root",
            threadId: THREAD_PINNED,
            ownerKind: "agent",
            ownerLabel: TrimmedNonEmptyString.make("claude"),
            cpuPercent: 5,
            residentBytes: 500,
          }),
          proc({
            pid: 30,
            ppid: 10,
            name: "claude",
            category: "provider-root",
            threadId: THREAD_A,
            ownerKind: "agent",
            ownerLabel: TrimmedNonEmptyString.make("claude"),
            cpuPercent: 10,
            residentBytes: 2_000,
          }),
        ]),
      },
      {
        environmentId: ENV_REMOTE,
        environmentLabel: "boxes",
        snapshot: snapshot([
          proc({
            pid: 40,
            ppid: 1,
            name: "cargo",
            category: "server-child",
            threadId: THREAD_B,
            ownerKind: "agent",
            ownerLabel: TrimmedNonEmptyString.make("codex"),
            cpuPercent: 240,
            residentBytes: 1_000,
          }),
        ]),
      },
    ];

    const sidebarOrder = buildProcessesPageModel({
      environments,
      threadsByKey,
      projectGroups,
      groupByProjects: true,
      sortMode: "sidebar",
      searchQuery: "",
      selectedEnvironmentId: "all",
      sectionLabels: SECTION_LABELS,
    });
    expect(sidebarOrder.sections.map((section) => section.title)).toEqual([
      "Pinned",
      "Alpha",
      "Beta",
    ]);
    expect(sidebarOrder.sharedAndSystem.map((row) => row.process.identity.pid)).toEqual([10]);
    expect(sidebarOrder.totals.threadCount).toBe(3);
    expect(sidebarOrder.totals.totalCpuPercent).toBe(257);

    const byCpu = buildProcessesPageModel({
      environments,
      threadsByKey,
      projectGroups,
      groupByProjects: true,
      sortMode: "cpu",
      searchQuery: "",
      selectedEnvironmentId: "all",
      sectionLabels: SECTION_LABELS,
    });
    expect(byCpu.sections.map((section) => section.title)).toEqual(["Beta", "Alpha", "Pinned"]);

    const byMemory = buildProcessesPageModel({
      environments,
      threadsByKey,
      projectGroups,
      groupByProjects: true,
      sortMode: "memory",
      searchQuery: "",
      selectedEnvironmentId: "all",
      sectionLabels: SECTION_LABELS,
    });
    expect(byMemory.sections.map((section) => section.title)).toEqual(["Alpha", "Beta", "Pinned"]);
  });

  it("extracts per-thread tree and rolls hidden descendants into collapsed rows", () => {
    const snap = snapshot([
      proc({
        pid: 100,
        ppid: 1,
        name: "claude",
        category: "provider-root",
        threadId: THREAD_A,
        ownerKind: "agent",
        cpuPercent: 10,
        residentBytes: 200,
      }),
      proc({
        pid: 101,
        ppid: 100,
        name: "sh",
        threadId: THREAD_A,
        ownerKind: "agent",
        cpuPercent: 2,
        residentBytes: 50,
      }),
      proc({
        pid: 102,
        ppid: 101,
        name: "rustc",
        threadId: THREAD_A,
        ownerKind: "agent",
        cpuPercent: 95,
        residentBytes: 800,
      }),
      proc({
        pid: 200,
        ppid: 1,
        name: "zsh",
        category: "terminal-root",
        threadId: THREAD_A,
        ownerKind: "terminal",
        cpuPercent: 1,
        residentBytes: 30,
      }),
    ]);

    const summary = extractThreadProcesses(ENV_LOCAL, snap, THREAD_A);
    expect(summary.processCount).toBe(4);
    expect(summary.agentCount).toBe(3);
    expect(summary.terminalCount).toBe(1);
    expect(summary.totalCpuPercent).toBe(108);
    expect(summary.totalRssBytes).toBe(1_080);
    expect(summary.processes.map((row) => [row.process.identity.pid, row.relativeDepth])).toEqual([
      [100, 0],
      [101, 1],
      [102, 2],
      [200, 0],
    ]);

    const collapsed = new Set([processRowKey(ENV_LOCAL, summary.processes[0]!.process)]);
    const rolled = visibleRolledUpProcessTree(summary.processes, collapsed);
    expect(rolled).toHaveLength(2);
    expect(rolled[0]).toMatchObject({
      hiddenDescendantCount: 2,
      displayCpuPercent: 107,
      displayRssBytes: 1_050,
    });
    expect(rolled[1]).toMatchObject({
      hiddenDescendantCount: 0,
      displayCpuPercent: 1,
      displayRssBytes: 30,
    });
  });
});
