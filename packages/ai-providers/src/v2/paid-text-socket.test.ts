import { once } from "node:events";
import { createServer, request, type ServerResponse } from "node:http";
import { expect, it, vi } from "vitest";
import { ProviderDeadline, ProviderFailure, ProviderHttp } from "./http.js";
import { createPaidTextTransport } from "./paid-text-transport.js";

it.each(["deadline", "peer reset"] as const)(
  "classifies a real socket's %s after response headers",
  async (scenario) => {
    const reply = Promise.withResolvers<ServerResponse>();
    const headers = Promise.withResolvers<void>();
    let requests = 0;
    const server = createServer((req, res) => {
      requests++;
      req.resume();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write("{");
      reply.resolve(res);
    });
    server.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing loopback port");
      const transport = createPaidTextTransport((_url, options, onResponse) =>
        request({ ...options, host: "127.0.0.1", port: address.port, path: "/" }, (incoming) => {
          onResponse(incoming);
          headers.resolve();
        }),
      );
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const http = new ProviderHttp("AIza" + "abc".repeat(12), "gemini", undefined, 250, transport);
      const sent = vi.fn(async (): Promise<void> => {});
      const result = http
        .paidJson("interactions", { input: "fixture" }, "local", sent)
        .catch((error: unknown) => error);
      const response = await reply.promise;
      await headers.promise;
      if (scenario === "deadline") {
        await vi.advanceTimersByTimeAsync(250);
        expect(await result).toBeInstanceOf(ProviderDeadline);
      } else {
        response.destroy();
        expect(await result).toBeInstanceOf(ProviderFailure);
        expect(await result).not.toBeInstanceOf(ProviderDeadline);
        expect(await result).toMatchObject({ kind: "INVALID", dispatched: true });
      }
      expect(requests).toBe(1);
      expect(sent).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);
