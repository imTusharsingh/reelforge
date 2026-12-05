import { describe, expect, it, vi } from "vitest";
import {
  handoffProtocol,
  parseStoredRenderInvocation,
  referenceForWriter,
  renderTaskCommand,
  verifyRenderExecutor,
} from "./render-task-protocol.js";

const scope = {
  workspaceId: "8448b925-3e38-4455-9c33-91ce2302be5c",
  runId: "dcc6f193-a20f-4368-95e1-69b191df8df9",
  attemptId: "e7bb94e8-751f-43ed-9de5-5d7fc6b6e12c",
  inputChecksumSha256: "a".repeat(64),
};
const writer = {
  protocol: handoffProtocol,
  taskDefinition: "arn:aws:ecs:ap-south-1:123456789012:task-definition/fixture-render:3",
  container: "render",
  image: `fixture.example/renderer@sha256:${"b".repeat(64)}`,
} as const;
const uri = "http://169.254.170.2/v4/fixture-container";

function metadata(containerImage: string = writer.image, revision = "3"): typeof fetch {
  return async (input, options) => {
    expect(options?.redirect).toBe("error");
    const url = String(input);
    if (url === uri) return Response.json({ Name: writer.container, Image: containerImage });
    expect(url).toBe(`${uri}/task`);
    return Response.json({
      TaskARN: "arn:aws:ecs:ap-south-1:123456789012:task/fixture/actualtaskid",
      Family: "fixture-render",
      Revision: revision,
    });
  };
}

describe("stored render protocol", () => {
  it("round-trips a versioned invocation and rejects a stale identity or mismatched fence", () => {
    const reference = referenceForWriter(scope, writer);
    const argv = renderTaskCommand(reference).slice(2);
    expect(parseStoredRenderInvocation(argv)).toEqual(reference);
    for (const [position, value] of [
      [0, "--stored-handoff-v2"],
      [1, scope.runId],
      [2, scope.workspaceId],
      [3, scope.runId],
      [4, "c".repeat(64)],
      [5, writer.taskDefinition.replace(/:3$/u, ":2")],
      [6, "different"],
      [7, `fixture.example/renderer@sha256:${"d".repeat(64)}`],
      [8, "e".repeat(64)],
    ] as const) {
      const tampered = [...argv];
      tampered[position] = value;
      expect(() => parseStoredRenderInvocation(tampered)).toThrow();
    }
    expect(() => parseStoredRenderInvocation(argv.slice(0, -1))).toThrow();
    expect(() => parseStoredRenderInvocation(["--stored", ...argv.slice(1)])).toThrow();
    expect(
      parseStoredRenderInvocation(renderTaskCommand(referenceForWriter(scope)).slice(2)),
    ).toEqual(scope);
  });

  it("validates the running container image and exact ECS task definition before storage", async () => {
    const reference = referenceForWriter(scope, writer);
    await expect(verifyRenderExecutor(reference, uri, metadata())).resolves.toBeUndefined();
    await expect(
      verifyRenderExecutor(reference, uri, metadata("fixture.example/old")),
    ).rejects.toThrow("does not match");
    await expect(verifyRenderExecutor(reference, uri, metadata(writer.image, "2"))).rejects.toThrow(
      "does not match",
    );
    const network = vi.fn<typeof fetch>();
    await expect(
      verifyRenderExecutor(reference, "https://fixture.example/v4/link", network),
    ).rejects.toThrow("metadata endpoint");
    await expect(verifyRenderExecutor(reference, undefined, network)).rejects.toThrow(
      "metadata endpoint",
    );
    await expect(
      verifyRenderExecutor(referenceForWriter(scope), undefined, network),
    ).resolves.toBeUndefined();
    expect(network).not.toHaveBeenCalled();
  });
});
