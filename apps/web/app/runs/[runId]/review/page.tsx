"use client";
import type { JSX } from "react";
import { useParams } from "next/navigation";
import { RunScreen } from "../../../../features/timeline/run-screen";
export default function Page(): JSX.Element {
  const { runId } = useParams<{ runId: string }>();
  return <RunScreen key={runId} id={runId} review />;
}
