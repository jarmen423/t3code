import { graphemeSegmenter } from "../../../utils/graphemePrefix.ts";

import {
  type McpServerConfig,
  type McpServerProjectOverride,
  type McpServerVariable,
  OrchestratorMcpFailure,
  type ProjectId,
  type ResourceTelemetryProcess,
  type SecretRef,
  type ServerSettings,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ProcessDiagnostics from "../../../diagnostics/ProcessDiagnostics.ts";
import * as Environment from "../../../environment/ServerEnvironment.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as ResourceTelemetry from "../../../resourceTelemetry/ResourceTelemetry.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller, unavailable } from "../../threadAccess.ts";
import { EnvironmentToolkit } from "./tools.ts";

const MARK = /^\p{M}/u;

// Keep whole grapheme clusters within the code point limit so a flag or joined emoji is never cut.
function cutInstructions(text: string, limit: number) {
  const starts: number[] = [];
  let count = 0;
  for (const { index, segment } of graphemeSegmenter().segment(text)) {
    count += Array.from(segment).length;
    if (count > limit) {
      // Segmenter splits some dependent vowel signs (Myanmar ါ) off their letter; drop the letter too.
      let end = index;
      while (end > 0 && MARK.test(text.slice(end, end + 2))) end = starts.pop() ?? 0;
      return { text: text.slice(0, end), truncated: true };
    }
    starts.push(index);
  }
  return { text, truncated: false };
}

export function preferences(settings: ServerSettings) {
  const {
    defaultThreadEnvMode,
    newWorktreesStartFromOrigin,
    enableProviderUpdateChecks,
    backgroundActivity,
    sourceControlWritingStyle,
  } = settings;
  const instructions = cutInstructions(sourceControlWritingStyle.customInstructions, 4000);
  return {
    defaultThreadEnvMode,
    newWorktreesStartFromOrigin,
    enableProviderUpdateChecks,
    backgroundActivity: { profile: backgroundActivity.profile },
    sourceControlWritingStyle: {
      ...sourceControlWritingStyle,
      customInstructions: instructions.text,
      truncated: instructions.truncated,
    },
  };
}
type McpServerEntry = McpServerConfig | McpServerProjectOverride;

/** MCP servers as `t3_mcp_servers_read` shows them: a secret only as `{ stored }`. */
function mcpServersView(servers: { readonly [name: string]: McpServerEntry }) {
  const values = (variables: ReadonlyArray<McpServerVariable>) =>
    Object.fromEntries(
      variables.map((variable) => [
        variable.name,
        variable.sensitive ? { stored: variable.value !== "" } : variable.value,
      ]),
    );
  return {
    servers: Object.fromEntries(
      Object.entries(servers).map(([name, { enabled, transport }]) => [
        name,
        transport === undefined
          ? { enabled }
          : transport.type === "stdio"
            ? {
                enabled,
                command: transport.command,
                args: transport.args,
                env: values(transport.env),
              }
            : {
                enabled,
                url: transport.url,
                headers: values(transport.headers),
                ...(transport.oauth === undefined
                  ? {}
                  : {
                      oauth: {
                        clientId: transport.oauth.clientId,
                        ...(transport.oauth.clientSecret === undefined
                          ? {}
                          : {
                              clientSecret: transport.oauth.clientSecret.sensitive
                                ? { stored: transport.oauth.clientSecret.value !== "" }
                                : transport.oauth.clientSecret.value,
                            }),
                      },
                    }),
              },
      ]),
    ),
  };
}

type McpValue =
  | string
  | { readonly secretRef: SecretRef; readonly prefix?: string }
  | { readonly stored: true };
