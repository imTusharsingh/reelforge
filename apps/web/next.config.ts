import { resolve } from "node:path";
import type { NextConfig } from "next";
import { PHASE_PRODUCTION_BUILD } from "next/constants";

export default function nextConfig(phase: string): NextConfig {
  const staticWeb = process.env.REELFURNACE_STATIC_WEB === "1";
  const configured = process.env.REELFORGE_API_ORIGIN?.trim();
  if (phase === PHASE_PRODUCTION_BUILD && !configured && !staticWeb)
    throw new Error("REELFORGE_API_ORIGIN is required for a production build");
  const url = new URL(configured ?? "http://localhost:3001");
  if (!["http:", "https:"].includes(url.protocol) || url.href !== url.origin + "/")
    throw new Error("REELFORGE_API_ORIGIN must be an HTTP(S) origin");
  return {
    agentRules: false,
    pageExtensions: staticWeb
      ? ["tsx", "ts", "jsx", "js"]
      : ["legacy.tsx", "tsx", "ts", "jsx", "js"],
    env: { NEXT_PUBLIC_REELFURNACE_STATIC_WEB: staticWeb ? "1" : "0" },
    ...(staticWeb && { output: "export", images: { unoptimized: true } }),
    devIndicators: false,
    turbopack: {
      root: resolve(__dirname, "../.."),
      resolveAlias: {
        "./foundations.js": "../../packages/contracts/src/foundations.ts",
        "./brief-consistency.js": "../../packages/contracts/src/brief-consistency.ts",
        "./narrator-voice.js": "../../packages/contracts/src/narrator-voice.ts",
      },
    },
    ...(!staticWeb && {
      async rewrites(): Promise<{ source: string; destination: string }[]> {
        return [
          {
            source: "/api/v1/:path*",
            destination: `${url.origin}/api/v1/:path*`,
          },
        ];
      },
    }),
  };
}
