import { expect, it } from "@effect/vitest";
import {
  CALM_HOST_PRESSURE,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  SecretRef,
  ThreadId,
  TrimmedNonEmptyString,
  type OrchestrationV2DomainEvent,
  type ResourceTelemetryProcess,
  type ResourceTelemetrySnapshot,
  type ServerSettings,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as ProcessDiagnostics from "../../../diagnostics/ProcessDiagnostics.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as ResourceTelemetry from "../../../resourceTelemetry/ResourceTelemetry.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpSignInNotices from "../../McpSignInNotices.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as EnvironmentHandlers from "./handlers.ts";
import { EnvironmentToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:preferences");
const threadId = ThreadId.make("thread:preferences");
const projectId = ProjectId.make("project:preferences");
const runId = RunId.make("run:preferences");

const seedState = Layer.effectDiscard(
  Effect.gen(function* () {
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    yield* projectStore.apply({
      sequence: 1,
      eventId: EventId.make("seed:project:preferences"),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: "2026-10-18T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Preferences",
        workspaceRoot: "/workspace/preferences",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-10-18T00:00:00.000Z",
        updatedAt: "2026-10-18T00:00:00.000Z",
      },
    });
    const eventSink = yield* EventSink.EventSinkV2;
    const shell = { ...liveThreadShell(threadId), projectId };
    const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
      {
        id: EventId.make("seed:thread:preferences"),
        type: "thread.created",
        threadId,
        occurredAt: DateTime.makeUnsafe(0),
        payload: idleThreadProjection(shell).thread,
      },
      {
        id: EventId.make("seed:run:preferences"),
        type: "run.created",
        threadId,
        runId,
        occurredAt: DateTime.makeUnsafe(0),
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId: ProviderInstanceId.make("codex"),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          providerThreadId: null,
          userMessageId: MessageId.make("msg:preferences:1"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: DateTime.makeUnsafe(0),
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
    ];
    yield* eventSink.write({ events });
  }),
);

const emptyAggregate = {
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

const makeTelemetrySnapshot = (
  processes: ReadonlyArray<ResourceTelemetryProcess> = [],
): ResourceTelemetrySnapshot => {
  const readAt = DateTime.makeUnsafe("2026-10-18T00:00:00.000Z");
  return {
    readAt,
    sampleIntervalMs: 1_000,
    processes: [...processes],
    groups: {
      backend: emptyAggregate,
      electron: emptyAggregate,
      monitor: emptyAggregate,
      allT3: emptyAggregate,
    },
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
      updatedAt: readAt,
    },
    speedLimitPercent: Option.none(),
    attribution: { readAt, entries: [] },
    health: {
      native: {
        status: "healthy",
        lastSampleAt: Option.some(readAt),
        lastError: Option.none(),
      },
      desktop: {
        status: "unavailable",
        lastSampleAt: Option.none(),
        lastError: Option.none(),
      },
      sidecarVersion: Option.some(TrimmedNonEmptyString.make("0.1.0")),
      sidecarPid: Option.some(999),
      restartCount: 0,
      collectionDurationMicros: 120,
      scannedProcessCount: processes.length,
      retainedProcessCount: processes.length,
      inaccessibleProcessCount: 0,
    },
  };
};

const layerEnvironment = (
  overrides: {
    readonly consumeSecret?: SecretRequests.SecretRequests["Service"]["consume"];
    readonly settings?: Partial<ServerSettings>;
    readonly telemetryProcesses?: ReadonlyArray<ResourceTelemetryProcess>;
    readonly signalProcess?: ProcessDiagnostics.ProcessDiagnostics["Service"]["signal"];
  } = {},
) => {
  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-mcp-environment-",
    name: "mcp-environment",
    environmentDescriptor: {
      environmentId,
      label: "Test",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    },
    ...(overrides.settings === undefined ? {} : { settings: overrides.settings }),
  });
  const layerSupport = seedState.pipe(Layer.provideMerge(layerBase));
  const layerSecrets =
    overrides.consumeSecret === undefined
      ? layerSupport
      : Layer.effect(
          SecretRequests.SecretRequests,
          Effect.map(SecretRequests.SecretRequests, (real) =>
            SecretRequests.SecretRequests.of({
              ...real,
              consume: overrides.consumeSecret!,
            }),
          ),
        ).pipe(Layer.provideMerge(layerSupport));
  const layerSignIn = Layer.merge(
    layerSecrets,
    Layer.fresh(McpSignIn.layer).pipe(
      Layer.provide(McpSignInNotices.layer),
      Layer.provide(McpProviderSessions.layer),
      Layer.provide(layerSecrets),
    ),
  );

  const telemetrySnapshot = makeTelemetrySnapshot(overrides.telemetryProcesses);
  const layerTelemetry = Layer.succeed(ResourceTelemetry.ResourceTelemetry, {
    latest: Effect.succeed(telemetrySnapshot),
    changes: Stream.empty,
    subscribe: Effect.succeed({ latest: telemetrySnapshot, changes: Stream.empty }),
    readHistory: () => Effect.die("unused"),
    refresh: Effect.succeed(telemetrySnapshot),
    retry: Effect.succeed({ accepted: true, snapshot: telemetrySnapshot }),
  });
  const layerProcessDiagnostics = Layer.succeed(ProcessDiagnostics.ProcessDiagnostics, {
    read: Effect.die("unused"),
    signal:
      overrides.signalProcess ??
      ((input) =>
        Effect.succeed({
          pid: input.pid,
          signal: input.signal,
          signaled: true,
          message: Option.none(),
        })),
  });

  const layerHostResources = Layer.succeed(HostResources.HostResources, {
    read: Effect.succeed({
      sampledAt: 0,
      cpuUtilization: 0.25,
      cpuCount: 8,
      availableMemoryBytes: 12 * 1024 ** 3,
      totalMemoryBytes: 32 * 1024 ** 3,
      diskFreeBytes: 100 * 1024 ** 3,
      diskTotalBytes: 500 * 1024 ** 3,
    }),
    pressure: Stream.empty,
    readPressure: Effect.succeed(CALM_HOST_PRESSURE),
  });

  return McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerSignIn,
        layerTelemetry,
        layerProcessDiagnostics,
        layerHostResources,
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId,
          requestNamespace: "provider:preferences",
          thread: {
            threadId,
            providerSessionId: "provider:preferences",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
      ),
    ),
  );
};

