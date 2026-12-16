import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import {
  AuthEnvironmentMaintainScope,
  type EnvironmentId,
  type ResourceTelemetryProcess,
  type ServerProcessSignal,
} from "@t3tools/contracts";
import { Link, useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { msg, part, plural, T, useGT, useMessages } from "gt-react";
import {
  ActivityIcon,
  AlertTriangleIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CpuIcon,
  LayersIcon,
  MemoryStickIcon,
  PauseIcon,
  PinIcon,
  PlayIcon,
  SearchIcon,
  ServerIcon,
  SlidersHorizontalIcon,
  TerminalIcon,
} from "lucide-react";
import { useState, useSyncExternalStore, type ReactNode } from "react";

import { isElectron } from "~/env";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useNowMinute } from "~/hooks/useNowMinute";
import { useClientSettings } from "~/hooks/useSettings";
import { useSidebarProjectGroups } from "~/hooks/useSidebarProjectGroups";
import { formatBytes } from "~/lib/formatBytes";
import {
  useAllEnvironmentsResourceTelemetry,
  type EnvironmentResourceTelemetryEntry,
} from "~/lib/resourceTelemetryState";
import { cn } from "~/lib/utils";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { ensureLocalApi } from "~/localApi";
import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import { useVisibleThreadShells } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { readEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { ProjectFavicon } from "../ProjectFavicon";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { useForceStopThread } from "../chat/useForceStopThread";
import { ProcessSignalActions } from "../settings/ProcessSignalActions";
import { formatCpuPercent, formatCpuTime } from "../settings/ResourceTelemetryDiagnostics.logic";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarInset } from "../ui/sidebar";
import { toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  buildProcessesPageModel,
  canSignalTelemetryProcess,
  HIGH_CPU_DANGER,
  HIGH_CPU_WARNING,
  HIGH_MEM_DANGER,
  HIGH_MEM_WARNING,
  processDisplayName,
  processRowKey,
  scopedProcessProjectKey,
  scopedProcessThreadKey,
  visibleRolledUpProcessTree,
  type ProcessGroupSection,
  type ProcessProjectGroupInput,
  type ProcessSortMode,
  type ProcessThreadMetadata,
  type SharedSystemProcessRow,
  type ThreadProcessItem,
  type ThreadProcessSummary,
} from "./processesPage.logic";

function subscribeDocumentVisibility(onStoreChange: () => void): () => void {
  if (typeof document === "undefined") return () => {};
  document.addEventListener("visibilitychange", onStoreChange);
  return () => document.removeEventListener("visibilitychange", onStoreChange);
}

function readDocumentVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

const readServerDocumentVisible = () => true;

function formatElapsedShort(runTimeMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(runTimeMs / 1_000));
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function cpuToneClass(cpuPercent: number): string {
  if (cpuPercent >= HIGH_CPU_DANGER) return "text-destructive font-semibold";
  if (cpuPercent >= HIGH_CPU_WARNING) return "text-warning-foreground font-medium";
  return "text-foreground";
}

function memoryToneClass(rssBytes: number): string {
  if (rssBytes >= HIGH_MEM_DANGER) return "text-destructive font-semibold";
  if (rssBytes >= HIGH_MEM_WARNING) return "text-warning-foreground font-medium";
  return "text-foreground";
}

function processDotClass(process: ResourceTelemetryProcess): string {
  if (process.ownerKind === "terminal" || process.category === "terminal-root") return "bg-info";
  if (process.ownerKind === "shared-provider") return "bg-warning";
  if (process.category === "server") return "bg-violet-500";
  if (process.category === "resource-monitor") return "bg-warning";
  if (process.category.startsWith("electron-")) return "bg-info";
  return "bg-success";
}

function SummaryStatCard({
  icon,
  label,
  value,
  detail,
  valueClassName,
}: {
  readonly icon: ReactNode;
  readonly label: string;
  readonly value: string;
  readonly detail?: string;
  readonly valueClassName?: string;
}) {
  return (
    <div className="min-w-0 px-4 py-3.5 sm:px-5">
      <div className="flex items-center gap-1.5 text-3xs font-semibold uppercase tracking-widest text-muted-foreground/70">
        <span className="text-muted-foreground/60">{icon}</span>
        <span className="truncate">{label}</span>
      </div>
      <div
        className={cn(
          "mt-1.5 truncate font-mono text-xl font-semibold tracking-tight tabular-nums text-foreground",
          valueClassName,
        )}
      >
        {value}
      </div>
      {detail ? (
        <div className="mt-1 truncate text-2xs text-muted-foreground/70">{detail}</div>
      ) : null}
    </div>
  );
}

function PidCopyCell({ pid }: { readonly pid: number }) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "PID",
      unavailableMessage: msg("Clipboard API is unavailable while copying PID."),
      failureMessage: msg("Failed to copy PID to the clipboard."),
    },
    timeout: 1_200,
  });
  return (
    <SharedTooltipTrigger
      render={
        <button
          type="button"
          onClick={() => copyToClipboard(String(pid))}
          className="cursor-pointer font-mono text-xs tabular-nums text-muted-foreground transition-colors hover:text-foreground"
          aria-label={isCopied ? gt`Copied PID ${{ pid }}` : gt`Copy PID ${{ pid }}`}
        >
          {pid}
        </button>
      }
      label={isCopied ? gt`Copied` : gt`Copy PID`}
    />
  );
}