interface McpServerInput {
  readonly enabled?: boolean;
  readonly command?: string;
  readonly args?: ReadonlyArray<string>;
  readonly env?: { readonly [name: string]: McpValue };
  readonly url?: string;
  readonly headers?: { readonly [name: string]: McpValue };
  readonly oauth?: { readonly clientId: string; readonly clientSecret?: McpValue };
}
const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const mcpServerConfig = Effect.fn("EnvironmentToolkit.mcpServerConfig")(function* (
  server: McpServerInput,
  existing: McpServerEntry | undefined,
  projectId: ProjectId | undefined,
) {
  if ((server.command === undefined) === (server.url === undefined)) {
    return yield* invalid("Give either `command` or `url`.");
  }
  if (server.command !== undefined && server.headers !== undefined) {
    return yield* invalid("`headers` go with `url`.");
  }
  if (server.url !== undefined && (server.args !== undefined || server.env !== undefined)) {
    return yield* invalid("`args` and `env` go with `command`.");
  }
  if (server.command !== undefined && server.oauth !== undefined) {
    return yield* invalid("`oauth` goes with `url`.");
  }
  const entries = Object.entries(
    (server.command === undefined ? server.headers : server.env) ?? {},
  );
  // Keys are stored per transport (env or header), so one survives only on the same transport.
  const transport = existing?.transport;
  const sameTransport =
    transport !== undefined && (server.command !== undefined) === (transport.type === "stdio");
  const stored = new Set(
    (!sameTransport ? [] : transport.type === "stdio" ? transport.env : transport.headers).flatMap(
      (variable) => (variable.sensitive && variable.value !== "" ? [variable.name] : []),
    ),
  );
  // Checked before any secretRef is used: each one is good for a single save.
  for (const [name, value] of entries) {
    if (typeof value === "string") continue;
    if ("stored" in value && !stored.has(name)) {
      return yield* invalid(`No secret is stored for ${name}.`);
    }
    if ("secretRef" in value && projectId === undefined) {
      return yield* invalid("A `secretRef` can only be used from the thread that asked for it.");
    }
  }
  const oauthSecret = server.oauth?.clientSecret;
  const storedOAuthSecret =
    transport?.type === "http" &&
    transport.oauth?.clientSecret?.sensitive === true &&
    transport.oauth.clientSecret.value !== "";
  if (oauthSecret !== undefined && typeof oauthSecret !== "string") {
    if ("stored" in oauthSecret && !storedOAuthSecret) {
      return yield* invalid("No OAuth client secret is stored for this server.");
    }
    if ("secretRef" in oauthSecret && projectId === undefined) {
      return yield* invalid("A `secretRef` can only be used from the thread that asked for it.");
    }
  }
  const secretRequests = yield* SecretRequests.SecretRequests;
  const variables = yield* Effect.forEach(
    entries,
    ([name, value]): Effect.Effect<McpServerVariable, OrchestratorMcpFailure> =>
      typeof value === "string"
        ? Effect.succeed({ name, value, sensitive: false })
        : "stored" in value
          ? Effect.succeed({ name, value: "", sensitive: true, valueRedacted: true })
          : secretRequests.consume({ ref: value.secretRef, projectId: projectId! }).pipe(
              Effect.mapError((error) => invalid(error.message)),
              Effect.map((secret) => ({
                name,
                value: (value.prefix ?? "") + secret,
                sensitive: true,
              })),
            ),
  );
  const clientSecret =
    oauthSecret === undefined
      ? undefined
      : typeof oauthSecret === "string"
        ? { value: oauthSecret, sensitive: false }
        : "stored" in oauthSecret
          ? { value: "", sensitive: true, valueRedacted: true }
          : yield* secretRequests
              .consume({ ref: oauthSecret.secretRef, projectId: projectId! })
              .pipe(
                Effect.mapError((error) => invalid(error.message)),
                Effect.map((secret) => ({
                  value: (oauthSecret.prefix ?? "") + secret,
                  sensitive: true,
                })),
              );
  const oauth =
    server.oauth === undefined
      ? {}
      : {
          oauth: {
            clientId: server.oauth.clientId,
            ...(clientSecret === undefined ? {} : { clientSecret }),
          },
        };
  return {
    enabled: server.enabled ?? true,
    transport:
      server.command === undefined
        ? { type: "http" as const, url: server.url!, headers: variables, ...oauth }
        : {
            type: "stdio" as const,
            command: server.command,
            args: server.args ?? [],
            env: variables,
          },
  } satisfies McpServerConfig;
});

/** A project's entry: its own server, or with only `enabled`, a switch on the environment's. */
const projectServerEntry = Effect.fn("EnvironmentToolkit.projectServerEntry")(function* (
  server: McpServerInput,
  existing: McpServerProjectOverride | undefined,
  inherited: McpServerConfig | undefined,
  projectId: ProjectId | undefined,
) {
  if (server.command !== undefined || server.url !== undefined) {
    return yield* mcpServerConfig(server, existing, projectId);
  }
  if (server.args !== undefined || server.env !== undefined || server.headers !== undefined) {
    return yield* invalid(
      "Give `command` or `url`, or only `enabled` to switch the environment's.",
    );
  }
  if (inherited === undefined) {
    return yield* invalid("The environment has no server by that name to switch.");
  }
  return { enabled: server.enabled ?? true } satisfies McpServerProjectOverride;
});

