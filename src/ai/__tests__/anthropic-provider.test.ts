import { afterEach, describe, expect, it, vi } from "vitest";

import { AnthropicProvider } from "../anthropic-provider";
import type { AIReviewInput } from "../types";

const input: AIReviewInput = {
  pullRequestTitle: "Test",
  diff: "",
  deterministicFindings: "[]",
};

const finding = {
  title: "Unsafe eval",
  message: "eval executes arbitrary code.",
  severity: "high",
  confidence: 0.9,
};

function message(text: string, stopReason: string | null = "end_turn"): Response {
  return new Response(JSON.stringify({
    id: "msg_test",
    type: "message",
    role: "assistant",
    content: [{ type: "text", text }],
    stop_reason: stopReason,
  }), { status: 200 });
}

function createProvider(retries = 0): AnthropicProvider {
  return new AnthropicProvider({
    apiKey: "test-key",
    model: "test-model",
    baseUrl: "https://example.test/v1",
  }, { retries, baseDelayMs: 0 });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("AnthropicProvider", () => {
  it("sends a Messages API request with Anthropic authentication", async () => {
    const fetchMock = vi.fn().mockResolvedValue(message(JSON.stringify({ findings: [] })));
    vi.stubGlobal("fetch", fetchMock);

    await createProvider().review(input);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://example.test/v1/messages");
    expect(init.method).toBe("POST");

    const headers = init.headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe("test-key");
    expect(headers["anthropic-version"]).toBe("2026-10-21");
    expect(headers["Content-Type"]).toBe("application/json");
    expect(headers).not.toHaveProperty("Authorization");

    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.model).toBe("test-model");
    expect(body.max_tokens).toBeGreaterThan(0);
    expect(typeof body.system).toBe("string");
    expect(body).not.toHaveProperty("temperature");
    expect(body).not.toHaveProperty("response_format");
    expect(body.messages).toEqual([
      { role: "user", content: expect.stringContaining("Test") as string },
    ]);
  });

  it("is named anthropic", () => {
    expect(createProvider().name).toBe("anthropic");
  });

  it("parses and validates findings from text blocks", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      message(JSON.stringify({ findings: [finding] })),
    ));

    const result = await createProvider().review(input);

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({
      title: "Unsafe eval",
      severity: "high",
      confidence: 0.9,
    });
  });

  it("joins multiple text blocks and ignores non-text blocks", async () => {
    const json = JSON.stringify({ findings: [finding] });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      content: [
        { type: "thinking", thinking: "internal" },
        { type: "text", text: json.slice(0, 10) },
        { type: "text", text: json.slice(10) },
      ],
      stop_reason: "end_turn",
    }), { status: 200 })));

    await expect(createProvider().review(input)).resolves.toMatchObject({
      findings: [{ title: "Unsafe eval" }],
    });
  });

  it("accepts JSON wrapped in a Markdown code fence", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      message(`\`\`\`json\n${JSON.stringify({ findings: [finding] })}\n\`\`\``),
    ));

    await expect(createProvider().review(input)).resolves.toMatchObject({
      findings: [{ title: "Unsafe eval" }],
    });
  });

  it("accepts JSON surrounded by short prose", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      message(`Here is the review:\n${JSON.stringify({ findings: [finding] })}\nDone.`),
    ));

    await expect(createProvider().review(input)).resolves.toMatchObject({
      findings: [{ title: "Unsafe eval" }],
    });
  });

  it("drops findings that fail output validation", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(message(JSON.stringify({
      findings: [
        { ...finding, severity: "catastrophic" },
        { ...finding, confidence: 0.1 },
        finding,
      ],
    }))));

    const result = await createProvider().review(input);

    expect(result.findings).toHaveLength(1);
  });

  it("throws a controlled error for malformed JSON content", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(message("not-json")));

    await expect(createProvider().review(input)).rejects.toThrow("AI returned invalid JSON");
  });

  it("throws for an empty response", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      content: [],
      stop_reason: "end_turn",
    }), { status: 200 })));

    await expect(createProvider().review(input)).rejects.toThrow("AI returned empty response");
  });

  it("rejects a truncated response without retrying", async () => {
    const fetchMock = vi.fn().mockResolvedValue(message("{\"findings\": [", "max_tokens"));
    vi.stubGlobal("fetch", fetchMock);

    await expect(createProvider(2).review(input)).rejects.toThrow("truncated");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["refusal", "declined"],
    ["model_context_window_exceeded", "context window"],
  ])("does not retry stop reason %s", async (stopReason, expected) => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      content: [],
      stop_reason: stopReason,
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(createProvider(2).review(input)).rejects.toThrow(expected);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects an invalid response body without retrying", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("<html>", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(createProvider(2).review(input)).rejects.toThrow("invalid response body");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([429, 500, 503, 529])("retries transient status %i", async (status) => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response("", { status }))
      .mockResolvedValueOnce(message(JSON.stringify({ findings: [] })));
    vi.stubGlobal("fetch", fetchMock);

    await expect(createProvider(1).review(input)).resolves.toEqual({ findings: [] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([400, 401, 403, 404])("does not retry status %i", async (status) => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("", { status }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(createProvider(2).review(input)).rejects.toThrow(
      `Anthropic request failed: ${status}`,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries network failures", async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(message(JSON.stringify({ findings: [] })));
    vi.stubGlobal("fetch", fetchMock);

    await expect(createProvider(1).review(input)).resolves.toEqual({ findings: [] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not leak the API key in error messages", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { status: 401 })));

    const error: unknown = await createProvider().review(input).catch((caught: unknown) => caught);

    expect(String(error)).not.toContain("test-key");
  });
});
