"use client";

import { useId, useLayoutEffect, useRef, useState, type JSX, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import { StudioLink } from "./studio-link";
import { StudioTourTrigger } from "./studio-tour";
import { BrandLogo } from "./brand-logo";
import { Button } from "./ui/primitives";
import { Modal } from "./ui/studio";
import { Icon } from "./ui/icon";
import { studioDestinations, studioNavigationState } from "./pipeline-navigation";

function Navigation({ onNavigate }: { onNavigate?: () => void }): JSX.Element {
  const active = studioNavigationState(usePathname() ?? "/");
  return (
    <nav aria-label="Studio navigation">
      <ul className="rf-nav-list">
        {studioDestinations().map(({ name, href, icon }) => (
          <li key={href}>
            <StudioLink
              className="rf-nav-item"
              href={href}
              data-tour-anchor={href === "/settings" ? "settings-nav" : undefined}
              aria-label={name}
              aria-current={active.section === href ? active.current : undefined}
              onNavigate={() => onNavigate?.()}
            >
              <span className="rf-nav-icon" aria-hidden="true">
                <Icon name={icon} />
              </span>
              <span className="rf-nav-label" aria-hidden="true">
                {name}
              </span>
            </StudioLink>
          </li>
        ))}
      </ul>
    </nav>
  );
}

function WorkspaceSwitch({ name, onSwitch }: { name: string; onSwitch: () => void }): JSX.Element {
  return (
    <Button
      className="rf-workspace-switch"
      data-tour-anchor="workspace"
      tone="ghost"
      aria-label={`Switch workspace: ${name}`}
      title={`Switch workspace: ${name}`}
      onClick={onSwitch}
    >
      <span className="rf-workspace-avatar" aria-hidden="true">
        <Icon name="workspace" />
      </span>
      <span className="rf-workspace-name">{name}</span>
      <Icon name="chevron-down" />
    </Button>
  );
}

const sidebarPreference = "reelforge:sidebar-collapsed";

function useSidebarPreference(): [boolean, () => void] {
  const [collapsed, setCollapsed] = useState(false);
  useLayoutEffect(() => {
    try {
      setCollapsed(localStorage.getItem(sidebarPreference) === "true");
    } catch {
      // The sidebar still works when local persistence is unavailable.
    }
  }, []);
  return [
    collapsed,
    (): void => {
      const next = !collapsed;
      setCollapsed(next);
      try {
        localStorage.setItem(sidebarPreference, String(next));
      } catch {
        // Keep the current session's preference.
      }
    },
  ];
}

function SidebarToggle({
  collapsed,
  toggle,
  sidebarId,
}: {
  collapsed: boolean;
  toggle: () => void;
  sidebarId: string;
}): JSX.Element {
  const label = collapsed ? "Expand sidebar" : "Collapse sidebar";
  return (
    <Button
      className="rf-sidebar-toggle"
      tone="ghost"
      aria-label={label}
      aria-controls={sidebarId}
      aria-expanded={!collapsed}
      title={label}
      onClick={toggle}
    >
      <Icon name={collapsed ? "sidebar-expand" : "sidebar-collapse"} />
    </Button>
  );
}

export function AppShell({
  children,
  workspaceName,
  onWorkspaceSwitch,
  onSignOut,
}: {
  children: ReactNode;
  workspaceName: string;
  onWorkspaceSwitch: () => void;
  onSignOut: () => boolean;
}): JSX.Element {
  const menu = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const sidebarId = useId();
  const [collapsed, toggleSidebar] = useSidebarPreference();
  return (
    <div className="rf-shell" data-sidebar={collapsed ? "collapsed" : "expanded"}>
      <a className="rf-skip-link" href="#main-content">
        Skip to content
      </a>
      <aside className="rf-sidebar" id={sidebarId}>
        <BrandLogo />
        <Navigation />
        <div className="rf-sidebar-footer">
          <div className="rf-sidebar-note" aria-hidden="true">
            <Icon name="film" /> Short-form production
          </div>
          <SidebarToggle collapsed={collapsed} toggle={toggleSidebar} sidebarId={sidebarId} />
        </div>
      </aside>
      <div>
        <header className="rf-shell-header">
          <div className="rf-shell-leading">
            <Button
              ref={trigger}
              className="rf-menu-toggle"
              data-tour-anchor="studio-menu"
              tone="ghost"
              aria-label="Menu"
              aria-haspopup="dialog"
              aria-controls={menuId}
              onClick={() => menu.current?.showModal()}
            >
              <Icon name="menu" />
            </Button>
            <WorkspaceSwitch name={workspaceName} onSwitch={onWorkspaceSwitch} />
          </div>
          <div className="rf-shell-tools">
            <StudioTourTrigger />
            <Button tone="ghost" className="rf-desktop-signout" onClick={onSignOut}>
              Sign out
            </Button>
          </div>
        </header>
        <main id="main-content" className="rf-workspace-main" tabIndex={-1}>
          {children}
        </main>
      </div>
      <Modal
        id={menuId}
        dialog={menu}
        title="Studio navigation"
        onClose={() => trigger.current?.focus()}
      >
        <Navigation onNavigate={() => menu.current?.close()} />
        <div className="rf-nav-footer">
          <Button
            tone="ghost"
            onClick={() => {
              if (onSignOut()) menu.current?.close();
            }}
          >
            Sign out
          </Button>
        </div>
      </Modal>
    </div>
  );
}