it.effect("t3_mcp_server_update saves a secretRef as a secret and never shows it back", () => {
  const ref = SecretRef.make("secret-ref:linear");
  const clientRef = SecretRef.make("secret-ref:linear-client");
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "linear",
        server: {
          url: "https://mcp.linear.app/mcp",
          headers: {
            Authorization: { secretRef: ref, prefix: "Bearer " },
            "X-Team": "${LINEAR_TEAM}",
          },
          oauth: { clientId: "lin-client", clientSecret: { secretRef: clientRef } },
        },
      })
      .pipe(Stream.unwrap, Stream.runCollect);

    expect(result.at(-1)?.result).toEqual({
      servers: {
        linear: {
          enabled: true,
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: { stored: true }, "X-Team": "${LINEAR_TEAM}" },
          oauth: { clientId: "lin-client", clientSecret: { stored: true } },
        },
      },
    });
    const saved = yield* settings.getSettings;
    expect(saved.mcpServers).toEqual({
      linear: {
        enabled: true,
        transport: {
          type: "http",
          url: "https://mcp.linear.app/mcp",
          headers: [
            { name: "Authorization", value: "Bearer lin-secret", sensitive: true },
            { name: "X-Team", value: "${LINEAR_TEAM}", sensitive: false },
          ],
          oauth: {
            clientId: "lin-client",
            clientSecret: { value: "client-secret", sensitive: true },
          },
        },
      },
    });
  }).pipe(
    Effect.provide(
      layerEnvironment({
        consumeSecret: (input) =>
          input.ref === ref
            ? Effect.succeed("lin-secret")
            : input.ref === clientRef
              ? Effect.succeed("client-secret")
              : Effect.die("unexpected secretRef"),
      }),
    ),
  );
});

