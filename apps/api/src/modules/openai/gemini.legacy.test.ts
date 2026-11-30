import { expect, it } from "vitest";
import { openAiRuntimeConfig } from "./openai.adapters.js";

it("uses the workspace Gemini key for insights without falling back to hosted keys", () => {
  const env = {
    NODE_ENV: "production",
    REELFORGE_ALLOW_LOCAL_AI_KEYS: "true",
    GEMINI_API_KEY: "server-gemini",
    OPENAI_API_KEY: "server-openai",
    OPENAI_TEXT_FALLBACK_ENABLED: "true",
    GEMINI_TEXT_MODEL: "text",
  };
  expect(openAiRuntimeConfig(env)).toMatchObject({ key: undefined, textFallbackEnabled: false });
  expect(openAiRuntimeConfig(env, "workspace-gemini")).toMatchObject({
    providerId: "gemini",
    key: "workspace-gemini",
    textModel: "text",
    textFallbackEnabled: true,
  });
});

it("allows OpenAI insights only with both development opt-ins", () => {
  const env = { NODE_ENV: "development", OPENAI_API_KEY: "secret", OPENAI_TEXT_MODEL: "current" };
  const optedIn = { ...env, REELFORGE_ALLOW_LOCAL_AI_KEYS: "true" };
  expect(openAiRuntimeConfig(optedIn).key).toBeUndefined();
  expect(openAiRuntimeConfig({ ...env, OPENAI_TEXT_FALLBACK_ENABLED: "true" }).key).toBeUndefined();
  expect(openAiRuntimeConfig({ ...optedIn, OPENAI_TEXT_FALLBACK_ENABLED: "true" })).toMatchObject({
    key: "secret",
    textModel: "current",
    textFallbackEnabled: true,
  });
});
