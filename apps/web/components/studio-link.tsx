"use client";
import Link from "next/link";
import { useEffect, type ComponentProps, type JSX } from "react";
import { staticStudioHref } from "../lib/static-studio-routes";
import { usePathname } from "next/navigation";
import {
  installNavigationGuard,
  navigationCompleted,
  requestNavigationIntent,
} from "./studio-navigation";
export function StudioLink(props: ComponentProps<typeof Link>): JSX.Element {
  const href =
    typeof props.href === "string" && process.env.NEXT_PUBLIC_REELFURNACE_STATIC_WEB === "1"
      ? staticStudioHref(props.href)
      : props.href;
  return (
    <Link
      {...props}
      href={href}
      onClick={(event) => {
        props.onClick?.(event);
        if (
          !event.defaultPrevented &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.shiftKey &&
          !requestNavigationIntent(
            "route",
            typeof href === "string" ? href : String(href.pathname ?? "/"),
          )
        )
          event.preventDefault();
      }}
    />
  );
}
export function StudioNavigationGuard(): null {
  const pathname = usePathname();
  useEffect(() => installNavigationGuard(window), []);
  useEffect(() => {
    navigationCompleted();
  }, [pathname]);
  return null;
}