const requireProject = Effect.fn("EnvironmentToolkit.requireProject")(function* (
  projectId: ProjectId,
) {
  const projects = yield* Project.ProjectService;
  const project = yield* projects.getById(projectId).pipe(Effect.mapError(unavailable));
  if (Option.isNone(project)) return yield* invalid("The project was not found.");
});

const GB = 1e9;
const MIB = 1024 * 1024;
const MAX_PROCESSES_PER_THREAD = 15;
const MAX_SHARED_SYSTEM_PROCESSES = 20;
const gigabytes = (bytes: number) => Math.round((bytes / GB) * 10) / 10;
const megabytes = (bytes: number) => Math.round((bytes / MIB) * 10) / 10;
const roundCpu = (percent: number) => Math.round(percent * 10) / 10;

function isSignalableForMcp(process: ResourceTelemetryProcess): boolean {
  // Exclude `provider-root` so an agent cannot accidentally SIGKILL its own CLI mid-turn.
  return process.category === "server-child" || process.category === "terminal-root";
}

function isCallerAllowedToSignal(
  process: ResourceTelemetryProcess,
  callerThreadId: ThreadId | null,
  isLinkedCaller: boolean,
): boolean {
  if (isLinkedCaller) return false;
  if (!isSignalableForMcp(process)) return false;
  if (process.ownerKind === "shared-provider") return false;
  if (process.threadId === undefined) return false;
  if (callerThreadId !== null && process.threadId !== callerThreadId) return false;
  return true;
}

function toMcpProcessEntry(
  process: ResourceTelemetryProcess,
  callerThreadId: ThreadId | null,
  isLinkedCaller: boolean,
) {
  return {
    pid: process.identity.pid,
    ppid: process.ppid,
    startTimeMs: process.identity.startTimeMs,
    name: process.name || process.command || "unknown",
    category: process.category,
    ...(process.ownerKind === undefined ? {} : { ownerKind: process.ownerKind }),
    ...(process.ownerLabel === undefined ? {} : { ownerLabel: process.ownerLabel }),
    cpuPercent: roundCpu(process.cpuPercent),
    memoryMb: megabytes(process.residentBytes),
    runTimeSec: Math.max(0, Math.floor(process.runTimeMs / 1_000)),
    signalable: isCallerAllowedToSignal(process, callerThreadId, isLinkedCaller),
  };
}

function compareMcpProcessByLoad(
  left: ResourceTelemetryProcess,
  right: ResourceTelemetryProcess,
): number {
  return (
    right.cpuPercent - left.cpuPercent ||
    right.residentBytes - left.residentBytes ||
    left.identity.pid - right.identity.pid
  );
}

const machine = Effect.gen(function* () {
  const hostResources = yield* HostResources.HostResources;
  const [snapshot, pressure] = yield* Effect.all([hostResources.read, hostResources.readPressure], {
    concurrency: "unbounded",
  });
  return {
    pressure: {
      memory: pressure.memory,
      cpu: pressure.cpu,
      io: pressure.io,
      disk: pressure.disk,
    },
    cpuCount: snapshot.cpuCount,
    cpuUsedPercent:
      snapshot.cpuUtilization === null ? null : Math.round(snapshot.cpuUtilization * 100),
    memoryAvailableGb: gigabytes(snapshot.availableMemoryBytes),
    memoryTotalGb: gigabytes(snapshot.totalMemoryBytes),
    diskFreeGb:
      snapshot.diskFreeBytes === undefined || snapshot.diskFreeBytes === null
        ? null
        : gigabytes(snapshot.diskFreeBytes),
  };
});

