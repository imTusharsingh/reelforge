import { InvalidCompletedText, type PaidTextTransport } from "@reelforge/ai-providers";
import { afterEach, assert, expect, it, vi } from "vitest";
import { runsFixture } from "./runs.fixture.js";
import { accepted, invocation, runtimeFixture, snapshot } from "./text-attempt-runtime.fixture.js";

const fixture = runsFixture();
afterEach(() => vi.unstubAllEnvs());

it.skipIf(!process.env.DATABASE_URL)(
  "records why a billed, ID-less Director response is unusable",
  async () => {
    const { t, accounts, step: writer } = await runtimeFixture(fixture);
    await accounts.dispatchTextAttempt(t.context, writer, invocation(writer, accepted()));
    expect(
      (await snapshot(t, writer)).journal.find(({ kind }) => kind === "SUCCEEDED")?.data,
    ).toMatchObject({ usable: true, googleId: null });

    const run = await t.store.get(t.context, writer.runId);
    const step = await accounts.begin(
      t.context,
      run,
      "media:text:director",
      {},
      7,
      "fixture-text",
      true,
    );
    const secret = "sensitive-fixture-value";
    const output = JSON.stringify({ apiKey: secret, shot: "pan ".repeat(500) }) + " trailing text";
    const usage = { total_tokens: 4013 };
    const transport: PaidTextTransport = async (_url, _request, sent) => {
      await sent();
      return Response.json({
        status: "completed",
        usage,
        steps: [{ type: "model_output", content: [{ type: "text", text: output }] }],
      });
    };
    const failure = await accounts
      .dispatchTextAttempt(t.context, step, invocation(step, transport))
      .catch((error: unknown) => error);
    assert(failure instanceof InvalidCompletedText);
    const { validationError, rawOutputPreview } = failure;
    expect(validationError).toMatch(/after JSON at position/i);
    expect(rawOutputPreview).toMatch(/^\{"apiKey":"\[REDACTED\]","shot":"pan [\s\S]*…$/);
    expect(rawOutputPreview).toHaveLength(1024);

    const evidence = (await snapshot(t, step)).journal.find(({ kind }) => kind === "SUCCEEDED");
    const failed = await t.db.videoRunStep.findUniqueOrThrow({ where: { id: step.id } });
    expect(evidence?.data).toMatchObject({
      usable: false,
      googleId: null,
      usage,
      validationError,
      rawOutputPreview,
    });
    expect(failed).toMatchObject({
      state: "FAILED",
      error: { code: "PROVIDER_INVALID_OUTPUT", message: validationError, rawOutputPreview },
    });
    const diagnostics = JSON.stringify([evidence?.data, failed.error]);
    expect(diagnostics).not.toContain(secret);
    expect(diagnostics).not.toContain("trailing text");
  },
);
