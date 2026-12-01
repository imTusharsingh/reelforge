"use client";
import type { JSX } from "react";
import { StaticEntityRoute } from "../../../components/static-entity-route";
import { RunScreen } from "../../../features/timeline/run-screen";

export default function Page(): JSX.Element {
  return (
    <StaticEntityRoute list="/approvals" param="runId">
      {(id) => <RunScreen key={id} id={id} review />}
    </StaticEntityRoute>
  );
}
