"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type JSX,
  type ReactNode,
} from "react";
import { BriefClient, type KeyStatus } from "../features/brief/client";
import { api } from "../lib/api";
import { useResource } from "./ui/use-resource";

function useLazyResource<T>(load: () => Promise<T>): ReturnType<typeof useResource<T>> & {
  start: () => void;
} {
  const [enabled, setEnabled] = useState(false);
  const [revision, setRevision] = useState(0);
  const request = useCallback((): Promise<T> => {
    void revision;
    return load();
  }, [load, revision]);
  const resource = useResource(request, undefined, enabled);
  const start = useCallback(() => setEnabled(true), []);
  const retry = useCallback(() => setRevision((value) => value + 1), []);
  return { ...resource, start, retry };
}

type LazyKeys = ReturnType<typeof useLazyResource<KeyStatus>>;
type LazyAccount = ReturnType<typeof useLazyResource<Awaited<ReturnType<typeof api.me>>>>;
const StudioResourceContext = createContext<{
  workspaceId: string;
  keys: LazyKeys;
  account: LazyAccount;
} | null>(null);

export function StudioResources({
  workspaceId,
  children,
}: {
  workspaceId: string;
  children: ReactNode;
}): JSX.Element {
  const load = useCallback(() => new BriefClient(workspaceId).keys(), [workspaceId]);
  const keys = useLazyResource(load);
  const account = useLazyResource(api.me);
  return (
    <StudioResourceContext.Provider value={{ workspaceId, keys, account }}>
      {children}
    </StudioResourceContext.Provider>
  );
}

export function useGenerationKeys(
  workspaceId?: string,
  refresh = 0,
): ReturnType<typeof useResource<KeyStatus>> & { ready: boolean } {
  const scope = useContext(StudioResourceContext);
  const shared = scope?.workspaceId === workspaceId ? scope?.keys : undefined;
  const start = shared?.start;
  const retry = shared?.retry;
  useEffect(() => start?.(), [start]);
  useEffect(() => {
    if (refresh > 1) retry?.();
  }, [refresh, retry]);
  const load = useCallback(async (): Promise<KeyStatus> => {
    void refresh;
    return workspaceId ? new BriefClient(workspaceId).keys() : { gemini: false, xai: false };
  }, [workspaceId, refresh]);
  const local = useResource(load, undefined, !shared);
  const state = shared ?? local;
  return { ...state, ready: !state.loading && !state.error && !!state.data?.gemini };
}

export function useStudioAccount(): ReturnType<
  typeof useResource<Awaited<ReturnType<typeof api.me>>>
> {
  const shared = useContext(StudioResourceContext)?.account;
  const start = shared?.start;
  useEffect(() => start?.(), [start]);
  const local = useResource(api.me, undefined, !shared);
  return shared ?? local;
}