function ProcessSubTable({
  items,
  showEnvironmentColumn,
  environmentLabelById,
  canMaintainByEnvironmentId,
  signalingKeys,
  onSignal,
}: {
  readonly items: ReadonlyArray<ThreadProcessItem | SharedSystemProcessRow>;
  readonly showEnvironmentColumn?: boolean;
  readonly environmentLabelById?: ReadonlyMap<EnvironmentId, string>;
  readonly canMaintainByEnvironmentId: ReadonlyMap<EnvironmentId, boolean>;
  readonly signalingKeys: ReadonlySet<string>;
  readonly onSignal: (
    environmentId: EnvironmentId,
    process: ResourceTelemetryProcess,
    signal: ServerProcessSignal,
  ) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [collapsedKeys, setCollapsedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const visibleRows = visibleRolledUpProcessTree(items, collapsedKeys);

  const toggleProcess = (rowKey: string) => {
    setCollapsedKeys((current) => {
      const next = new Set(current);
      if (next.has(rowKey)) next.delete(rowKey);
      else next.add(rowKey);
      return next;
    });
  };

  return (
    <div className="border-t border-border/50 bg-muted/10">
      <div className="overflow-x-auto">
        <table className="w-full min-w-[680px] table-fixed text-left text-xs">
          <colgroup>
            <col className={showEnvironmentColumn ? "w-[32%]" : "w-[38%]"} />
            {showEnvironmentColumn ? <col className="w-[12%]" /> : null}
            <col className="w-[12%]" />
            <col className="w-[10%]" />
            <col className="w-[10%]" />
            <col className="w-[10%]" />
            <col className="w-[12%]" />
            <col className="w-[10%]" />
          </colgroup>
          <thead className="border-b border-border/40 text-3xs uppercase tracking-widest text-muted-foreground/65">
            <tr>
              <th className="py-1.5 ps-4 pe-2 font-semibold sm:ps-5">
                <T>Process</T>
              </th>
              {showEnvironmentColumn ? (
                <th className="px-2 py-1.5 font-semibold">
                  <T>Machine</T>
                </th>
              ) : null}
              <th className="px-2 py-1.5 font-semibold">
                <T>Owner</T>
              </th>
              <th className="px-2 py-1.5 text-right font-semibold">
                <T>PID</T>
              </th>
              <th className="px-2 py-1.5 text-right font-semibold">
                <T>Uptime</T>
              </th>
              <th className="px-2 py-1.5 text-right font-semibold">
                <T>CPU</T>
              </th>
              <th className="px-2 py-1.5 text-right font-semibold">
                <T>Memory</T>
              </th>
              <th className="py-1.5 ps-2 pe-4 text-right font-semibold sm:pe-5">
                <T>Signal</T>
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/40">
            {visibleRows.map(
              ({ item, hiddenDescendantCount, displayCpuPercent, displayRssBytes }) => {
                const rowKey = processRowKey(item.environmentId, item.process);
                const name = processDisplayName(item.process);
                const hasChildren = item.childPids.length > 0;
                const isCollapsed = collapsedKeys.has(rowKey);
                const signalable = canSignalTelemetryProcess(item.process);
                const canMaintain = canMaintainByEnvironmentId.get(item.environmentId) === true;
                const ownerText =
                  item.process.ownerLabel ??
                  (item.process.category === "server"
                    ? gt`Server`
                    : item.process.category === "resource-monitor"
                      ? gt`Monitor`
                      : item.process.category.startsWith("electron-")
                        ? gt`Desktop`
                        : gt`Subprocess`);

                return (
                  <tr key={rowKey} className="hover:bg-muted/25">
                    <td className="py-1.5 ps-4 pe-2 align-middle sm:ps-5">
                      <div
                        className="flex min-w-0 items-center gap-1.5"
                        style={{ paddingLeft: `${Math.min(item.relativeDepth, 6) * 14}px` }}
                      >
                        {hasChildren ? (
                          <button
                            type="button"
                            onClick={() => toggleProcess(rowKey)}
                            aria-label={
                              isCollapsed ? gt`Expand ${{ name }}` : gt`Collapse ${{ name }}`
                            }
                            className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground hover:text-foreground"
                          >
                            {isCollapsed ? (
                              <ChevronRightIcon className="size-3" />
                            ) : (
                              <ChevronDownIcon className="size-3" />
                            )}
                          </button>
                        ) : (
                          <span className="size-4 shrink-0" aria-hidden />
                        )}
                        <span
                          className={cn(
                            "size-1.5 shrink-0 rounded-full",
                            processDotClass(item.process),
                          )}
                        />
                        <SharedTooltipTrigger
                          render={
                            <span className="min-w-0 truncate font-mono text-xs text-foreground">
                              {name}
                            </span>
                          }
                          label={item.process.command || item.process.name}
                          variant="code"
                        />
                        {hiddenDescendantCount > 0 ? (
                          <SharedTooltipTrigger
                            render={
                              <span className="shrink-0 font-mono text-3xs tabular-nums text-muted-foreground">
                                (+{hiddenDescendantCount})
                              </span>
                            }
                            label={gt`Includes ${plural(
                              { count: hiddenDescendantCount },
                              {
                                one: part`${{ count: hiddenDescendantCount }} hidden subprocess`,
                                other: part`${{ count: hiddenDescendantCount }} hidden subprocesses`,
                              },
                            )}`}
                          />
                        ) : null}
                      </div>
                    </td>
                    {showEnvironmentColumn ? (
                      <td className="truncate px-2 py-1.5 align-middle text-2xs text-muted-foreground">
                        {environmentLabelById?.get(item.environmentId) ?? item.environmentId}
                      </td>
                    ) : null}
                    <td className="truncate px-2 py-1.5 align-middle text-2xs text-muted-foreground">
                      {ownerText}
                    </td>
                    <td className="px-2 py-1.5 text-right align-middle">
                      <PidCopyCell pid={item.process.identity.pid} />
                    </td>
                    <td className="px-2 py-1.5 text-right align-middle font-mono tabular-nums text-muted-foreground">
                      {formatElapsedShort(item.process.runTimeMs)}
                    </td>
                    <td
                      className={cn(
                        "px-2 py-1.5 text-right align-middle font-mono tabular-nums",
                        cpuToneClass(displayCpuPercent),
                      )}
                    >
                      <SharedTooltipTrigger
                        render={<span>{formatCpuPercent(displayCpuPercent)}%</span>}
                        label={gt`CPU time: ${{ time: formatCpuTime(item.process.cpuTimeMs / 1_000, messages) }}`}
                      />
                    </td>
                    <td
                      className={cn(
                        "px-2 py-1.5 text-right align-middle font-mono tabular-nums",
                        memoryToneClass(displayRssBytes),
                      )}
                    >
                      <SharedTooltipTrigger
                        render={<span>{formatBytes(displayRssBytes)}</span>}
                        label={gt`Peak: ${{ peak: formatBytes(item.process.peakResidentBytes) }}`}
                      />
                    </td>
                    <td className="py-1.5 ps-2 pe-4 text-right align-middle sm:pe-5">
                      {signalable ? (
                        <ProcessSignalActions
                          disabled={!canMaintain || signalingKeys.has(rowKey)}
                          onSignal={(signal) => onSignal(item.environmentId, item.process, signal)}
                        />
                      ) : (
                        <span className="text-3xs text-muted-foreground/40">-</span>
                      )}
                    </td>
                  </tr>
                );
              },
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function ThreadProcessRow({
  thread,
  showEnvironmentLabel,
  isExpanded,
  onToggleExpand,
  canMaintainByEnvironmentId,
  signalingKeys,
  onSignal,
}: {
  readonly thread: ThreadProcessSummary;
  readonly showEnvironmentLabel: boolean;
  readonly isExpanded: boolean;
  readonly onToggleExpand: () => void;
  readonly canMaintainByEnvironmentId: ReadonlyMap<EnvironmentId, boolean>;
  readonly signalingKeys: ReadonlySet<string>;
  readonly onSignal: (
    environmentId: EnvironmentId,
    process: ResourceTelemetryProcess,
    signal: ServerProcessSignal,
  ) => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const forceStop = useForceStopThread(thread.environmentId);
  const threadRef = scopeThreadRef(thread.environmentId, thread.threadId);
  const displayTitle = thread.title ?? gt`Thread ${{ id: thread.threadId.slice(0, 8) }}`;

  const openThread = () => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    });
  };

  return (
    <div className="border-t border-border/50 first:border-t-0">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2.5 sm:flex-nowrap sm:px-5">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <button
            type="button"
            onClick={onToggleExpand}
            aria-expanded={isExpanded}
            aria-label={
              isExpanded
                ? gt`Collapse processes for ${{ title: displayTitle }}`
                : gt`Expand processes for ${{ title: displayTitle }}`
            }
            className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
          >
            {isExpanded ? (
              <ChevronDownIcon className="size-3.5" />
            ) : (
              <ChevronRightIcon className="size-3.5" />
            )}
          </button>

          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-2">
              <span className="min-w-0 truncate *:max-w-full">
                <InlineButton onClick={openThread}>
                  <span className="truncate font-medium text-foreground">{displayTitle}</span>
                </InlineButton>
              </span>
              {thread.isWorking ? (
                <Badge size="sm" variant="info">
                  <T>Working</T>
                </Badge>
              ) : null}
              {thread.isSettled ? (
                <Badge size="sm" variant="secondary">
                  <T>Settled</T>
                </Badge>
              ) : null}
              {thread.isSnoozed ? (
                <Badge size="sm" variant="secondary">
                  <T>Snoozed</T>
                </Badge>
              ) : null}
              {showEnvironmentLabel ? (
                <Badge size="sm" variant="outline">
                  {thread.environmentLabel}
                </Badge>
              ) : null}
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-2xs text-muted-foreground">
              <span>
                {gt`${plural(
                  { count: thread.processCount },
                  {
                    one: part`${{ count: thread.processCount }} process`,
                    other: part`${{ count: thread.processCount }} processes`,
                  },
                )}`}
              </span>
              {thread.agentCount > 0 ? (
                <span className="inline-flex items-center gap-1">
                  <span className="size-1.5 rounded-full bg-success" aria-hidden />
                  {gt`${plural(
                    { count: thread.agentCount },
                    {
                      one: part`${{ count: thread.agentCount }} agent`,
                      other: part`${{ count: thread.agentCount }} agents`,
                    },
                  )}`}
                </span>
              ) : null}
              {thread.terminalCount > 0 ? (
                <span className="inline-flex items-center gap-1">
                  <TerminalIcon className="size-3 text-info" aria-hidden />
                  {gt`${plural(
                    { count: thread.terminalCount },
                    {
                      one: part`${{ count: thread.terminalCount }} terminal`,
                      other: part`${{ count: thread.terminalCount }} terminals`,
                    },
                  )}`}
                </span>
              ) : null}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-4">
          <div className="flex items-center gap-3 font-mono text-xs tabular-nums">
            <span
              className={cn("min-w-[3.75rem] text-right", cpuToneClass(thread.totalCpuPercent))}
            >
              {formatCpuPercent(thread.totalCpuPercent)}%
            </span>
            <span
              className={cn("min-w-[4.75rem] text-right", memoryToneClass(thread.totalRssBytes))}
            >
              {formatBytes(thread.totalRssBytes)}
            </span>
          </div>

          {forceStop.canForceStop ? (
            <InlineButton
              tone="destructive"
              disabled={forceStop.stoppingThreadId === thread.threadId}
              onClick={() => void forceStop.forceStopThread(thread.threadId)}
            >
              {forceStop.stoppingThreadId === thread.threadId ? (
                <T>Stopping...</T>
              ) : (
                <T>Force stop</T>
              )}
            </InlineButton>
          ) : null}
        </div>
      </div>

      {isExpanded ? (
        <ProcessSubTable
          items={thread.processes}
          canMaintainByEnvironmentId={canMaintainByEnvironmentId}
          signalingKeys={signalingKeys}
          onSignal={onSignal}
        />
      ) : null}
    </div>
  );
}

function ProcessGroupCard({
  section,
  projectSnapshot,
  showEnvironmentLabel,
  collapsed,
  onToggleSection,
  expandedThreadKeys,
  onToggleThread,
  canMaintainByEnvironmentId,
  signalingKeys,
  onSignal,
}: {
  readonly section: ProcessGroupSection;
  readonly projectSnapshot: SidebarProjectSnapshot | undefined;
  readonly showEnvironmentLabel: boolean;
  readonly collapsed: boolean;
  readonly onToggleSection: () => void;
  readonly expandedThreadKeys: ReadonlySet<string>;
  readonly onToggleThread: (threadKey: string) => void;
  readonly canMaintainByEnvironmentId: ReadonlyMap<EnvironmentId, boolean>;
  readonly signalingKeys: ReadonlySet<string>;
  readonly onSignal: (
    environmentId: EnvironmentId,
    process: ResourceTelemetryProcess,
    signal: ServerProcessSignal,
  ) => void;
}) {
  const gt = useGT();
  return (
    <section className="overflow-hidden rounded-xl border border-border/70 bg-card">
      <button
        type="button"
        onClick={onToggleSection}
        aria-expanded={!collapsed}
        className="flex w-full cursor-pointer items-center justify-between gap-3 bg-muted/20 px-4 py-2.5 text-left transition-colors hover:bg-muted/35 sm:px-5"
      >
        <div className="flex min-w-0 items-center gap-2">
          {collapsed ? (
            <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          {section.kind === "pinned" ? (
            <PinIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          ) : projectSnapshot !== undefined ? (
            <ProjectFavicon project={projectSnapshot} className="size-4 shrink-0" />
          ) : (
            <LayersIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          )}
          <span className="truncate text-sm font-medium text-foreground">{section.title}</span>
          <span className="shrink-0 text-2xs text-muted-foreground">
            {gt`${plural(
              { threadCount: section.threadCount },
              {
                one: part`${{ threadCount: section.threadCount }} thread`,
                other: part`${{ threadCount: section.threadCount }} threads`,
              },
            )} · ${plural(
              { processCount: section.processCount },
              {
                one: part`${{ processCount: section.processCount }} process`,
                other: part`${{ processCount: section.processCount }} processes`,
              },
            )}`}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-3 font-mono text-xs tabular-nums">
          <span className={cpuToneClass(section.totalCpuPercent)}>
            {formatCpuPercent(section.totalCpuPercent)}%
          </span>
          <span className={memoryToneClass(section.totalRssBytes)}>
            {formatBytes(section.totalRssBytes)}
          </span>
        </div>
      </button>

      {!collapsed ? (
        <div>
          {section.threads.map((thread) => {
            const key = scopedProcessThreadKey(thread.environmentId, thread.threadId);
            return (
              <ThreadProcessRow
                key={key}
                thread={thread}
                showEnvironmentLabel={showEnvironmentLabel}
                isExpanded={expandedThreadKeys.has(key)}
                onToggleExpand={() => onToggleThread(key)}
                canMaintainByEnvironmentId={canMaintainByEnvironmentId}
                signalingKeys={signalingKeys}
                onSignal={onSignal}
              />
            );
          })}
        </div>
      ) : null}
    </section>
  );
}

export function ProcessesPage() {
  const gt = useGT();
  const messages = useMessages();
  const pageArea = workspaceAreaProps("content", 1, gt`Processes`);
  const boringSidebarEnabled = useClientSettings((settings) => settings.boringSidebarEnabled);
  const sidebarProjectGroups = useSidebarProjectGroups();
  const visibleThreads = useVisibleThreadShells();
  const nowMinute = useNowMinute();
  const nowIso = `${nowMinute}:00Z`;

  const [sortMode, setSortMode] = useState<ProcessSortMode>("sidebar");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedEnvironmentId, setSelectedEnvironmentId] = useState<EnvironmentId | "all">("all");
  const [paused, setPaused] = useState(false);
  const [pausedEntries, setPausedEntries] =
    useState<ReadonlyArray<EnvironmentResourceTelemetryEntry> | null>(null);
  const documentVisible = useSyncExternalStore(
    subscribeDocumentVisibility,
    readDocumentVisible,
    readServerDocumentVisible,
  );
  const liveEntries = useAllEnvironmentsResourceTelemetry(
    !paused && documentVisible,
    selectedEnvironmentId,
  );
  const entries = paused && pausedEntries !== null ? pausedEntries : liveEntries;
  const [collapsedSections, setCollapsedSections] = useState<ReadonlySet<string>>(() => new Set());
  const [threadToggleOverrides, setThreadToggleOverrides] = useState<ReadonlyMap<string, boolean>>(
    () => new Map(),
  );
  const [systemExpanded, setSystemExpanded] = useState(false);
  const [signalingKeys, setSignalingKeys] = useState<ReadonlySet<string>>(() => new Set());

  const signalProcessCommand = useAtomCommand(serverEnvironment.signalProcess, {
    reportFailure: false,
  });

  const handleTogglePause = () => {
    if (paused) {
      setPaused(false);
      setPausedEntries(null);
    } else {
      setPausedEntries(liveEntries);
      setPaused(true);
    }
  };

  const handleSignalProcess = async (
    environmentId: EnvironmentId,
    process: ResourceTelemetryProcess,
    signal: ServerProcessSignal,
  ) => {
    if (!readEnvironmentScope(environmentId, AuthEnvironmentMaintainScope)) return;
    if (signal === "SIGKILL") {
      const confirmed = await ensureLocalApi()
        .dialogs.confirm(
          gt`Send SIGKILL to process ${{ pid: process.identity.pid }}? This cannot be handled by the process.`,
          { variant: "destructive" },
        )
        .catch((error: unknown) => {
          toastManager.add({
            type: "error",
            title: gt`Could not confirm signal`,
            description:
              error instanceof Error
                ? (thrownErrorMessage(error, messages) ?? error.message)
                : gt`Failed to send ${{ signal }}.`,
          });
          return false;
        });
      if (!confirmed) return;
      if (!readEnvironmentScope(environmentId, AuthEnvironmentMaintainScope)) return;
    }
    const key = processRowKey(environmentId, process);
    setSignalingKeys((current) => {
      const next = new Set(current);
      next.add(key);
      return next;
    });
    const result = await signalProcessCommand({
      environmentId,
      input: {
        pid: process.identity.pid,
        startTimeMs: process.identity.startTimeMs,
        signal,
      },
    });
    setSignalingKeys((current) => {
      const next = new Set(current);
      next.delete(key);
      return next;
    });
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      toastManager.add({
        type: "error",
        title: gt`Failed to send ${{ signal }}`,
        description: thrownErrorMessage(squashAtomCommandFailure(result), messages) ?? undefined,
      });
      return;
    }
    if (!result.value.signaled) {
      toastManager.add({
        type: "warning",
        title: gt`Process ${{ pid: process.identity.pid }} was not signaled`,
        description: result.value.message._tag === "Some" ? result.value.message.value : undefined,
      });
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`Sent ${{ signal }} to PID ${{ pid: process.identity.pid }}`,
    });
  };

  const environmentLabelById = new Map(
    entries.map((entry) => [entry.environmentId, entry.label] as const),
  );
  const canMaintainByEnvironmentId = new Map(
    entries.map((entry) => [entry.environmentId, entry.canMaintain] as const),
  );
  const projectSnapshotByKey = new Map(
    sidebarProjectGroups.map((group) => [group.projectKey, group] as const),
  );
  const projectGroupInputs: ReadonlyArray<ProcessProjectGroupInput> = sidebarProjectGroups.map(
    (group) => ({
      projectKey: group.projectKey,
      displayName: group.displayName,
      isScratch: Boolean(group.isScratch),
      memberProjectKeys: new Set(
        group.memberProjectRefs.map((ref) =>
          scopedProcessProjectKey(ref.environmentId, ref.projectId),
        ),
      ),
    }),
  );

  const threadsByKey = new Map<string, ProcessThreadMetadata>();
  visibleThreads.forEach((thread, index) => {
    const key = scopedProcessThreadKey(thread.environmentId, thread.id);
    const settled = thread.settledOverride === "settled";
    const snoozed = effectiveSnoozed(thread, { now: nowIso });
    const working = isThreadWorking(thread);
    threadsByKey.set(key, {
      environmentId: thread.environmentId,
      threadId: thread.id,
      title: thread.title,
      projectId: thread.projectId,
      isPinned: thread.pinnedAt !== null,
      isSettled: settled,
      isSnoozed: snoozed,
      isWorking: working,
      groupId: thread.group?.id ?? null,
      groupName: thread.group?.name ?? null,
      sidebarOrder: index,
    });
  });

  const model = buildProcessesPageModel({
    environments: entries.map((entry) => ({
      environmentId: entry.environmentId,
      environmentLabel: entry.label,
      snapshot: entry.snapshot,
    })),
    threadsByKey,
    projectGroups: projectGroupInputs,
    groupByProjects: boringSidebarEnabled,
    sortMode,
    searchQuery,
    selectedEnvironmentId,
    sectionLabels: {
      pinned: gt`Pinned`,
      active: gt`Active`,
      working: gt`Working`,
      snoozed: gt`Snoozed`,
      settled: gt`Settled`,
      other: gt`Other threads`,
    },
  });

  const defaultThreadsExpanded = model.totals.threadCount <= 8;
  const expandedThreadKeys = new Set<string>();
  for (const section of model.sections) {
    for (const thread of section.threads) {
      const key = scopedProcessThreadKey(thread.environmentId, thread.threadId);
      const override = threadToggleOverrides.get(key);
      if (override ?? defaultThreadsExpanded) {
        expandedThreadKeys.add(key);
      }
    }
  }

  const toggleSection = (key: string) => {
    setCollapsedSections((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleThread = (key: string) => {
    setThreadToggleOverrides((current) => {
      const next = new Map(current);
      const wasExpanded = current.get(key) ?? defaultThreadsExpanded;
      next.set(key, !wasExpanded);
      return next;
    });
  };

  const visibleEntries =
    selectedEnvironmentId === "all"
      ? entries
      : entries.filter((entry) => entry.environmentId === selectedEnvironmentId);
  const statusNotices: Array<{
    readonly key: string;
    readonly tone: "error" | "warning" | "muted";
    readonly text: string;
  }> = [];
  for (const entry of visibleEntries) {
    if (!entry.isConnected) {
      statusNotices.push({
        key: `${entry.environmentId}:offline`,
        tone: "warning",
        text: gt`${{ machine: entry.label }} is offline.`,
      });
      continue;
    }
    if (!entry.canReadDiagnostics && !entry.isPending) {
      statusNotices.push({
        key: `${entry.environmentId}:access`,
        tone: "warning",
        text: gt`Diagnostics access is not enabled for ${{ machine: entry.label }}.`,
      });
      continue;
    }
    if (entry.error !== null) {
      statusNotices.push({
        key: `${entry.environmentId}:error`,
        tone: "error",
        text: gt`${{ machine: entry.label }}: ${{ message: messages(entry.error) }}`,
      });
      continue;
    }
    const nativeHealth = entry.snapshot?.health.native;
    if (nativeHealth && nativeHealth.status !== "healthy") {
      const detail = Option.getOrNull(nativeHealth.lastError);
      statusNotices.push({
        key: `${entry.environmentId}:monitor`,
        tone: nativeHealth.status === "starting" ? "muted" : "warning",
        text:
          nativeHealth.status === "starting"
            ? gt`Process monitor on ${{ machine: entry.label }} is starting.`
            : detail !== null
              ? gt`Process monitor on ${{ machine: entry.label }} is unavailable: ${{ detail }}`
              : gt`Process monitor on ${{ machine: entry.label }} is unavailable.`,
      });
    }
  }

  const hasMultipleEnvironments = entries.length > 1;
  const anyWaiting = visibleEntries.some((entry) => entry.isPending);
  const anySnapshot = visibleEntries.some((entry) => entry.snapshot !== null);
  const allVisibleBlocked =
    visibleEntries.length > 0 && statusNotices.length >= visibleEntries.length;
  const showSystemExpanded =
    systemExpanded ||
    searchQuery.trim().length > 0 ||
    (model.sections.length === 0 && model.sharedAndSystem.length > 0);
  const sharedCpu = model.sharedAndSystem.reduce((sum, item) => sum + item.process.cpuPercent, 0);
  const sharedRss = model.sharedAndSystem.reduce(
    (sum, item) => sum + item.process.residentBytes,
    0,
  );
  const selectedEnvLabel =
    selectedEnvironmentId === "all"
      ? gt`All machines`
      : (environmentLabelById.get(selectedEnvironmentId) ?? selectedEnvironmentId);

  return (
    <SidebarInset {...pageArea} className="flex h-dvh min-h-0 flex-col">
      <WorkspacePageHeader electron={isElectron} className="border-b border-border/60">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <CpuIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <h1 className="truncate text-sm font-semibold text-foreground">
            <T>Processes</T>
          </h1>
          <Badge size="sm" variant={paused ? "warning" : "success"}>
            {paused ? <T>Paused</T> : <T>Live</T>}
          </Badge>
          {anySnapshot ? (
            <span className="hidden truncate font-mono text-2xs tabular-nums text-muted-foreground lg:inline">
              {`${formatCpuPercent(model.totals.totalCpuPercent)}% · ${formatBytes(model.totals.totalRssBytes)}`}
            </span>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-2 [-webkit-app-region:no-drag]">
          <div className="hidden w-56 sm:block">
            <InputGroup>
              <InputGroupAddon align="inline-start">
                <SearchIcon aria-hidden />
              </InputGroupAddon>
              <InputGroupInput
                size="sm"
                type="search"
                value={searchQuery}
                onValueChange={setSearchQuery}
                placeholder={gt`Filter thread, process, PID...`}
                aria-label={gt`Filter processes`}
              />
            </InputGroup>
          </div>

          {hasMultipleEnvironments ? (
            <div className="w-36">
              <Select<string>
                value={selectedEnvironmentId}
                onValueChange={(value) => {
                  if (value) setSelectedEnvironmentId(value as EnvironmentId | "all");
                }}
              >
                <SelectTrigger size="sm" aria-label={gt`Filter by machine`}>
                  <SelectValue>{selectedEnvLabel}</SelectValue>
                </SelectTrigger>
                <SelectPopup align="end">
                  <SelectItem value="all">
                    <T>All machines</T>
                  </SelectItem>
                  {entries.map((entry) => (
                    <SelectItem key={entry.environmentId} value={entry.environmentId}>
                      {entry.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          ) : null}

          <ToggleGroup
            variant="segmented"
            aria-label={gt`Sort processes`}
            value={[sortMode]}
            onValueChange={(next) => {
              const mode = next[0] as ProcessSortMode | undefined;
              if (mode) setSortMode(mode);
            }}
          >
            <Toggle value="sidebar">
              <T>Sidebar</T>
            </Toggle>
            <Toggle value="cpu">
              <T>CPU</T>
            </Toggle>
            <Toggle value="memory">
              <T>RAM</T>
            </Toggle>
          </ToggleGroup>

          <SharedTooltipTrigger
            render={
              <Button
                size="icon-sm"
                variant="ghost"
                onClick={handleTogglePause}
                aria-label={paused ? gt`Resume live updates` : gt`Pause live updates`}
              >
                {paused ? <PlayIcon className="size-3.5" /> : <PauseIcon className="size-3.5" />}
              </Button>
            }
            label={paused ? gt`Resume live updates` : gt`Pause live updates`}
          />

          <SharedTooltipTrigger
            render={
              <Button
                size="icon-sm"
                variant="ghost"
                render={<Link to="/settings/diagnostics" />}
                aria-label={gt`Open Diagnostics settings`}
              >
                <SlidersHorizontalIcon className="size-3.5" />
              </Button>
            }
            label={gt`Diagnostics & history`}
          />
        </div>
      </WorkspacePageHeader>

      <ScrollArea className="min-h-0 flex-1" observeContent>
        <WorkspacePageContainer width="expanded">
          <div className="sm:hidden">
            <InputGroup>
              <InputGroupAddon align="inline-start">
                <SearchIcon aria-hidden />
              </InputGroupAddon>
              <InputGroupInput
                size="sm"
                type="search"
                value={searchQuery}
                onValueChange={setSearchQuery}
                placeholder={gt`Filter thread, process, PID...`}
                aria-label={gt`Filter processes`}
              />
            </InputGroup>
          </div>

          <div className="grid grid-cols-2 divide-y divide-border/60 overflow-hidden rounded-xl border border-border/70 bg-card sm:grid-cols-4 sm:divide-x sm:divide-y-0">
            <SummaryStatCard
              icon={<CpuIcon className="size-3.5" />}
              label={gt`Total CPU`}
              value={`${formatCpuPercent(model.totals.totalCpuPercent)}%`}
              detail={gt`Agents: ${{ percent: formatCpuPercent(model.totals.threadCpuPercent) }}%`}
              valueClassName={cpuToneClass(model.totals.totalCpuPercent)}
            />
            <SummaryStatCard
              icon={<MemoryStickIcon className="size-3.5" />}
              label={gt`Total Memory`}
              value={formatBytes(model.totals.totalRssBytes)}
              detail={gt`Agents: ${{ memory: formatBytes(model.totals.threadRssBytes) }}`}
              valueClassName={memoryToneClass(model.totals.totalRssBytes)}
            />
            <SummaryStatCard
              icon={<ActivityIcon className="size-3.5" />}
              label={gt`Active Threads`}
              value={String(model.totals.threadCount)}
              detail={gt`${plural(
                { count: model.totals.threadProcessCount },
                {
                  one: part`${{ count: model.totals.threadProcessCount }} thread process`,
                  other: part`${{ count: model.totals.threadProcessCount }} thread processes`,
                },
              )}`}
            />
            <SummaryStatCard
              icon={<ServerIcon className="size-3.5" />}
              label={gt`All Processes`}
              value={String(model.totals.totalProcessCount)}
              detail={gt`${plural(
                { count: model.totals.sharedAndSystemCount },
                {
                  one: part`${{ count: model.totals.sharedAndSystemCount }} shared or system`,
                  other: part`${{ count: model.totals.sharedAndSystemCount }} shared or system`,
                },
              )}`}
            />
          </div>

          {statusNotices.length > 0 ? (
            <div className="flex flex-col gap-2">
              {statusNotices.map((notice) => (
                <div
                  key={notice.key}
                  className={cn(
                    "flex items-start gap-2 rounded-lg border px-3.5 py-2.5 text-xs",
                    notice.tone === "error"
                      ? "border-destructive/30 bg-destructive/5 text-destructive"
                      : notice.tone === "warning"
                        ? "border-warning/30 bg-warning/5 text-warning-foreground"
                        : "border-border/60 bg-muted/20 text-muted-foreground",
                  )}
                >
                  <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                  <span>{notice.text}</span>
                </div>
              ))}
            </div>
          ) : null}

          {!anySnapshot && anyWaiting ? (
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <CpuIcon />
                </EmptyMedia>
                <EmptyTitle>
                  <T>Connecting to process monitor</T>
                </EmptyTitle>
                <EmptyDescription>
                  <T>Sampling live CPU, memory, and process trees from connected environments.</T>
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : model.sections.length === 0 && model.sharedAndSystem.length === 0 ? (
            allVisibleBlocked ? null : (
              <Empty>
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <CpuIcon />
                  </EmptyMedia>
                  <EmptyTitle>
                    {searchQuery.trim() ? (
                      <T>No matching processes</T>
                    ) : (
                      <T>No running processes detected</T>
                    )}
                  </EmptyTitle>
                  <EmptyDescription>
                    {searchQuery.trim() ? (
                      <T>Try clearing your filter to see all active threads and processes.</T>
                    ) : (
                      <T>
                        Processes spawned by active agent threads and terminals will appear here
                        live.
                      </T>
                    )}
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            )
          ) : (
            <div className="flex flex-col gap-4">
              {model.sections.map((section) => (
                <ProcessGroupCard
                  key={section.key}
                  section={section}
                  projectSnapshot={
                    section.projectKey ? projectSnapshotByKey.get(section.projectKey) : undefined
                  }
                  showEnvironmentLabel={hasMultipleEnvironments && selectedEnvironmentId === "all"}
                  collapsed={collapsedSections.has(section.key)}
                  onToggleSection={() => toggleSection(section.key)}
                  expandedThreadKeys={expandedThreadKeys}
                  onToggleThread={toggleThread}
                  canMaintainByEnvironmentId={canMaintainByEnvironmentId}
                  signalingKeys={signalingKeys}
                  onSignal={(envId, proc, sig) => void handleSignalProcess(envId, proc, sig)}
                />
              ))}

              {model.sharedAndSystem.length > 0 ? (
                <section className="overflow-hidden rounded-xl border border-border/70 bg-card">
                  <button
                    type="button"
                    onClick={() => setSystemExpanded((current) => !current)}
                    aria-expanded={showSystemExpanded}
                    className="flex w-full cursor-pointer items-center justify-between gap-3 bg-muted/20 px-4 py-2.5 text-left transition-colors hover:bg-muted/35 sm:px-5"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      {showSystemExpanded ? (
                        <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
                      ) : (
                        <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
                      )}
                      <ServerIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                      <span className="truncate text-sm font-medium text-foreground">
                        <T>Shared providers &amp; T3 system</T>
                      </span>
                      <span className="shrink-0 text-2xs text-muted-foreground">
                        {gt`${plural(
                          { count: model.sharedAndSystem.length },
                          {
                            one: part`${{ count: model.sharedAndSystem.length }} process`,
                            other: part`${{ count: model.sharedAndSystem.length }} processes`,
                          },
                        )}`}
                      </span>
                    </div>

                    <div className="flex shrink-0 items-center gap-3 font-mono text-xs tabular-nums">
                      <span className={cpuToneClass(sharedCpu)}>
                        {formatCpuPercent(sharedCpu)}%
                      </span>
                      <span className={memoryToneClass(sharedRss)}>{formatBytes(sharedRss)}</span>
                    </div>
                  </button>

                  {showSystemExpanded ? (
                    <ProcessSubTable
                      items={model.sharedAndSystem}
                      showEnvironmentColumn={
                        hasMultipleEnvironments && selectedEnvironmentId === "all"
                      }
                      environmentLabelById={environmentLabelById}
                      canMaintainByEnvironmentId={canMaintainByEnvironmentId}
                      signalingKeys={signalingKeys}
                      onSignal={(envId, proc, sig) => void handleSignalProcess(envId, proc, sig)}
                    />
                  ) : null}
                </section>
              ) : null}
            </div>
          )}
        </WorkspacePageContainer>
      </ScrollArea>
    </SidebarInset>
  );
}
