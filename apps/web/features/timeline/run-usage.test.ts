// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import UsagePage from "../../app/runs/usage/page";
import { detail, runId, workspaceId } from "./timeline.fixture";

vi.mock("../../components/studio-workspace-context", () => ({
  useActiveWorkspace: (): { id: string } => ({ id: workspaceId }),
}));
vi.mock("../../components/studio-link", () => ({
  StudioLink: ({ children, href }: { children: ReactNode; href: string }): ReactNode =>
    createElement("a", { href }, children),
}));

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

type CurrencyTotals = { currency: string; reservedMinor: number; committedMinor: number };

function usageFetch(
  currencies: CurrencyTotals[],
): ReturnType<typeof vi.fn<() => Promise<Response>>> {
  const data = detail();
  data.remainingBudgetMinor = 31;
  data.steps.push({
    ...data.steps[0]!,
    key: "quality:packaging",
    output: {
      result: {
        packaging: {
          title: "Why the Moon changes shape",
          description: "A short astronomy lesson",
          tags: ["space"],
          coverFrameTimestampMs: 1000,
          containsSyntheticMedia: true,
        },
      },
    },
  });
  const bills = vi.fn(async (): Promise<Response> => Response.json({ totals: { currencies } }));
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string): Promise<Response> => {
      if (url.includes("/usage/budgets"))
        return Response.json([
          {
            effectiveBriefCaps: [
              {
                channelId: data.run.channelId,
                name: "Space",
                dailyLimitMinor: 400,
                monthlyLimitMinor: 3000,
              },
            ],
          },
        ]);
      if (url.includes("/run-experience?")) return Response.json([data.run]);
      if (url.includes("/usage/runs/")) return bills();
      return Response.json(data);
    }),
  );
  return bills;
}

function metrics(): Record<string, string> {
  return Object.fromEntries(
    [...host.querySelectorAll("dl div")].map((row) => [
      row.querySelector("dt")?.textContent ?? "",
      row.querySelector("dd")?.textContent ?? "",
    ]),
  );
}

it("shows a Short title, channel caps and the authoritative budget remaining beside billing", async () => {
  usageFetch([{ currency: "USD", reservedMinor: 40, committedMinor: 315 }]);
  await act(async () => root.render(createElement(UsagePage)));
  expect(host.querySelector(`a[href="/runs/${runId}"]`)?.textContent).toBe(
    "Why the Moon changes shape",
  );
  expect(metrics()).toEqual({
    "Daily cap": "$4.00",
    "Monthly cap": "$30.00",
    Spent: "$3.15",
    Held: "$0.40",
    Available: "$0.31",
  });
});

it.each([{ rows: [] }, { rows: [{ currency: "EUR", reservedMinor: 0, committedMinor: 100 }] }])(
  "does not invent USD spend when the USD ledger is missing ($rows)",
  async ({ rows }) => {
    usageFetch(rows);
    await act(async () => root.render(createElement(UsagePage)));
    expect(host.textContent).toContain("Billing data unavailable.");
    expect(metrics()).toMatchObject({ Available: "$0.31" });
    expect(metrics()).not.toHaveProperty("Spent");
    expect(metrics()).not.toHaveProperty("Held");
  },
);

it("retries failed billing and shows actual zero when USD totals are present", async () => {
  const bills = usageFetch([{ currency: "USD", reservedMinor: 0, committedMinor: 0 }]);
  bills.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await act(async () => root.render(createElement(UsagePage)));
  expect(metrics()).not.toHaveProperty("Spent");
  const button = [...host.querySelectorAll("button")].find(
    (button) => button.textContent === "Retry billing",
  )!;
  await act(async () => button.click());
  expect(bills).toHaveBeenCalledTimes(2);
  expect(metrics()).toMatchObject({ Spent: "$0.00", Held: "$0.00" });
});