const access = Effect.gen(function* () {
  const context = yield* readCaller();
  const environment = yield* Environment.ServerEnvironment;
  const descriptor = yield* environment.getDescriptor;
  if (descriptor.environmentId !== context.scope.environmentId)
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "This credential belongs to another environment.",
    });
  return { ...context, descriptor, settings: yield* Settings.ServerSettingsService };
});
export const layer = McpToolAccess.toLayer(EnvironmentToolkit, {
  t3_environment_read: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const { descriptor, settings } = yield* access;
      const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
      return {
        environmentId: descriptor.environmentId,
        label: descriptor.label,
        serverVersion: descriptor.serverVersion,
        platform: descriptor.platform,
        preferences: preferences(current),
        machine: yield* machine,
      };
    }),
  ),
  t3_environment_processes: McpToolAccess.reads(({ threadId, includeSystem }) =>
    Effect.gen(function* () {
      const { descriptor, scope } = yield* access;
      const telemetry = yield* ResourceTelemetry.ResourceTelemetry;
      const threadsService = yield* ThreadManagementService.ThreadManagementService;
      const [machineSnapshot, telemetrySnapshot] = yield* Effect.all(
        [machine, telemetry.refresh.pipe(Effect.catch(() => telemetry.latest))],
        { concurrency: "unbounded" },
      );

      const byThread = new Map<ThreadId, Array<ResourceTelemetryProcess>>();
      const sharedAndSystemProcesses: Array<ResourceTelemetryProcess> = [];
      let hasSharedProvider = false;
      for (const proc of telemetrySnapshot.processes) {
        if (proc.ownerKind === "shared-provider") hasSharedProvider = true;
        if (proc.threadId !== undefined) {
          if (threadId !== undefined && proc.threadId !== threadId) continue;
          const list = byThread.get(proc.threadId) ?? [];
          list.push(proc);
          byThread.set(proc.threadId, list);
        } else if (threadId === undefined) {
          sharedAndSystemProcesses.push(proc);
        }
      }

      const callerThreadId = scope.thread?.threadId ?? null;
      const isLinkedCaller = scope.client?.linked === true;
      const threadGroups = yield* Effect.forEach(
        [...byThread.entries()],
        ([id, procs]) =>
          threadsService.getThreadShell(id).pipe(
            Effect.orElseSucceed(() => null),
            Effect.map((shell) => {
              const cpuPercent = roundCpu(procs.reduce((sum, item) => sum + item.cpuPercent, 0));
              const memoryMb = megabytes(procs.reduce((sum, item) => sum + item.residentBytes, 0));
              const sorted = procs.toSorted(compareMcpProcessByLoad);
              const capped = sorted.slice(0, MAX_PROCESSES_PER_THREAD);
              return {
                threadId: id,
                title: shell?.title ?? null,
                projectId: shell?.projectId ?? null,
                isCaller: callerThreadId === id,
                processCount: procs.length,
                omittedCount: Math.max(0, sorted.length - capped.length),
                cpuPercent,
                memoryMb,
                processes: capped.map((item) =>
                  toMcpProcessEntry(item, callerThreadId, isLinkedCaller),
                ),
              };
            }),
          ),
        { concurrency: 8 },
      );
      threadGroups.sort(
        (left, right) =>
          right.cpuPercent - left.cpuPercent ||
          right.memoryMb - left.memoryMb ||
          left.threadId.localeCompare(right.threadId),
      );

      const sharedCpu = roundCpu(
        sharedAndSystemProcesses.reduce((sum, item) => sum + item.cpuPercent, 0),
      );
      const sharedMem = megabytes(
        sharedAndSystemProcesses.reduce((sum, item) => sum + item.residentBytes, 0),
      );
      const filteredShared = (
        includeSystem === true
          ? sharedAndSystemProcesses
          : sharedAndSystemProcesses.filter((item) => item.ownerKind === "shared-provider")
      ).toSorted(compareMcpProcessByLoad);
      const cappedShared = filteredShared.slice(0, MAX_SHARED_SYSTEM_PROCESSES);

      const totalProcessCount =
        threadGroups.reduce((sum, group) => sum + group.processCount, 0) +
        sharedAndSystemProcesses.length;
      const totalCpu = roundCpu(
        threadGroups.reduce((sum, group) => sum + group.cpuPercent, 0) + sharedCpu,
      );
      const totalMem =
        Math.round(
          (threadGroups.reduce((sum, group) => sum + group.memoryMb, 0) + sharedMem) * 10,
        ) / 10;

      const attributionNote =
        descriptor.platform.os === "windows" && hasSharedProvider
          ? "On Windows, commands spawned by shared provider backends (Codex, Cursor, OpenCode) cannot be attributed to individual threads and appear under sharedAndSystem."
          : undefined;

      return {
        environmentId: descriptor.environmentId,
        label: descriptor.label,
        callerThreadId,
        sampledAt: DateTime.formatIso(telemetrySnapshot.readAt),
        monitorStatus: telemetrySnapshot.health.native.status,
        ...(attributionNote === undefined ? {} : { attributionNote }),
        machine: machineSnapshot,
        totals: {
          threadCount: threadGroups.length,
          processCount: totalProcessCount,
          cpuPercent: totalCpu,
          memoryMb: totalMem,
        },
        threads: threadGroups,
        sharedAndSystem: {
          processCount: sharedAndSystemProcesses.length,
          omittedCount: Math.max(0, filteredShared.length - cappedShared.length),
          cpuPercent: sharedCpu,
          memoryMb: sharedMem,
          processes: cappedShared.map((item) =>
            toMcpProcessEntry(item, callerThreadId, isLinkedCaller),
          ),
        },
      };
    }),
  ),
  t3_environment_process_signal: McpToolAccess.writesEnvironment(
    (input, check) =>
      Effect.gen(function* () {
        yield* check;
        const { scope } = yield* access;
        const telemetry = yield* ResourceTelemetry.ResourceTelemetry;
        const snapshot = yield* telemetry.refresh.pipe(Effect.catch(() => telemetry.latest));
        const target = snapshot.processes.find(
          (proc) =>
            proc.identity.pid === input.pid && proc.identity.startTimeMs === input.startTimeMs,
        );
        if (target === undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `Process ${input.pid} (startTimeMs=${input.startTimeMs}) is not currently running or was replaced by another process.`,
          });
        }
        if (target.ownerKind === "shared-provider") {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: `Refusing to signal shared provider process ${input.pid} (${target.ownerLabel ?? target.name}) because it serves multiple threads.`,
          });
        }
        if (target.threadId === undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: `Refusing to signal process ${input.pid} (${target.name}) because it is not attributed to an agent thread.`,
          });
        }
        const callerThreadId = scope.thread?.threadId ?? null;
        if (callerThreadId !== null && target.threadId !== callerThreadId) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: `Refusing to signal process ${input.pid}: it belongs to another thread, not the calling thread.`,
          });
        }
        if (!isSignalableForMcp(target)) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: `Refusing to signal process ${input.pid} (${target.category}).`,
          });
        }
        const diagnostics = yield* ProcessDiagnostics.ProcessDiagnostics;
        const result = yield* diagnostics.signal({
          pid: input.pid,
          startTimeMs: input.startTimeMs,
          signal: input.signal,
        });
        return {
          pid: result.pid,
          signal: result.signal,
          signaled: result.signaled,
          message: Option.getOrNull(result.message),
        };
      }),
    {
      action: "signal processes in this environment",
      fullAccessRequired:
        "Signaling processes requires a live full-access/default calling thread or a full-access client.",
    },
  ),
  t3_environment_preferences_update: McpToolAccess.writesEnvironment((patch, check) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const update = Effect.gen(function* () {
        // The turn may have ended, or the thread's modes changed, while this waited for the lock.
        yield* check;
        const { settings } = yield* access;
        return preferences(
          yield* settings.updateSettings(patch).pipe(Effect.mapError(unavailable)),
        );
      });
      return yield* scope.thread === undefined
        ? update
        : executor.withLock(scope.thread.threadId, update);
    }),
  ),
  t3_mcp_servers_read: McpToolAccess.reads(({ projectId }) =>
    Effect.gen(function* () {
      const { settings } = yield* access;
      const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
      if (projectId === undefined) return mcpServersView(current.mcpServers);
      yield* requireProject(projectId);
      return mcpServersView(current.projectSettingsOverrides[projectId]?.mcpServers ?? {});
    }),
  ),
  t3_mcp_server_update: McpToolAccess.writesEnvironment(({ projectId, name, server }, check) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const update = Effect.gen(function* () {
        const { caller } = yield* check;
        const { settings } = yield* access;
        const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
        if (projectId !== undefined) {
          yield* requireProject(projectId);
          const entry =
            server === null
              ? null
              : yield* projectServerEntry(
                  server,
                  current.projectSettingsOverrides[projectId]?.mcpServers?.[name],
                  current.mcpServers[name],
                  caller?.projectId,
                );
          const saved = yield* settings
            .updateProjectMcpServer(projectId, name, entry)
            .pipe(Effect.mapError(unavailable));
          return mcpServersView(saved.projectSettingsOverrides[projectId]?.mcpServers ?? {});
        }
        const config =
          server === null
            ? null
            : yield* mcpServerConfig(server, current.mcpServers[name], caller?.projectId);
        const saved = yield* (yield* McpSignIn.McpSignIn)
          .saveServer({ threadId: scope.thread?.threadId, name, config })
          .pipe(
            Effect.mapError((error) =>
              error._tag === "ProviderMcpSignInError"
                ? new OrchestratorMcpFailure({ code: "orchestration_error", message: error.detail })
                : unavailable(),
            ),
          );
        return mcpServersView(saved.mcpServers);
      });
      return yield* scope.thread === undefined
        ? update
        : executor.withLock(scope.thread.threadId, update);
    }),
  ),
});
