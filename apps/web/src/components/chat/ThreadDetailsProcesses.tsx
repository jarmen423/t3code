import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import {
  AuthDiagnosticsReadScope,
  AuthEnvironmentMaintainScope,
  type EnvironmentId,
  type ResourceTelemetryProcess,
  type ServerProcessSignal,
  type ThreadId,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon, CpuIcon } from "lucide-react";
import { use, useState, useSyncExternalStore } from "react";

import { formatBytes } from "../../lib/formatBytes";
import { useResourceTelemetry } from "../../lib/resourceTelemetryState";
import { cn } from "../../lib/utils";
import { ensureLocalApi } from "../../localApi";
import { useQuietThreadShellSelector } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  canSignalTelemetryProcess,
  extractThreadProcesses,
  HIGH_CPU_DANGER,
  HIGH_CPU_WARNING,
  HIGH_MEM_DANGER,
  HIGH_MEM_WARNING,
  processDisplayName,
  processRowKey,
} from "../processes/processesPage.logic";
import { ProcessSignalActions } from "../settings/ProcessSignalActions";
import { formatCpuPercent } from "../settings/ResourceTelemetryDiagnostics.logic";
import { InlineButton } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { HiddenThreadContext } from "./backgroundThread";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "./threadDetailsPanelStyles";
import { useForceStopThread } from "./useForceStopThread";

function subscribeDocumentVisibility(onStoreChange: () => void): () => void {
  if (typeof document === "undefined") return () => {};
  document.addEventListener("visibilitychange", onStoreChange);
  return () => document.removeEventListener("visibilitychange", onStoreChange);
}

function readDocumentVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

const readServerDocumentVisible = () => true;

function summaryToneClass(cpuPercent: number, rssBytes: number): string {
  if (cpuPercent >= HIGH_CPU_DANGER || rssBytes >= HIGH_MEM_DANGER) {
    return "text-destructive font-medium";
  }
  if (cpuPercent >= HIGH_CPU_WARNING || rssBytes >= HIGH_MEM_WARNING) {
    return "text-warning-foreground font-medium";
  }
  return "text-muted-foreground";
}

