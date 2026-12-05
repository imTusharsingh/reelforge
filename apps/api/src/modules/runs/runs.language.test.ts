import { randomUUID } from "node:crypto";
import { defaultBrief } from "@reelforge/contracts";
import { beforeEach, expect, it, vi, type Mock } from "vitest";
import { alignmentLanguage } from "../composition/alignment-language.js";
import type { RunsArtifacts } from "./runs.artifacts.js";
import type { RunsStore } from "./runs.store.js";
import type { Context } from "./runs.types.js";
import { RunsService } from "./runs.service.js";

const runtime = vi.hoisted(() => ({ assertLanguage: vi.fn() }));
vi.mock("../composition/media-runtime.js", () => ({ mediaRuntimeGate: runtime }));

function fixture(language: string): {
  runs: RunsService;
  context: Context;
  id: string;
  document: ReturnType<typeof defaultBrief>;
  findFirst: Mock;
  count: Mock;
  transaction: Mock;
  requireGenerationKey: Mock;
} {
  const id = randomUUID();
  const workspaceId = randomUUID();
  const channelId = randomUUID();
  const scope = { id, workspaceId, channelId, version: 1 };
  const document = {
    ...defaultBrief({
      niche: "Botany",
      audience: "Everyone",
      language,
      voiceId: "Kore",
      cadence: { shortsPerDay: 1, localTime: "18:00", timezone: "UTC" },
    }),
    ...scope,
    schemaVersion: "1.1",
  };
  const findFirst = vi.fn().mockResolvedValue(null);
  const count = vi.fn().mockResolvedValue(0);
  const transaction = vi.fn().mockRejectedValue(new Error("Run creation reached"));
  const requireGenerationKey = vi.fn();
  const runs = new RunsService(
    {
      scoped: () => ({
        channelBrief: { findFirst: vi.fn().mockResolvedValue({ ...scope, document }) },
        videoRun: { findFirst, count },
      }),
      db: { $transaction: transaction },
    } as unknown as RunsStore,
    {} as RunsArtifacts,
    { requireGenerationKey, pinGenerationKeys: vi.fn() },
  );
  const context: Context = { workspaceId, userId: randomUUID(), role: "OWNER" };
  return { runs, context, id, document, findFirst, count, transaction, requireGenerationKey };
}

beforeEach(() => {
  runtime.assertLanguage.mockImplementation((read: () => unknown) =>
    alignmentLanguage(read(), new Set(["eng", "ita"])),
  );
});

it("rejects an unsupported narration before opening a new run transaction", async () => {
  const { runs, context, id, count, transaction } = fixture("Not a language");
  await expect(runs.create(context, id, "new-run")).rejects.toMatchObject({
    response: { code: "NARRATION_LANGUAGE_UNSUPPORTED" },
  });
  expect(count).not.toHaveBeenCalled();
  expect(transaction).not.toHaveBeenCalled();
});

it.each([undefined, 450])(
  "keeps idempotent replay usable when a pinned voice is unavailable (approved cap: %s)",
  async (approvedMaxMinor) => {
    const { runs, context, id, document, findFirst, count, transaction, requireGenerationKey } =
      fixture("Spanish");
    const existing = {
      id: "existing-run",
      channelBriefId: id,
      inputSnapshot: {
        brief: document,
        actorId: context.userId,
        ...(approvedMaxMinor !== undefined && { approvedMaxMinor }),
      },
    };
    findFirst.mockResolvedValue(existing);
    await expect(runs.create(context, id, "existing", approvedMaxMinor)).resolves.toBe(existing);
    const differentCap = approvedMaxMinor === undefined ? 450 : undefined;
    await expect(runs.create(context, id, "existing", differentCap)).rejects.toThrow(
      "Idempotency key reused with different input",
    );
    expect(count).not.toHaveBeenCalled();
    expect(requireGenerationKey).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  },
);

it("lets Italian reach ordinary run creation when its local voice is available", async () => {
  const { runs, context, id, transaction } = fixture("Italian");
  await expect(runs.create(context, id, "new-run")).rejects.toThrow("Run creation reached");
  expect(transaction).toHaveBeenCalledOnce();
});

it("checks workspace credentials before opening the run and event transaction", async () => {
  const { runs, context, id, transaction, requireGenerationKey } = fixture("Italian");
  const noKey = new Error("Workspace Gemini key required");
  requireGenerationKey.mockRejectedValue(noKey);
  await expect(runs.create(context, id, "without-credentials")).rejects.toBe(noKey);
  expect(requireGenerationKey).toHaveBeenCalledWith(context);
  expect(transaction).not.toHaveBeenCalled();
});
