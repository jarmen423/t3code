import type {
  DesktopHostTelemetrySnapshot,
  HostPowerSnapshot,
  ResourceMonitorSnapshotEvent,
  ResourceTelemetryHealth,
  ResourceTelemetryHistoryInput,
  ResourceTelemetryRetryResult,
  ResourceTelemetrySnapshot,
} from "@t3tools/contracts";
import * as AgentScope from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as DesktopTelemetryReceiver from "./DesktopTelemetryReceiver.ts";
import {
  emptyTelemetryCounters,
  mergeProcesses,
  processIdentityKey,
  providerProcessGroup,
  type ProcessOwnershipHint,
  type ProcessState,
  type TelemetryCounters,
} from "./Model.ts";
import * as NativeTelemetryClient from "./NativeTelemetryClient.ts";
import * as ResourceAttribution from "./ResourceAttribution.ts";
import {
  buildResourceTelemetryHistory,
  normalizeResourceTelemetryHistoryInput,
  type ResourceTelemetryHistoryWithLegacyBuckets,
} from "./ResourceTelemetryHistory.ts";
import { subscribeBeforeSnapshot } from "../utils/subscribeBeforeSnapshot.ts";
import * as ProcessRunner from "../processRunner.ts";

export class ResourceTelemetryRefreshFailed extends Schema.TaggedError<ResourceTelemetryRefreshFailed>()(
  "ResourceTelemetryRefreshFailed",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Resource telemetry operation '${this.operation}' failed.`;
  }
}

export class ResourceTelemetry extends Context.Service<
  ResourceTelemetry,
  {
    readonly latest: Effect.Effect<ResourceTelemetrySnapshot>;
    readonly changes: Stream.Stream<ResourceTelemetrySnapshot>;
    readonly subscribe: Effect.Effect<
      {
        readonly latest: ResourceTelemetrySnapshot;
        readonly changes: Stream.Stream<ResourceTelemetrySnapshot>;
      },
      never,
      Scope.Scope
    >;
    readonly readHistory: (
      input: ResourceTelemetryHistoryInput,
    ) => Effect.Effect<ResourceTelemetryHistoryWithLegacyBuckets>;
    readonly refresh: Effect.Effect<ResourceTelemetrySnapshot, ResourceTelemetryRefreshFailed>;
    readonly retry: Effect.Effect<ResourceTelemetryRetryResult>;
  }
>()("t3/resourceTelemetry/ResourceTelemetry") {}

interface TelemetryState {
  readonly nativeSnapshot: Option.Option<ResourceMonitorSnapshotEvent>;
  readonly desktopSnapshot: Option.Option<DesktopHostTelemetrySnapshot>;
  readonly previous: ReadonlyMap<string, ProcessState>;
  readonly lastOwnershipHints: ReadonlyMap<number, ProcessOwnershipHint>;
  readonly counters: TelemetryCounters;
  readonly latest: ResourceTelemetrySnapshot;
  readonly lastNativeSequence: number;
  readonly lastNativeGeneration: number;
}

interface LiveTelemetryState {
  readonly retainCount: number;
  readonly scope: Option.Option<Scope.Closeable>;
}

function unknownPower(updatedAt: DateTime.Utc): HostPowerSnapshot {
  return {
    source: "unknown",
    idle: "unknown",
    idleSeconds: null,
    locked: "unknown",
    suspended: false,
    onBattery: "unknown",
    lowPowerMode: "unknown",
    thermalState: "unknown",
    stale: true,
    updatedAt,
  };
}

function buildHealth(input: {
  readonly native: NativeTelemetryClient.NativeTelemetryClientHealth;
  readonly desktop: DesktopTelemetryReceiver.DesktopTelemetryReceiverHealth;
  readonly nativeSnapshot: Option.Option<ResourceMonitorSnapshotEvent>;
}): ResourceTelemetryHealth {
  return {
    native: {
      status: input.native.status,
      lastSampleAt: input.native.lastSampleAt,
      lastError: input.native.lastError,
    },
    desktop: {
      status: input.desktop.status,
      lastSampleAt: input.desktop.lastSampleAt,
      lastError: input.desktop.lastError,
    },
    sidecarVersion: Option.map(input.native.hello, (hello) => hello.sidecarVersion),
    sidecarPid: Option.map(input.native.hello, (hello) => hello.sidecarPid),
    restartCount: input.native.restartCount,
    collectionDurationMicros: Option.match(input.nativeSnapshot, {
      onNone: () => 0,
      onSome: (snapshot) => snapshot.collectionDurationMicros,
    }),
    scannedProcessCount: Option.match(input.nativeSnapshot, {
      onNone: () => 0,
      onSome: (snapshot) => snapshot.scannedProcessCount,
    }),
    retainedProcessCount: Option.match(input.nativeSnapshot, {
      onNone: () => 0,
      onSome: (snapshot) => snapshot.retainedProcessCount,
    }),
    inaccessibleProcessCount: Option.match(input.nativeSnapshot, {
      onNone: () => 0,
      onSome: (snapshot) => snapshot.inaccessibleProcessCount,
    }),
  };
}

const CGROUP_ROOT = "/sys/fs/cgroup";
const AGENT_THREAD_ENV_PREFIX = "T3CODE_THREAD_ID=";
const AGENT_THREAD_PS_ASSIGNMENT = /(?:^|\s)T3CODE_THREAD_ID=([^\s]+)/;
const DEVTOOLS_PORT_ARGUMENT = /(?:^|\s)--remote-debugging-port(?:=|\s|$)/;
const MAX_ENV_PROBES_PER_SNAPSHOT = 64;
const MACOS_PS_TIMEOUT_MS = 2_000;
const MACOS_PS_MAX_OUTPUT_BYTES = 512 * 1024;

export function parseCgroupPids(text: string): ReadonlyArray<number> {
  const pids: number[] = [];
  for (const line of text.split("\n")) {
    const pid = Number(line.trim());
    if (Number.isInteger(pid) && pid > 0) pids.push(pid);
  }
  return pids;
}

export function parseThreadIdFromEnviron(raw: string): string | null {
  for (const entry of raw.split("\0")) {
    if (!entry.startsWith(AGENT_THREAD_ENV_PREFIX)) continue;
    const value = entry.slice(AGENT_THREAD_ENV_PREFIX.length).trim();
    return value.length > 0 && value.length <= 256 ? value : null;
  }
  return null;
}

/** Parses batched macOS `ps -E -ww -o pid=,command= -p ...` output for `T3CODE_THREAD_ID=`. */
export function parsePsEnvironThreadIds(raw: string): ReadonlyMap<number, string | null> {
  const result = new Map<number, string | null>();
  for (const line of raw.split("\n")) {
    const match = /^\s*(\d+)\s(.*)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const rest = match[2] ?? "";
    if (DEVTOOLS_PORT_ARGUMENT.test(rest)) {
      result.set(pid, null);
      continue;
    }
    const envMatch = AGENT_THREAD_PS_ASSIGNMENT.exec(rest);
    const value = envMatch?.[1]?.trim() ?? "";
    result.set(pid, value.length > 0 && value.length <= 256 ? value : null);
  }
  return result;
}

/** @public */
export const make = Effect.fn("resourceTelemetry.resourceTelemetry.make")(function* () {
  const nativeClient = yield* NativeTelemetryClient.NativeTelemetryClient;
  const desktopReceiver = yield* DesktopTelemetryReceiver.DesktopTelemetryReceiver;
  const attribution = yield* ResourceAttribution.ResourceAttribution;
  const agentScope = yield* AgentScope.AgentScope;
  const platform = yield* HostProcess.Platform;
  const fileSystemOption = yield* Effect.serviceOption(FileSystem.FileSystem);
  const processRunnerOption = yield* Effect.serviceOption(ProcessRunner.ProcessRunner);
  const envThreadCache = new Map<string, string | null>();
  const mutex = yield* Semaphore.make(1);
  const changes = yield* PubSub.sliding<ResourceTelemetrySnapshot>(8);
  const initialReadAt = yield* DateTime.now;
  const nativeHealthSubscription = yield* nativeClient.subscribeHealth;
  const desktopHealthSubscription = yield* desktopReceiver.subscribeHealth;
  const desktopSubscription = yield* desktopReceiver.subscribe;
  const initialDesktop = desktopSubscription.latest;
  if (Option.isSome(initialDesktop)) {
    const electronRoot = initialDesktop.value.electronProcesses.find(
      (process) => process.pid === initialDesktop.value.electronPid,
    );
    yield* nativeClient
      .setExternalProcesses([
        {
          pid: initialDesktop.value.electronPid,
          ...(electronRoot === undefined ? {} : { startTimeMs: electronRoot.creationTimeMs }),
        },
      ])
      .pipe(Effect.ignore);
    yield* nativeClient.setHostPowerState(initialDesktop.value.power).pipe(Effect.ignore);
  }
  const initialNativeHealth = nativeHealthSubscription.latest;
  const initialDesktopHealth = desktopHealthSubscription.latest;
  const initialAttribution = yield* attribution.snapshot;
  const initialMerge = mergeProcesses({
    serverPid: process.pid,
    sidecarPid: Option.map(initialNativeHealth.hello, (hello) => hello.sidecarPid),
    fallbackSampledAtMs: DateTime.toEpochMillis(initialReadAt),
    nativeSnapshot: Option.none(),
    desktopSnapshot: initialDesktop,
    previous: new Map(),
    counters: emptyTelemetryCounters(),
    updatePrevious: false,
  });
  const initialSnapshot: ResourceTelemetrySnapshot = {
    readAt: initialReadAt,
    sampleIntervalMs: initialNativeHealth.sampleIntervalMs,
    processes: initialMerge.processes,
    groups: initialMerge.groups,
    power: Option.match(initialDesktop, {
      onNone: () => unknownPower(initialReadAt),
      onSome: (desktop) => desktop.power,
    }),
    speedLimitPercent: Option.flatMap(initialDesktop, (desktop) => desktop.speedLimitPercent),
    attribution: initialAttribution,
    health: buildHealth({
      native: initialNativeHealth,
      desktop: initialDesktopHealth,
      nativeSnapshot: Option.none(),
    }),
  };
  const state = yield* Ref.make<TelemetryState>({
    nativeSnapshot: Option.none(),
    desktopSnapshot: initialDesktop,
    previous: new Map(),
    lastOwnershipHints: new Map(),
    counters: emptyTelemetryCounters(),
    latest: initialSnapshot,
    lastNativeSequence: 0,
    lastNativeGeneration: initialNativeHealth.restartCount,
  });
  const liveState = yield* Ref.make<LiveTelemetryState>({
    retainCount: 0,
    scope: Option.none(),
  });
  const liveMutex = yield* Semaphore.make(1);
  const refreshHealth = mutex.withPermits(1)(
    Effect.gen(function* () {
      const current = yield* Ref.get(state);
      const [nativeHealth, desktopHealth] = yield* Effect.all([
        nativeClient.health,
        desktopReceiver.health,
      ]);
      const snapshot: ResourceTelemetrySnapshot = {
        ...current.latest,
        health: buildHealth({
          native: nativeHealth,
          desktop: desktopHealth,
          nativeSnapshot: current.nativeSnapshot,
        }),
      };
      yield* Ref.set(state, {
        ...current,
        latest: snapshot,
      });
      if ((yield* Ref.get(liveState)).retainCount > 0) {
        yield* PubSub.publish(changes, snapshot);
      }
    }),
  );

  // Runs only when a fresh native process snapshot arrives (never on desktop-only rebuilds).
  const collectOwnershipHints = Effect.fnUntraced(function* (input: {
    readonly nativeSnapshot: ResourceMonitorSnapshotEvent;
    readonly sidecarPid: Option.Option<number>;
    readonly electronRootPids: ReadonlySet<number>;
  }): Effect.fn.Return<ReadonlyMap<number, ProcessOwnershipHint>> {
    const hints = new Map<number, ProcessOwnershipHint>();
    const processes = input.nativeSnapshot.processes;
    if (processes.length === 0) return hints;

    const canReadLinuxProc = platform === "linux" && Option.isSome(fileSystemOption);
    const canReadDarwinPs = platform === "darwin" && Option.isSome(processRunnerOption);
    if (!canReadLinuxProc && !canReadDarwinPs) {
      return hints;
    }

    if (canReadLinuxProc) {
      const fs = fileSystemOption.value;
      const readText = (path: string) =>
        fs.readFileString(path).pipe(Effect.orElseSucceed(() => ""));
      const controlGroups = yield* agentScope.controlGroups.pipe(
        Effect.orElseSucceed(() => undefined),
      );
      if (controlGroups !== undefined) {
        yield* Effect.forEach(
          controlGroups.scopes,
          (scope) =>
            readText(`${CGROUP_ROOT}${scope.path}/cgroup.procs`).pipe(
              Effect.map((text) => {
                const hint: ProcessOwnershipHint = {
                  ...(scope.threadId === undefined ? {} : { threadId: scope.threadId }),
                  ownerKind: scope.threadId !== undefined ? "agent" : "shared-provider",
                  ownerLabel: scope.agent,
                };
                for (const pid of parseCgroupPids(text)) {
                  hints.set(pid, hint);
                }
              }),
            ),
          { concurrency: 8, discard: true },
        );
      }
    }

    const liveKeys = new Set(
      processes.map((proc) => processIdentityKey(proc.pid, proc.startTimeMs)),
    );
    for (const key of envThreadCache.keys()) {
      if (!liveKeys.has(key)) envThreadCache.delete(key);
    }

    // Seed cached thread hints before checking ancestors so a child listed before its parent
    // inherits its parent's cached thread without consuming the per-snapshot probe budget.
    for (const proc of processes) {
      const key = processIdentityKey(proc.pid, proc.startTimeMs);
      const cached = envThreadCache.get(key);
      if (cached !== undefined && cached !== null) {
        const existing = hints.get(proc.pid);
        hints.set(proc.pid, {
          threadId: cached,
          ownerKind: existing?.ownerKind === "terminal" ? "terminal" : "agent",
          ownerLabel:
            existing?.ownerLabel ?? providerProcessGroup(proc.name, proc.command) ?? "agent",
        });
      }
    }

    const roots = agentScope.processes?.roots;
    const byPid = new Map(processes.map((proc) => [proc.pid, proc]));
    const skipEnvProbe = (pid: number): boolean => {
      if (pid === process.pid) return true;
      const visited = new Set<number>();
      let currentPid = pid;
      while (currentPid > 0 && !visited.has(currentPid)) {
        visited.add(currentPid);
        // Reaching the server without seeing an attributed thread means this subtree still needs probing.
        if (currentPid === process.pid) return false;
        if (
          input.electronRootPids.has(currentPid) ||
          Option.contains(input.sidecarPid, currentPid)
        ) {
          return true;
        }
        if (roots?.get(currentPid)?.threadId !== undefined) return true;
        if (hints.get(currentPid)?.threadId !== undefined) return true;
        const current = byPid.get(currentPid);
        if (current === undefined || current.ppid === currentPid) return false;
        currentPid = current.ppid;
      }
      return false;
    };

    const uncached: Array<{
      readonly pid: number;
      readonly key: string;
      readonly name: string;
      readonly command: string;
    }> = [];
    for (const proc of processes) {
      const key = processIdentityKey(proc.pid, proc.startTimeMs);
      if (envThreadCache.has(key)) continue;
      if (skipEnvProbe(proc.pid)) continue;
      if (uncached.length < MAX_ENV_PROBES_PER_SNAPSHOT) {
        uncached.push({ pid: proc.pid, key, name: proc.name, command: proc.command });
      }
    }

    const recordEnvThread = (
      candidate: {
        readonly pid: number;
        readonly key: string;
        readonly name: string;
        readonly command: string;
      },
      threadId: string | null,
    ) => {
      envThreadCache.set(candidate.key, threadId);
      if (threadId !== null) {
        const existing = hints.get(candidate.pid);
        hints.set(candidate.pid, {
          threadId,
          ownerKind: existing?.ownerKind === "terminal" ? "terminal" : "agent",
          ownerLabel:
            existing?.ownerLabel ??
            providerProcessGroup(candidate.name, candidate.command) ??
            "agent",
        });
      }
    };

    if (uncached.length > 0) {
      if (canReadLinuxProc) {
        const fs = fileSystemOption.value;
        yield* Effect.forEach(
          uncached,
          (candidate) =>
            fs.readFileString(`/proc/${candidate.pid}/environ`).pipe(
              Effect.orElseSucceed(() => ""),
              Effect.map((raw) => recordEnvThread(candidate, parseThreadIdFromEnviron(raw))),
            ),
          { concurrency: 8, discard: true },
        );
      } else if (canReadDarwinPs) {
        const processRunner = processRunnerOption.value;
        const psOutput = yield* processRunner
          .run({
            command: "ps",
            args: [
              "-E",
              "-ww",
              "-o",
              "pid=,command=",
              "-p",
              uncached.map((candidate) => candidate.pid).join(","),
            ],
            timeout: Duration.millis(MACOS_PS_TIMEOUT_MS),
            maxOutputBytes: MACOS_PS_MAX_OUTPUT_BYTES,
          })
          .pipe(
            Effect.map((result) => parsePsEnvironThreadIds(result.stdout)),
            Effect.orElseSucceed(() => new Map<number, string | null>()),
          );
        for (const candidate of uncached) {
          recordEnvThread(candidate, psOutput.get(candidate.pid) ?? null);
        }
      }
    }

    return hints;
  });

  const rebuild = (input: {
    readonly nativeSnapshot?: NativeTelemetryClient.NativeTelemetrySnapshot;
    readonly desktopSnapshot?: DesktopHostTelemetrySnapshot;
    readonly updatePrevious: boolean;
    readonly publishWhenLive?: boolean;
  }): Effect.Effect<ResourceTelemetrySnapshot> =>
    mutex.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* Ref.get(state);
        const nativeHealth = yield* nativeClient.health;
        const incomingNativeSnapshot = input.nativeSnapshot;
        if (
          incomingNativeSnapshot &&
          (incomingNativeSnapshot.generation < nativeHealth.restartCount ||
            incomingNativeSnapshot.generation < current.lastNativeGeneration ||
            (incomingNativeSnapshot.generation === current.lastNativeGeneration &&
              incomingNativeSnapshot.snapshot.sequence <= current.lastNativeSequence))
        ) {
          return current.latest;
        }
        const nativeSnapshot = incomingNativeSnapshot
          ? Option.some(incomingNativeSnapshot.snapshot)
          : current.nativeSnapshot;
        const desktopSnapshot = input.desktopSnapshot
          ? Option.some(input.desktopSnapshot)
          : current.desktopSnapshot;
        const [desktopHealth, attributionSnapshot] = yield* Effect.all([
          desktopReceiver.health,
          attribution.snapshot,
        ]);
        const recordedElectronRoots = Option.match(nativeSnapshot, {
          onNone: () => [],
          onSome: (snapshot) => snapshot.externalProcesses ?? [],
        });
        const electronRootPids = new Set(recordedElectronRoots.map((process) => process.pid));
        Option.match(desktopSnapshot, {
          onNone: () => undefined,
          onSome: (desktop) => electronRootPids.add(desktop.electronPid),
        });
        const electronRootStartTimes = new Map(
          recordedElectronRoots.flatMap((process) =>
            process.startTimeMs === undefined ? [] : [[process.pid, process.startTimeMs] as const],
          ),
        );
        const sidecarPid = Option.map(nativeHealth.hello, (hello) => hello.sidecarPid);
        // Only probe live OS ownership when a fresh native snapshot arrived; desktop-only
        // rebuilds reuse the last hints so stale PIDs are never re-probed after reuse.
        const processOwnershipByPid =
          incomingNativeSnapshot !== undefined
            ? yield* collectOwnershipHints({
                nativeSnapshot: incomingNativeSnapshot.snapshot,
                sidecarPid,
                electronRootPids,
              })
            : Option.isSome(nativeSnapshot)
              ? current.lastOwnershipHints
              : new Map<number, ProcessOwnershipHint>();
        const merged = mergeProcesses({
          serverPid: process.pid,
          sidecarPid,
          fallbackSampledAtMs: DateTime.toEpochMillis(current.latest.readAt),
          nativeSnapshot,
          desktopSnapshot,
          electronRootPids,
          electronRootStartTimes,
          ...(agentScope.processes === undefined
            ? {}
            : { agentProcesses: agentScope.processes.roots }),
          processOwnershipByPid,
          previous: current.previous,
          counters: current.counters,
          updatePrevious: input.updatePrevious,
        });
        const readAt = DateTime.makeUnsafe(merged.sampledAtMs);
        const snapshot: ResourceTelemetrySnapshot = {
          readAt,
          sampleIntervalMs: nativeHealth.sampleIntervalMs,
          processes: merged.processes,
          groups: merged.groups,
          power: Option.match(desktopSnapshot, {
            onNone: () => unknownPower(readAt),
            onSome: (desktop) => desktop.power,
          }),
          speedLimitPercent: Option.match(desktopSnapshot, {
            onNone: () => Option.none(),
            onSome: (desktop) => desktop.speedLimitPercent,
          }),
          attribution: attributionSnapshot,
          health: buildHealth({
            native: nativeHealth,
            desktop: desktopHealth,
            nativeSnapshot,
          }),
        };
        yield* Ref.set(state, {
          nativeSnapshot,
          desktopSnapshot,
          previous: merged.previous,
          lastOwnershipHints: processOwnershipByPid,
          counters: merged.counters,
          latest: snapshot,
          lastNativeSequence:
            incomingNativeSnapshot?.snapshot.sequence ?? current.lastNativeSequence,
          lastNativeGeneration: incomingNativeSnapshot?.generation ?? current.lastNativeGeneration,
        });
        if (!input.publishWhenLive || (yield* Ref.get(liveState)).retainCount > 0) {
          yield* PubSub.publish(changes, snapshot);
        }
        return snapshot;
      }),
    );

  const ingestNative = (snapshot: NativeTelemetryClient.NativeTelemetrySnapshot) =>
    rebuild({ nativeSnapshot: snapshot, updatePrevious: true });
  const ingestDesktop =
    /* Desktop samples arrive continuously; avoid a span per telemetry sample. */
    Effect.fnUntraced(function* (snapshot: DesktopHostTelemetrySnapshot) {
      const electronRoot = snapshot.electronProcesses.find(
        (process) => process.pid === snapshot.electronPid,
      );
      yield* nativeClient
        .setExternalProcesses([
          {
            pid: snapshot.electronPid,
            ...(electronRoot === undefined ? {} : { startTimeMs: electronRoot.creationTimeMs }),
          },
        ])
        .pipe(Effect.ignore);
      yield* nativeClient.setHostPowerState(snapshot.power).pipe(Effect.ignore);
      return yield* rebuild({
        desktopSnapshot: snapshot,
        updatePrevious: false,
        publishWhenLive: true,
      });
    });

  yield* desktopSubscription.changes.pipe(
    Stream.runForEach((snapshot) => ingestDesktop(snapshot)),
    Effect.forkScoped,
  );

  const acquireLive = liveMutex.withPermits(1)(
    Effect.uninterruptible(
      Effect.gen(function* () {
        const current = yield* Ref.get(liveState);
        if (current.retainCount > 0) {
          yield* Ref.set(liveState, { ...current, retainCount: current.retainCount + 1 });
          return;
        }

        const scope = yield* Scope.make();
        yield* desktopReceiver.setDiagnosticsDemand(true).pipe(Effect.ignore);
        yield* nativeClient.snapshots.pipe(
          Stream.runForEach(ingestNative),
          Effect.catch((error) =>
            Effect.logWarning("Native resource telemetry stream stopped", {
              cause: error.message,
            }),
          ),
          Effect.forkIn(scope),
        );
        yield* nativeClient.sampleNow.pipe(
          Effect.flatMap(ingestNative),
          Effect.ignore,
          Effect.forkIn(scope),
        );
        yield* Ref.set(liveState, { retainCount: 1, scope: Option.some(scope) });
      }),
    ),
  );

  const releaseLive = liveMutex.withPermits(1)(
    Effect.gen(function* () {
      const current = yield* Ref.get(liveState);
      if (current.retainCount <= 1) {
        yield* Ref.set(liveState, { retainCount: 0, scope: Option.none() });
        if (Option.isSome(current.scope)) {
          yield* Scope.close(current.scope.value, Exit.void).pipe(Effect.ignore);
        }
        yield* desktopReceiver.setDiagnosticsDemand(false).pipe(Effect.ignore);
        return;
      }
      yield* Ref.set(liveState, { ...current, retainCount: current.retainCount - 1 });
    }),
  );

  const latest = Ref.get(state).pipe(Effect.map((current) => current.latest));
  const subscribe = subscribeBeforeSnapshot(
    changes,
    Effect.acquireRelease(acquireLive, () => releaseLive).pipe(Effect.andThen(latest)),
    mutex,
  );
  const liveChanges = Stream.unwrap(Effect.map(subscribe, ({ changes }) => changes));

  const readHistory: ResourceTelemetry["Service"]["readHistory"] = Effect.fn(
    "ResourceTelemetry.readHistory",
  )(function* (input) {
    const readAt = yield* DateTime.now;
    const normalizedInput = normalizeResourceTelemetryHistoryInput(input);
    const historyResult = yield* Effect.result(nativeClient.readHistory(normalizedInput.windowMs));
    if (Result.isFailure(historyResult)) {
      yield* Effect.logWarning("Failed to read native resource telemetry history", {
        cause: historyResult.failure.message,
      });
    }
    const [nativeHealth, desktopHealth] = yield* Effect.all([
      nativeClient.health,
      desktopReceiver.health,
    ]);
    const current = yield* Ref.get(state);
    return buildResourceTelemetryHistory({
      readAt,
      windowMs: normalizedInput.windowMs,
      bucketMs: normalizedInput.bucketMs,
      ...(input.sinceTimestamp === undefined ? {} : { sinceTimestamp: input.sinceTimestamp }),
      sampleIntervalMs: nativeHealth.sampleIntervalMs,
      serverPid: process.pid,
      sidecarPid: Option.map(nativeHealth.hello, (hello) => hello.sidecarPid),
      desktopSnapshot: current.desktopSnapshot,
      snapshots: Result.isSuccess(historyResult) ? historyResult.success : [],
      health: buildHealth({
        native: nativeHealth,
        desktop: desktopHealth,
        nativeSnapshot: current.nativeSnapshot,
      }),
    });
  });
  yield* nativeHealthSubscription.changes.pipe(
    Stream.runForEach(() => refreshHealth),
    Effect.forkScoped,
  );
  yield* desktopHealthSubscription.changes.pipe(
    Stream.runForEach(() => refreshHealth),
    Effect.forkScoped,
  );

  const refresh: ResourceTelemetry["Service"]["refresh"] = nativeClient.sampleNow.pipe(
    Effect.flatMap(ingestNative),
    Effect.mapError(
      (cause) =>
        new ResourceTelemetryRefreshFailed({
          operation: "refresh",
          cause,
        }),
    ),
  );

  return ResourceTelemetry.of({
    latest,
    changes: liveChanges,
    subscribe,
    readHistory,
    refresh,
    retry: nativeClient.retry.pipe(
      Effect.zip(Ref.get(state)),
      Effect.map(([accepted, current]): ResourceTelemetryRetryResult => ({
        accepted,
        snapshot: current.latest,
      })),
    ),
  });
});

export const layer = Layer.effect(ResourceTelemetry, make());
