import { InvalidCompletedText, type PaidTextTransport } from "@reelforge/ai-providers";
import { afterEach, assert, expect, it, vi } from "vitest";
import { runsFixture } from "./runs.fixture.js";
import { accepted, invocation, runtimeFixture, snapshot } from "./text-attempt-runtime.fixture.js";

const fixture = runsFixture();
afterEach(() => vi.unstubAllEnvs());

const shot = "pan ".repeat(500);
it.skipIf(!process.env.DATABASE_URL).each([
  {
    name: "long output",
    output: JSON.stringify({ apiKey: "sensitive-fixture-value", shot }) + " trailing text",
    preview: JSON.stringify({ apiKey: "[REDACTED]", shot }).slice(0, 1023) + "…",
  },
  {
    name: "credential array",
    output: '{"credentials":["fixture-one","fixture-two"]} trailing',
    preview: '{"credentials":"[REDACTED]"} trailing',
  },
  {
    name: "nested credential object",
    output:
      JSON.stringify({
        credentials: { nested: ['}]"', "fixture-one"], value: "fixture-two" },
        shot: "pan",
      }) + " trailing",
    preview: '{"credentials":"[REDACTED]","shot":"pan"} trailing',
  },
  {
    name: "unterminated credential array",
    output: '{"shot":"pan","credentials":["fixture-one",{"value":"fixture-two"}',
    preview: '{"shot":"pan","credentials":"[REDACTED]"',
  },
])(
  "records safe diagnostics for a billed, ID-less Director response with $name",
  async ({ output, preview }) => {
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
    expect(validationError).toMatch(/JSON/i);
    expect(rawOutputPreview).toBe(preview);
    expect(rawOutputPreview.length).toBeLessThanOrEqual(1024);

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
    for (const secret of ["sensitive-fixture-value", "fixture-one", "fixture-two"])
      expect(diagnostics).not.toContain(secret);
    expect(diagnostics).not.toContain("trailing text");
  },
);