/** Live processes owned by this thread, shown as a compact expandable row in Thread Details. */
export function ThreadDetailsProcesses({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const messages = useMessages();
  const hiddenThread = use(HiddenThreadContext);
  const documentVisible = useSyncExternalStore(
    subscribeDocumentVisibility,
    readDocumentVisible,
    readServerDocumentVisible,
  );
  const canReadDiagnostics = useEnvironmentScope(environmentId, AuthDiagnosticsReadScope);
  const canMaintain = useEnvironmentScope(environmentId, AuthEnvironmentMaintainScope);
  const isWorking = useQuietThreadShellSelector(
    scopeThreadRef(environmentId, threadId),
    (shell) => shell !== null && isThreadWorking(shell),
  );
  const [expanded, setExpanded] = useState(false);
  // Subscribe only while expanded so collapsed thread cards never wake 1 Hz host/desktop sampling.
  const pollingActive = !hiddenThread && documentVisible && canReadDiagnostics && expanded;
  const telemetry = useResourceTelemetry(environmentId, { enabled: pollingActive });
  const [signalingKeys, setSignalingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const signalProcessCommand = useAtomCommand(serverEnvironment.signalProcess, {
    reportFailure: false,
  });
  const { canForceStop, stoppingThreadId, forceStopThread } = useForceStopThread(environmentId);

  if (!canReadDiagnostics) return null;

  const summary = extractThreadProcesses(environmentId, telemetry.data, threadId);
  const hasProcesses = summary !== null && summary.processCount > 0;
  const isForceStopping = stoppingThreadId === threadId;

  const handleSignal = async (process: ResourceTelemetryProcess, signal: ServerProcessSignal) => {
    if (!readEnvironmentScope(environmentId, AuthEnvironmentMaintainScope)) return;
    if (signal === "SIGKILL") {
      const confirmed = await ensureLocalApi()
        .dialogs.confirm(
          gt`Send SIGKILL to process ${{ pid: process.identity.pid }}? This cannot be handled by the process.`,
          { variant: "destructive" },
        )
        .catch((error: unknown) => {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt`Could not confirm signal`,
              description:
                error instanceof Error
                  ? (thrownErrorMessage(error, messages) ?? error.message)
                  : gt`Failed to send ${{ signal }}.`,
            }),
          );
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
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Failed to send ${{ signal }}`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), messages) ?? undefined,
        }),
      );
      return;
    }
    if (!result.value.signaled) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: gt`Process ${{ pid: process.identity.pid }} was not signaled`,
          description:
            result.value.message._tag === "Some" ? result.value.message.value : undefined,
        }),
      );
      return;
    }
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: gt`Sent ${{ signal }} to PID ${{ pid: process.identity.pid }}`,
      }),
    );
  };

  const ChevronIcon = expanded ? ChevronUpIcon : ChevronDownIcon;

  return (
    <div className="flex flex-col">
      <ThreadDetailsControl
        size="xs"
        variant="ghost"
        part="row"
        panel
        aria-expanded={expanded}
        onClick={() => setExpanded((current) => !current)}
      >
        <CpuIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
        <span className={cn("truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
          <T>Processes</T>
        </span>
        {hasProcesses ? (
          <span
            className={cn(
              "ms-auto shrink-0 font-mono text-2xs tabular-nums",
              summaryToneClass(summary.totalCpuPercent, summary.totalRssBytes),
            )}
          >
            {`${summary.processCount} · ${formatCpuPercent(summary.totalCpuPercent)}% · ${formatBytes(summary.totalRssBytes)}`}
          </span>
        ) : pollingActive && telemetry.isPending ? (
          <span className="ms-auto shrink-0 font-mono text-2xs text-muted-foreground/60">…</span>
        ) : pollingActive ? (
          <span className="ms-auto shrink-0 text-2xs text-muted-foreground/70">
            <T>Idle</T>
          </span>
        ) : isWorking ? (
          <span className="ms-auto flex shrink-0 items-center gap-1.5 text-2xs text-muted-foreground">
            <span className="size-1.5 rounded-full bg-success" aria-hidden />
            <T>Active</T>
          </span>
        ) : (
          <span className="ms-auto" />
        )}
        <ChevronIcon className={THREAD_DETAILS_PANEL_CHEVRON_CLASS} aria-hidden />
      </ThreadDetailsControl>

      {expanded ? (
        <div
          data-thread-details-process-overflow
          className="mx-1.5 mt-1 mb-1 rounded-lg border border-border/60 bg-muted/20 p-2"
        >
          {hasProcesses ? (
            <div className="flex max-h-48 flex-col gap-1.5 overflow-y-auto">
              {summary.processes.map((item) => {
                const { process } = item;
                const rowKey = processRowKey(environmentId, process);
                const name = processDisplayName(process);
                const signalable = canSignalTelemetryProcess(process);
                const dotClass =
                  process.ownerKind === "terminal" || process.category === "terminal-root"
                    ? "bg-info"
                    : "bg-success";
                return (
                  <div
                    key={rowKey}
                    className="flex flex-col gap-0.5 rounded-md px-1 py-0.5 hover:bg-muted/40"
                    style={{ paddingLeft: `${Math.min(item.relativeDepth, 4) * 8 + 4}px` }}
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className={cn("size-1.5 shrink-0 rounded-full", dotClass)} />
                      <SharedTooltipTrigger
                        render={
                          <span className="min-w-0 truncate text-xs font-medium text-foreground">
                            {name}
                          </span>
                        }
                        label={process.command || process.name}
                        variant="code"
                      />
                      <span className="ms-auto shrink-0 font-mono text-3xs tabular-nums text-muted-foreground">
                        {`${formatCpuPercent(process.cpuPercent)}% · ${formatBytes(process.residentBytes)}`}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 ps-3">
                      <span className="font-mono text-3xs tabular-nums text-muted-foreground/75">
                        {gt`PID ${{ pid: process.identity.pid }}`}
                      </span>
                      {signalable ? (
                        <ProcessSignalActions
                          disabled={!canMaintain || signalingKeys.has(rowKey)}
                          onSignal={(signal) => void handleSignal(process, signal)}
                        />
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="px-1 py-1 text-2xs text-muted-foreground">
              <T>No active processes for this thread.</T>
            </div>
          )}

          <div className="mt-1.5 flex items-center justify-between gap-2 border-t border-border/50 pt-1.5">
            {hasProcesses && canForceStop ? (
              <InlineButton
                tone="destructive"
                disabled={isForceStopping}
                onClick={() => void forceStopThread(threadId)}
              >
                <T>Force stop</T>
              </InlineButton>
            ) : null}
            <Link
              to="/processes"
              className="ms-auto text-2xs font-medium text-muted-foreground transition-colors hover:text-foreground"
            >
              <T>View all</T>
            </Link>
          </div>
        </div>
      ) : null}
    </div>
  );
}
