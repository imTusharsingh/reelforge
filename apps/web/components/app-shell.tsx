"use client";

import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type JSX,
  type ReactNode,
  type RefObject,
} from "react";
import { usePathname } from "next/navigation";
import { StudioLink } from "./studio-link";
import { StudioTourTrigger } from "./studio-tour";
import { BrandLogo } from "./brand-logo";
import { Button } from "./ui/primitives";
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

const mobileSidebar = "(max-width: 820px)";

function readMobileSidebar(): boolean {
  return window.matchMedia?.(mobileSidebar).matches ?? false;
}

function subscribeMobileSidebar(notify: () => void): () => void {
  const media = window.matchMedia?.(mobileSidebar);
  media?.addEventListener("change", notify);
  return () => media?.removeEventListener("change", notify);
}

const desktopSnapshot = (): boolean => false;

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
  button,
}: {
  collapsed: boolean;
  toggle: () => void;
  sidebarId: string;
  button: RefObject<HTMLButtonElement | null>;
}): JSX.Element {
  const label = collapsed ? "Expand sidebar" : "Collapse sidebar";
  return (
    <Button
      ref={button}
      className="rf-sidebar-toggle"
      tone="ghost"
      aria-label={label}
      aria-controls={sidebarId}
      aria-expanded={!collapsed}
      title={label}
      onClick={toggle}
    >
      <Icon name={collapsed ? "sidebar-expand" : "sidebar-collapse"} />
      <span className="rf-sidebar-toggle-label" aria-hidden="true">
        {label}
      </span>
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
  const sidebarId = useId();
  const sidebar = useRef<HTMLElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const [desktopCollapsed, toggleDesktop] = useSidebarPreference();
  const [mobileExpanded, setMobileExpanded] = useState(false);
  const mobile = useSyncExternalStore(subscribeMobileSidebar, readMobileSidebar, desktopSnapshot);
  useEffect(() => {
    if (!mobile || !mobileExpanded) return;
    const closeOutside = (event: PointerEvent): void => {
      if (event.target instanceof Node && !sidebar.current?.contains(event.target))
        setMobileExpanded(false);
    };
    document.addEventListener("pointerdown", closeOutside);
    return (): void => document.removeEventListener("pointerdown", closeOutside);
  }, [mobile, mobileExpanded]);
  return (
    <div
      className="rf-shell"
      data-sidebar={desktopCollapsed ? "collapsed" : "expanded"}
      data-mobile-sidebar={mobileExpanded ? "expanded" : "collapsed"}
    >
      <a className="rf-skip-link" href="#main-content">
        Skip to content
      </a>
      <aside
        ref={sidebar}
        className="rf-sidebar"
        id={sidebarId}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || !mobile || !mobileExpanded) return;
          setMobileExpanded(false);
          toggle.current?.focus();
        }}
      >
        <BrandLogo />
        <Navigation onNavigate={() => setMobileExpanded(false)} />
        <div className="rf-sidebar-footer">
          <Button
            tone="ghost"
            className="rf-mobile-signout"
            onClick={() => {
              if (onSignOut()) setMobileExpanded(false);
            }}
          >
            Sign out
          </Button>
          <SidebarToggle
            collapsed={mobile ? !mobileExpanded : desktopCollapsed}
            toggle={mobile ? (): void => setMobileExpanded((expanded) => !expanded) : toggleDesktop}
            sidebarId={sidebarId}
            button={toggle}
          />
        </div>
      </aside>
      <div>
        <header className="rf-shell-header">
          <div className="rf-shell-leading">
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
    </div>
  );
}
