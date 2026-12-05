"use client";
import { Suspense, useEffect, type JSX } from "react";
import { useSearchParams } from "next/navigation";
import { studioEntityId } from "../lib/static-studio-routes";
import { navigationCompleted } from "./studio-navigation";
import { StudioLink } from "./studio-link";

type Props = {
  param: string;
  list: string;
  children: (id: string) => JSX.Element;
};

export function StaticEntityRoute(props: Props): JSX.Element {
  return (
    <Suspense fallback={<p role="status">Loading…</p>}>
      <EntityContents {...props} />
    </Suspense>
  );
}

function EntityContents({ param, list, children }: Props): JSX.Element {
  const ids = useSearchParams().getAll(param);
  const id = ids.length === 1 && ids[0];
  useEffect(() => navigationCompleted(), [id]);
  if (!id || !studioEntityId.test(id))
    return (
      <section>
        <p>A valid item link is required.</p>
        <StudioLink href={list}>Back to list</StudioLink>
      </section>
    );
  return children(id);
}
