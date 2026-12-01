"use client";

import { createContext, useContext, type JSX, type ReactNode } from "react";
import type { Workspace } from "../lib/api";
import { StudioResources } from "./studio-resources";

const WorkspaceContext = createContext<Workspace | null>(null);

export function WorkspaceProvider({
  workspace,
  children,
}: {
  workspace: Workspace;
  children: ReactNode;
}): JSX.Element {
  return (
    <WorkspaceContext.Provider value={workspace}>
      <StudioResources key={`${workspace.id}:${workspace.role}`} workspaceId={workspace.id}>
        {children}
      </StudioResources>
    </WorkspaceContext.Provider>
  );
}

export function useActiveWorkspace(): Workspace {
  const workspace = useContext(WorkspaceContext);
  if (!workspace) throw new Error("useActiveWorkspace must be used inside WorkspaceProvider");
  return workspace;
}