it.effect("t3_mcp_server_update refuses to keep a secret across a change of transport", () => {
  const existing = {
    enabled: true,
    transport: {
      type: "http" as const,
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
    },
  };
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "linear",
        server: { command: "linear-mcp", env: { Authorization: { stored: true } } },
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(result.at(-1)?.result).toMatchObject({ code: "invalid_request" });
    expect((yield* settings.getSettings).mcpServers.linear).toEqual(existing);
  }).pipe(
    Effect.provide(
      layerEnvironment({
        settings: {
          mcpServers: { linear: existing },
        },
      }),
    ),
  );
});

it.effect("t3_mcp_server_update with projectId switches the environment's server there", () => {
  const linear = {
    enabled: true,
    transport: {
      type: "http" as const,
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
    },
  };
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", { projectId, name: "docs", server: { enabled: false } })
      .pipe(Stream.unwrap, Stream.runCollect);

    const saved = yield* settings.getSettings;
    expect(saved.projectSettingsOverrides[projectId]?.mcpServers).toEqual({
      linear,
      docs: { enabled: false },
    });
    expect(result.at(-1)?.result).toEqual({
      servers: {
        linear: {
          enabled: true,
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: { stored: true } },
        },
        docs: { enabled: false },
      },
    });
  }).pipe(
    Effect.provide(
      layerEnvironment({
        settings: {
          mcpServers: {
            docs: {
              enabled: true,
              transport: { type: "stdio", command: "docs-mcp", args: [], env: [] },
            },
          },
          projectSettingsOverrides: {
            [projectId]: { defaultAutoPull: false, mcpServers: { linear } },
          },
        },
      }),
    ),
  );
});

it("preferences cuts writing-style instructions at a whole grapheme", () => {
  const view = (customInstructions: string) =>
    EnvironmentHandlers.preferences({
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlWritingStyle: {
        ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
        customInstructions,
      },
    }).sourceControlWritingStyle;

  expect(view(`${"a".repeat(3999)}🇺🇸`)).toMatchObject({
    customInstructions: "a".repeat(3999),
    truncated: true,
  });
  expect(view(`${"a".repeat(3999)}ကါ`)).toMatchObject({
    customInstructions: "a".repeat(3999),
    truncated: true,
  });
});

