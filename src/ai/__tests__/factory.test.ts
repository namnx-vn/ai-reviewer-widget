import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createAIProviderFromEnv,
  createAnthropicProviderFromEnv,
  createOpenAIProviderFromEnv,
} from "../factory";

describe("createOpenAIProviderFromEnv", () => {
  it("does not create a provider without an API key", () => {
    expect(createOpenAIProviderFromEnv({})).toBeUndefined();
  });

  it("uses explicit environment configuration", () => {
    const provider = createOpenAIProviderFromEnv({
      AI_API_KEY: "key",
      AI_MODEL: "model",
      AI_BASE_URL: "https://example.test/v1/",
      AI_ALLOWED_BASE_URLS: "https://example.test/v1",
    });

    expect(provider?.name).toBe("openai");
  });

  it("rejects unallowlisted and non-HTTPS AI endpoints", () => {
    expect(() => createOpenAIProviderFromEnv({
      AI_API_KEY: "key",
      AI_BASE_URL: "https://example.test/v1",
    })).toThrow(/allowlist/i);

    expect(() => createOpenAIProviderFromEnv({
      AI_API_KEY: "key",
      AI_BASE_URL: "http://api.openai.com/v1",
      AI_ALLOWED_BASE_URLS: "http://api.openai.com/v1",
    })).toThrow(/HTTPS/i);
  });

  it("rejects an unsafe request timeout", () => {
    expect(() => createOpenAIProviderFromEnv({
      AI_API_KEY: "key",
      AI_TIMEOUT_MS: "500",
    })).toThrow(/AI_TIMEOUT_MS/);
  });
});

describe("createAIProviderFromEnv", () => {
  it("keeps single-agent review as the default", () => {
    const provider = createAIProviderFromEnv({ AI_API_KEY: "key" });

    expect(provider?.name).toBe("openai");
  });

  it("creates the multi-agent orchestrator when explicitly enabled", () => {
    const provider = createAIProviderFromEnv({
      AI_API_KEY: "key",
      AI_REVIEW_MODE: "multi-agent",
    });

    expect(provider?.name).toBe("openai:multi-agent");
  });

  it("rejects unsupported review modes", () => {
    expect(() => createAIProviderFromEnv({
      AI_API_KEY: "key",
      AI_REVIEW_MODE: "swarm",
    })).toThrow(/AI_REVIEW_MODE/);
  });
});

describe("AI_PROVIDER selection", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("defaults to openai when AI_PROVIDER is unset or blank", () => {
    expect(createAIProviderFromEnv({ AI_API_KEY: "key" })?.name).toBe("openai");
    expect(createAIProviderFromEnv({ AI_API_KEY: "key", AI_PROVIDER: "  " })?.name).toBe("openai");
  });

  it("creates the anthropic provider when requested", () => {
    const provider = createAIProviderFromEnv({
      AI_API_KEY: "key",
      AI_PROVIDER: "anthropic",
    });

    expect(provider?.name).toBe("anthropic");
  });

  it("wraps the selected provider in the multi-agent orchestrator", () => {
    const provider = createAIProviderFromEnv({
      AI_API_KEY: "key",
      AI_PROVIDER: "anthropic",
      AI_REVIEW_MODE: "multi-agent",
    });

    expect(provider?.name).toBe("anthropic:multi-agent");
  });

  it("rejects unsupported providers", () => {
    expect(() => createAIProviderFromEnv({
      AI_API_KEY: "key",
      AI_PROVIDER: "gemini",
    })).toThrow(/AI_PROVIDER/);
  });

  it("does not create a provider, or validate AI_PROVIDER, without an API key", () => {
    expect(createAIProviderFromEnv({ AI_PROVIDER: "anthropic" })).toBeUndefined();
    expect(createAIProviderFromEnv({ AI_PROVIDER: "gemini" })).toBeUndefined();
  });

  it("uses the Anthropic endpoint and default model for anthropic", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      content: [{ type: "text", text: JSON.stringify({ findings: [] }) }],
      stop_reason: "end_turn",
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await createAIProviderFromEnv({ AI_API_KEY: "key", AI_PROVIDER: "anthropic" })?.review({
      pullRequestTitle: "Test",
      diff: "",
      deterministicFindings: "[]",
    });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    expect((JSON.parse(String(init.body)) as { model: string }).model).toMatch(/^claude-/);
  });

  it("honors AI_MODEL for anthropic", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      content: [{ type: "text", text: JSON.stringify({ findings: [] }) }],
      stop_reason: "end_turn",
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await createAIProviderFromEnv({
      AI_API_KEY: "key",
      AI_PROVIDER: "anthropic",
      AI_MODEL: "claude-haiku-5-5",
    })?.review({ pullRequestTitle: "Test", diff: "", deterministicFindings: "[]" });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect((JSON.parse(String(init.body)) as { model: string }).model).toBe("claude-haiku-5-5");
  });

  it("keeps each provider's default base URL private to that provider", () => {
    expect(() => createOpenAIProviderFromEnv({
      AI_API_KEY: "key",
      AI_BASE_URL: "https://api.anthropic.com/v1",
    })).toThrow(/allowlist/i);

    expect(() => createAnthropicProviderFromEnv({
      AI_API_KEY: "key",
      AI_BASE_URL: "https://api.openai.com/v1",
    })).toThrow(/allowlist/i);
  });

  it("applies the base URL allowlist, HTTPS and timeout rules to anthropic", () => {
    expect(createAnthropicProviderFromEnv({
      AI_API_KEY: "key",
      AI_BASE_URL: "https://proxy.example.test/v1/",
      AI_ALLOWED_BASE_URLS: "https://proxy.example.test/v1",
    })?.name).toBe("anthropic");

    expect(() => createAnthropicProviderFromEnv({
      AI_API_KEY: "key",
      AI_BASE_URL: "https://proxy.example.test/v1",
    })).toThrow(/allowlist/i);

    expect(() => createAnthropicProviderFromEnv({
      AI_API_KEY: "key",
      AI_BASE_URL: "http://api.anthropic.com/v1",
      AI_ALLOWED_BASE_URLS: "http://api.anthropic.com/v1",
    })).toThrow(/HTTPS/i);

    expect(() => createAnthropicProviderFromEnv({
      AI_API_KEY: "key",
      AI_TIMEOUT_MS: "500",
    })).toThrow(/AI_TIMEOUT_MS/);
  });

  it("uses a longer default timeout for anthropic and honors AI_TIMEOUT_MS", () => {
    const timeoutOf = (provider: unknown): number | undefined =>
      (provider as { config: { timeoutMs?: number } }).config.timeoutMs;

    expect(timeoutOf(createOpenAIProviderFromEnv({ AI_API_KEY: "key" }))).toBe(15_000);
    expect(timeoutOf(createAnthropicProviderFromEnv({ AI_API_KEY: "key" }))).toBe(60_000);
    expect(timeoutOf(createAnthropicProviderFromEnv({
      AI_API_KEY: "key",
      AI_TIMEOUT_MS: "30000",
    }))).toBe(30_000);
  });

  it("does not create an anthropic provider without an API key", () => {
    expect(createAnthropicProviderFromEnv({})).toBeUndefined();
  });
});
