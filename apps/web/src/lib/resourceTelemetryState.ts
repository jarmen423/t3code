import { useAtomValue } from "@effect/atom-react";
import { resolveUsageAccess } from "@t3tools/client-runtime/state/usage-access";
import { AuthDiagnosticsReadScope, AuthEnvironmentMaintainScope } from "@t3tools/contracts";
import type {
  EnvironmentId,
  ResourceTelemetryHistoryInput,
  ResourceTelemetrySnapshot,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { mSource, msg, useMessages } from "gt-react";

import { usePrimaryEnvironment } from "../state/environments";
import { environmentPresentations } from "../state/presentation";
import { useEnvironmentQuery } from "../state/query";
import { serverEnvironment } from "../state/server";
import {
  environmentSession,
  readEnvironmentScope,
  sessionHasScope,
  useEnvironmentScope,
} from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";

export interface ResourceTelemetryState {
  readonly data: ResourceTelemetrySnapshot | null;
  readonly error: string | null;
  readonly isPending: boolean;
  readonly refresh: () => void;
  readonly retry: () => Promise<ResourceTelemetrySnapshot>;
}

export interface EnvironmentResourceTelemetryEntry {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly isConnected: boolean;
  readonly canReadDiagnostics: boolean;
  readonly canMaintain: boolean;
  readonly isPending: boolean;
  readonly error: string | null;
  readonly snapshot: ResourceTelemetrySnapshot | null;
}

const IDLE_ALL_ENVIRONMENTS_TELEMETRY_ATOM = Atom.make<
  ReadonlyArray<EnvironmentResourceTelemetryEntry>
>([]).pipe(Atom.withLabel("resource-telemetry:all:idle"));

const environmentsResourceTelemetryAtom = Atom.family((selected: EnvironmentId | "all") =>
  Atom.make((get): ReadonlyArray<EnvironmentResourceTelemetryEntry> => {
    const presentations = get(environmentPresentations.presentationsAtom);
    const entries: Array<EnvironmentResourceTelemetryEntry> = [];
    for (const [environmentId, presentation] of presentations) {
      const isConnected = presentation.connection.phase === "connected";
      const sessionResult = get(environmentSession.sessionStateAtom(environmentId));
      const canMaintain = sessionHasScope(sessionResult, AuthEnvironmentMaintainScope);
      const access = resolveUsageAccess(
        {
          connectionPhase: presentation.connection.phase,
          session: AsyncResult.getOrElse(sessionResult, () => null),
          hasSessionError: sessionResult._tag === "Failure",
        },
        mSource,
      );
      const shouldSubscribe = selected === "all" || selected === environmentId;
      if (!shouldSubscribe) {
        entries.push({
          environmentId,
          label: presentation.entry.target.label,
          isConnected,
          canReadDiagnostics: access.canReadDiagnostics,
          canMaintain,
          isPending: false,
          error: null,
          snapshot: null,
        });
        continue;
      }
      if (!isConnected || !access.canReadDiagnostics) {
        entries.push({
          environmentId,
          label: presentation.entry.target.label,
          isConnected,
          canReadDiagnostics: access.canReadDiagnostics,
          canMaintain,
          isPending: access.isPending,
          error: access.error,
          snapshot: null,
        });
        continue;
      }
      const result = get(serverEnvironment.resourceTelemetry({ environmentId, input: {} }));
      const snapshot = AsyncResult.getOrElse(result, () => null);
      entries.push({
        environmentId,
        label: presentation.entry.target.label,
        isConnected: true,
        canReadDiagnostics: true,
        canMaintain,
        isPending: result.waiting && snapshot === null && result._tag !== "Failure",
        error:
          result._tag === "Failure"
            ? msg("This environment could not report process telemetry.")
            : null,
        snapshot,
      });
    }
    return entries;
  }).pipe(Atom.withLabel(`resource-telemetry:all:${selected}`)),
);

const anyEnvironmentDiagnosticsReadAtom = Atom.make((get): boolean => {
  const presentations = get(environmentPresentations.presentationsAtom);
  for (const [environmentId] of presentations) {
    const sessionResult = get(environmentSession.sessionStateAtom(environmentId));
    if (sessionHasScope(sessionResult, AuthDiagnosticsReadScope)) {
      return true;
    }
  }
  return false;
}).pipe(Atom.withLabel("resource-telemetry:any-diagnostics-read"));

export function useAnyEnvironmentDiagnosticsRead(): boolean {
  return useAtomValue(anyEnvironmentDiagnosticsReadAtom);
}

export function useAllEnvironmentsResourceTelemetry(
  enabled = true,
  selectedEnvironmentId: EnvironmentId | "all" = "all",
): ReadonlyArray<EnvironmentResourceTelemetryEntry> {
  return useAtomValue(
    enabled
      ? environmentsResourceTelemetryAtom(selectedEnvironmentId)
      : IDLE_ALL_ENVIRONMENTS_TELEMETRY_ATOM,
  );
}

export function useResourceTelemetry(
  targetEnvironmentId?: EnvironmentId | null,
  options?: { readonly enabled?: boolean },
): ResourceTelemetryState {
  const primaryEnvironment = usePrimaryEnvironment();
  const environmentId =
    targetEnvironmentId === undefined
      ? (primaryEnvironment?.environmentId ?? null)
      : targetEnvironmentId;
  const enabled = options?.enabled !== false;
  const canReadDiagnostics = useEnvironmentScope(
    enabled ? environmentId : null,
    AuthDiagnosticsReadScope,
  );
  const resolve = useMessages();
  const query = useEnvironmentQuery(
    !enabled || environmentId === null || !canReadDiagnostics
      ? null
      : serverEnvironment.resourceTelemetry({ environmentId, input: {} }),
    resolve,
  );
  const retryCommand = useAtomCommand(serverEnvironment.retryResourceTelemetry, {
    reportFailure: false,
  });
  const retry = async () => {
    if (environmentId === null) {
      throw new Error(resolve(msg("No environment is selected.")));
    }
    if (
      !readEnvironmentScope(environmentId, AuthEnvironmentMaintainScope) ||
      !readEnvironmentScope(environmentId, AuthDiagnosticsReadScope)
    ) {
      throw new Error(resolve(msg("This connection cannot restart the resource monitor.")));
    }
    const result = await retryCommand({ environmentId, input: {} });
    if (result._tag === "Failure") {
      throw Cause.squash(result.cause);
    }
    query.refresh();
    return result.value.snapshot;
  };

  // The live subscription keeps waiting for updates after its first snapshot.
  const isPending = query.isPending && query.data === null && query.error === null;
  return { ...query, isPending, retry };
}

export function useResourceTelemetryHistory(
  input: ResourceTelemetryHistoryInput,
  targetEnvironmentId?: EnvironmentId | null,
) {
  const primaryEnvironment = usePrimaryEnvironment();
  const environmentId =
    targetEnvironmentId === undefined
      ? (primaryEnvironment?.environmentId ?? null)
      : targetEnvironmentId;
  const canReadDiagnostics = useEnvironmentScope(environmentId, AuthDiagnosticsReadScope);
  const resolve = useMessages();
  return useEnvironmentQuery(
    environmentId === null || !canReadDiagnostics
      ? null
      : serverEnvironment.resourceTelemetryHistory({ environmentId, input }),
    resolve,
  );
}