it.effect(
  "t3_environment_processes groups live processes by thread and includes machine load",
  () => {
    const otherThreadId = ThreadId.make("thread:heavy-build");
    const seenAt = DateTime.makeUnsafe("2026-10-18T00:00:00.000Z");
    const proc = ({
      pid,
      ...rest
    }: Partial<ResourceTelemetryProcess> & {
      readonly pid: number;
      readonly ppid: number;
      readonly name: string;
    }): ResourceTelemetryProcess => ({
      identity: { pid, startTimeMs: 1_000 },
      childPids: [],
      depth: 1,
      command: rest.name,
      status: "Running",
      category: "server-child",
      cpuPercent: 0,
      cpuTimeMs: 0,
      residentBytes: 10 * 1024 * 1024,
      peakResidentBytes: 10 * 1024 * 1024,
      virtualBytes: 20 * 1024 * 1024,
      ioReadBytes: 0,
      ioWriteBytes: 0,
      ioReadBytesPerSecond: 0,
      ioWriteBytesPerSecond: 0,
      ioSemantics: "storage",
      runTimeMs: 12_000,
      firstSeenAt: seenAt,
      lastSeenAt: seenAt,
      ...rest,
    });
    const telemetryProcesses = [
      proc({ pid: 10, ppid: 1, name: "node", category: "server", cpuPercent: 1.5 }),
      proc({
        pid: 20,
        ppid: 10,
        name: "codex",
        category: "provider-root",
        ownerKind: "shared-provider",
        ownerLabel: TrimmedNonEmptyString.make("codex"),
        cpuPercent: 4,
        residentBytes: 100 * 1024 * 1024,
      }),
      proc({
        pid: 30,
        ppid: 10,
        name: "claude",
        category: "provider-root",
        threadId,
        ownerKind: "agent",
        ownerLabel: TrimmedNonEmptyString.make("claude"),
        cpuPercent: 12.3,
        residentBytes: 128 * 1024 * 1024,
      }),
      proc({
        pid: 40,
        ppid: 20,
        name: "cargo",
        category: "server-child",
        threadId: otherThreadId,
        ownerKind: "agent",
        ownerLabel: TrimmedNonEmptyString.make("codex"),
        cpuPercent: 185.4,
        residentBytes: 512 * 1024 * 1024,
      }),
    ];
    return Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      const all = yield* toolkit
        .handle("t3_environment_processes", {})
        .pipe(Stream.unwrap, Stream.runCollect);
      const payload = all.at(-1)?.result as {
        readonly callerThreadId: string | null;
        readonly threads: ReadonlyArray<{
          readonly threadId: string;
          readonly isCaller: boolean;
          readonly cpuPercent: number;
        }>;
        readonly sharedAndSystem: { readonly processes: ReadonlyArray<{ readonly pid: number }> };
        readonly machine: { readonly cpuCount: number };
      };
      expect(payload.callerThreadId).toBe(threadId);
      expect(payload.machine.cpuCount).toBeGreaterThan(0);
      // Heaviest thread is ranked first; caller thread is flagged.
      expect(
        payload.threads.map((item) => [item.threadId, item.isCaller, item.cpuPercent]),
      ).toEqual([
        [otherThreadId, false, 185.4],
        [threadId, true, 12.3],
      ]);
      // Without includeSystem, only shared-provider processes are listed in sharedAndSystem.
      expect(payload.sharedAndSystem.processes.map((item) => item.pid)).toEqual([20]);

      const withSystem = yield* toolkit
        .handle("t3_environment_processes", { includeSystem: true })
        .pipe(Stream.unwrap, Stream.runCollect);
      const withSystemPayload = withSystem.at(-1)?.result as {
        readonly sharedAndSystem: { readonly processes: ReadonlyArray<{ readonly pid: number }> };
      };
      expect(withSystemPayload.sharedAndSystem.processes.map((item) => item.pid)).toEqual([20, 10]);

      // Filtering by threadId keeps sharedAndSystem empty so totals and lists agree.
      const filtered = yield* toolkit
        .handle("t3_environment_processes", { threadId, includeSystem: true })
        .pipe(Stream.unwrap, Stream.runCollect);
      const filteredPayload = filtered.at(-1)?.result as {
        readonly threads: ReadonlyArray<{ readonly threadId: string }>;
        readonly sharedAndSystem: {
          readonly processCount: number;
          readonly processes: ReadonlyArray<{ readonly pid: number }>;
        };
      };
      expect(filteredPayload.threads.map((item) => item.threadId)).toEqual([threadId]);
      expect(filteredPayload.sharedAndSystem.processCount).toBe(0);
      expect(filteredPayload.sharedAndSystem.processes).toEqual([]);
    }).pipe(Effect.provide(layerEnvironment({ telemetryProcesses })));
  },
);

