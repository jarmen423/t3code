import {
  BackgroundActivityProfile,
  BackgroundActivityProfileSelection,
  ExecutionEnvironmentDescriptor,
  HostPressureLevel,
  McpServerName,
  NonNegativeInt,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  PositiveInt,
  ProjectId,
  ResourceTelemetryProcessCategory,
  ResourceTelemetryProcessOwnerKind,
  ResourceTelemetrySourceStatus,
  ServerProcessSignal,
  ServerSettings,
  SecretRef,
  ServerSettingsPatch,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";
import * as ProcessDiagnostics from "../../../diagnostics/ProcessDiagnostics.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as ResourceTelemetry from "../../../resourceTelemetry/ResourceTelemetry.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const PreferenceFields = {
  defaultThreadEnvMode: ServerSettings.fields.defaultThreadEnvMode,
  newWorktreesStartFromOrigin: ServerSettings.fields.newWorktreesStartFromOrigin,
  enableProviderUpdateChecks: ServerSettings.fields.enableProviderUpdateChecks,
  backgroundActivity: Schema.Struct({ profile: BackgroundActivityProfileSelection }),
  sourceControlWritingStyle: Schema.Struct({
    mode: Schema.String,
    followChangeRequestTemplates: Schema.Boolean,
    customInstructions: Schema.String,
    truncated: Schema.Boolean,
  }),
};
const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ServerEnvironment.ServerEnvironment,
    Settings.ServerSettingsService,
    ThreadCommandExecutor.ThreadCommandExecutor,
    HostResources.HostResources,
    McpSignIn.McpSignIn,
  ],
};
const Machine = Schema.Struct({
  pressure: Schema.Struct({
    memory: HostPressureLevel,
    cpu: HostPressureLevel,
    io: HostPressureLevel,
    disk: HostPressureLevel,
  }).annotate({
    description:
      "Whether work here is stalling, by cause. `none` is fine even when busy; `elevated` slows agents; `severe` stalls or fails them.",
  }),
  cpuCount: Schema.Number,
  cpuUsedPercent: Schema.NullOr(Schema.Number),
  memoryAvailableGb: Schema.Number,
  memoryTotalGb: Schema.Number,
  diskFreeGb: Schema.NullOr(Schema.Number),
});
const EnvironmentReadTool = Tool.make("t3_environment_read", {
  ...shared,
  description:
    "Read this server's identity, preferences and current machine load. To pick the least loaded machine, read each linked environment and compare `machine`. For per-thread processes/PIDs: `t3_environment_processes`. Providers and models: `orchestrator_capabilities`.",
  parameters: Schema.Struct({ environmentId: OrchestratorMcpEnvironmentTarget }),
  success: Schema.Struct({
    environmentId: ExecutionEnvironmentDescriptor.fields.environmentId,
    label: Schema.String,
    serverVersion: Schema.String,
    platform: ExecutionEnvironmentDescriptor.fields.platform,
    preferences: Schema.Struct(PreferenceFields),
    /** Absent from older servers. */
    machine: Schema.optionalKey(Machine),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const ProcessEntry = Schema.Struct({
  pid: PositiveInt,
  ppid: NonNegativeInt,
  startTimeMs: NonNegativeInt,
  name: Schema.String,
  category: ResourceTelemetryProcessCategory,
  ownerKind: Schema.optionalKey(ResourceTelemetryProcessOwnerKind),
  ownerLabel: Schema.optionalKey(Schema.String),
  cpuPercent: Schema.Number,
  memoryMb: Schema.Number,
  runTimeSec: NonNegativeInt,
  signalable: Schema.Boolean,
});

const ThreadProcessGroup = Schema.Struct({
  threadId: ThreadId,
  title: Schema.NullOr(Schema.String),
  projectId: Schema.NullOr(ProjectId),
  isCaller: Schema.Boolean,
  processCount: NonNegativeInt,
  omittedCount: NonNegativeInt,
  cpuPercent: Schema.Number,
  memoryMb: Schema.Number,
  processes: Schema.Array(ProcessEntry),
});

const processShared = {
  ...shared,
  dependencies: [
    ...shared.dependencies,
    ResourceTelemetry.ResourceTelemetry,
    ProcessDiagnostics.ProcessDiagnostics,
  ],
};

const EnvironmentProcessesTool = Tool.make("t3_environment_processes", {
  ...processShared,
  description:
    "Inspect live machine load and T3 processes grouped by owning agent thread (PID, CPU%, RAM, uptime) on this or a linked environment. Use when checking machine headroom or diagnosing slow/runaway processes.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    includeSystem: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    environmentId: ExecutionEnvironmentDescriptor.fields.environmentId,
    label: Schema.String,
    callerThreadId: Schema.NullOr(ThreadId),
    sampledAt: Schema.String,
    monitorStatus: ResourceTelemetrySourceStatus,
    attributionNote: Schema.optionalKey(Schema.String),
    machine: Machine,
    totals: Schema.Struct({
      threadCount: NonNegativeInt,
      processCount: NonNegativeInt,
      cpuPercent: Schema.Number,
      memoryMb: Schema.Number,
    }),
    threads: Schema.Array(ThreadProcessGroup),
    sharedAndSystem: Schema.Struct({
      processCount: NonNegativeInt,
      omittedCount: NonNegativeInt,
      cpuPercent: Schema.Number,
      memoryMb: Schema.Number,
      processes: Schema.Array(ProcessEntry),
    }),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const EnvironmentProcessSignalTool = Tool.make("t3_environment_process_signal", {
  ...processShared,
  description:
    "Send SIGINT or SIGKILL to a signalable child process owned by the calling thread on this environment only (never shared provider daemons, server internals, or other threads), using pid and startTimeMs from `t3_environment_processes`.",
  parameters: Schema.Struct({
    pid: PositiveInt,
    startTimeMs: NonNegativeInt,
    signal: ServerProcessSignal,
  }),
  success: Schema.Struct({
    pid: PositiveInt,
    signal: ServerProcessSignal,
    signaled: Schema.Boolean,
    message: Schema.NullOr(Schema.String),
  }),
}).annotate(Tool.Destructive, true);
const EnvironmentPreferencesTool = Tool.make("t3_environment_preferences_update", {
  ...shared,
  description:
    "Update environment-wide preferences. Live full-access or default caller thread only. Omitted fields are unchanged; `customInstructions: ''` clears it.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    defaultThreadEnvMode: ServerSettingsPatch.fields.defaultThreadEnvMode,
    newWorktreesStartFromOrigin: ServerSettingsPatch.fields.newWorktreesStartFromOrigin,
    enableProviderUpdateChecks: ServerSettingsPatch.fields.enableProviderUpdateChecks,
    backgroundActivity: Schema.optionalKey(Schema.Struct({ profile: BackgroundActivityProfile })),
    sourceControlWritingStyle: ServerSettingsPatch.fields.sourceControlWritingStyle,
  }),
  success: Schema.Struct(PreferenceFields),
}).annotate(Tool.Destructive, true);
// A secret is never a plain value: settings.json holds plain values as written.
const McpValueRead = Schema.Union([Schema.String, Schema.Struct({ stored: Schema.Boolean })]);
const McpValueWrite = Schema.Union([
  Schema.String,
  Schema.Struct({ secretRef: SecretRef, prefix: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ stored: Schema.Literal(true) }),
]);
const mcpServerFields = <Value extends Schema.Top>(value: Value) =>
  Schema.Struct({
    enabled: Schema.optionalKey(Schema.Boolean),
    command: Schema.optionalKey(TrimmedNonEmptyString),
    args: Schema.optionalKey(Schema.Array(Schema.String)),
    env: Schema.optionalKey(Schema.Record(TrimmedNonEmptyString, value)),
    url: Schema.optionalKey(TrimmedNonEmptyString),
    headers: Schema.optionalKey(Schema.Record(TrimmedNonEmptyString, value)),
    oauth: Schema.optionalKey(
      Schema.Struct({
        clientId: TrimmedNonEmptyString,
        clientSecret: Schema.optionalKey(value),
      }),
    ),
  });
const mcpShared = {
  ...shared,
  dependencies: [...shared.dependencies, SecretRequests.SecretRequests, Project.ProjectService],
};
const McpServersReadTool = Tool.make("t3_mcp_servers_read", {
  ...mcpShared,
  description:
    "List the MCP servers this environment gives agents, or with `projectId` that project's own entries. A secret shows as `{ stored }`.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
  }),
  success: Schema.Struct({
    servers: Schema.Record(McpServerName, mcpServerFields(McpValueRead)),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const McpServerUpdateTool = Tool.make("t3_mcp_server_update", {
  ...mcpShared,
  description:
    "Add, replace or remove (`server: null`) an MCP server this environment gives agents. Live full-access or default caller only. `command` (+ `args`, `env`) or `url` (+ `headers`, `oauth` for a client the user registered with a server that needs one, such as Google's). Values are saved as written, so a secret is `${ENV_VAR}`, `{ secretRef, prefix? }` from `request_secret`, or `{ stored: true }` to keep one. With `projectId`, that project only; there `{ enabled }` alone switches the environment's server.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
    name: McpServerName,
    server: Schema.NullOr(mcpServerFields(McpValueWrite)),
  }),
  success: Schema.Struct({
    servers: Schema.Record(McpServerName, mcpServerFields(McpValueRead)),
  }),
}).annotate(Tool.Destructive, true);
export const EnvironmentToolkit = Toolkit.make(
  EnvironmentReadTool,
  EnvironmentProcessesTool,
  EnvironmentProcessSignalTool,
  EnvironmentPreferencesTool,
  McpServersReadTool,
  McpServerUpdateTool,
);