it.effect(
  "t3_environment_process_signal allows only calling thread children and refuses shared/other/unattributed processes",
  () => {
    const otherThreadId = ThreadId.make("thread:other");
    const seenAt = DateTime.makeUnsafe("2026-10-18T00:00:00.000Z");
    const proc = ({
      pid,
      startTimeMs = 123456,
      ...rest
    }: Partial<ResourceTelemetryProcess> & {
      readonly pid: number;
      readonly startTimeMs?: number;
      readonly ppid: number;
      readonly name: string;
    }): ResourceTelemetryProcess => ({
      identity: { pid, startTimeMs },
      childPids: [],
      depth: 1,
      command: rest.name,
      status: "Running",
      category: "server-child",
      cpuPercent: 0,
      cpuTimeMs: 0,
      residentBytes: 10 * 1024 * 1024,
      peakResidentBytes: 10 * 1024 * 1024,
      virtualBytes: 20 * 1024 * 1024,
      ioReadBytes: 0,
      ioWriteBytes: 0,
      ioReadBytesPerSecond: 0,
      ioWriteBytesPerSecond: 0,
      ioSemantics: "storage",
      runTimeMs: 12_000,
      firstSeenAt: seenAt,
      lastSeenAt: seenAt,
      ...rest,
    });
    const telemetryProcesses = [
      proc({ pid: 4242, ppid: 10, name: "vitest", threadId, ownerKind: "agent" }),
      proc({ pid: 4243, ppid: 10, name: "cargo", threadId: otherThreadId, ownerKind: "agent" }),
      proc({
        pid: 4244,
        ppid: 10,
        name: "codex",
        category: "provider-root",
        ownerKind: "shared-provider",
        ownerLabel: TrimmedNonEmptyString.make("codex"),
      }),
      proc({ pid: 4245, ppid: 10, name: "launcher", category: "server-child" }),
      proc({
        pid: 4246,
        ppid: 10,
        name: "claude",
        category: "provider-root",
        threadId,
        ownerKind: "agent",
      }),
    ];
    const calls: Array<{
      readonly pid: number;
      readonly startTimeMs: number;
      readonly signal: string;
    }> = [];
    return Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;

      const own = yield* toolkit
        .handle("t3_environment_process_signal", {
          pid: 4242,
          startTimeMs: 123456,
          signal: "SIGINT",
        })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(calls).toEqual([{ pid: 4242, startTimeMs: 123456, signal: "SIGINT" }]);
      expect(own.at(-1)?.result).toEqual({
        pid: 4242,
        signal: "SIGINT",
        signaled: true,
        message: null,
      });

      const otherThread = yield* toolkit
        .handle("t3_environment_process_signal", {
          pid: 4243,
          startTimeMs: 123456,
          signal: "SIGKILL",
        })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(otherThread.at(-1)?.isFailure).toBe(true);

      const sharedProvider = yield* toolkit
        .handle("t3_environment_process_signal", {
          pid: 4244,
          startTimeMs: 123456,
          signal: "SIGKILL",
        })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(sharedProvider.at(-1)?.isFailure).toBe(true);

      const unattributed = yield* toolkit
        .handle("t3_environment_process_signal", {
          pid: 4245,
          startTimeMs: 123456,
          signal: "SIGKILL",
        })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(unattributed.at(-1)?.isFailure).toBe(true);

      const missing = yield* toolkit
        .handle("t3_environment_process_signal", {
          pid: 4242,
          startTimeMs: 999999,
          signal: "SIGINT",
        })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(missing.at(-1)?.isFailure).toBe(true);

      const ownProviderRoot = yield* toolkit
        .handle("t3_environment_process_signal", {
          pid: 4246,
          startTimeMs: 123456,
          signal: "SIGKILL",
        })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(ownProviderRoot.at(-1)?.isFailure).toBe(true);

      // None of the refused calls reached ProcessDiagnostics.signal.
      expect(calls).toHaveLength(1);
    }).pipe(
      Effect.provide(
        layerEnvironment({
          telemetryProcesses,
          signalProcess: (input) => {
            calls.push(input);
            return Effect.succeed({
              pid: input.pid,
              signal: input.signal,
              signaled: true,
              message: Option.none(),
            });
          },
        }),
      ),
    );
  },
);
