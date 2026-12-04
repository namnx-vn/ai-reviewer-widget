import {
  BaseAIProvider,
} from "./provider";

import type {
  AIProviderConfig,
} from "./provider";

import type {
  AIReviewInput,
  AIReviewResult,
} from "./types";

import {
  buildReviewPrompt,
} from "./prompts";

import {
  parseAIResult,
} from "./parser";

import {
  type RetryOptions,
  withRetry,
} from "./retry";

const ANTHROPIC_VERSION = "2026-10-21";
// Covers adaptive thinking (on by default for current Claude models) plus the JSON text.
const MAXIMUM_OUTPUT_TOKENS = 16_000;
const DEFAULT_TIMEOUT_MS = 15_000;

const SYSTEM_PROMPT =
  "You are a Staff Software Engineer performing code review. "
  + "Respond with a single JSON object and nothing else.";

interface AnthropicContentBlock {
  readonly type: string;
  readonly text?: string;
}

interface AnthropicResponse {
  readonly content?: readonly AnthropicContentBlock[];
  readonly stop_reason?: string | null;
}

class AnthropicRequestError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

/**
 * Anthropic Messages API adapter.
 *
 * `baseUrl` is the API root including the version prefix, for example
 * `https://api.anthropic.com/v1`; the adapter appends `/messages`.
 * Model output is untrusted: it is parsed defensively and validated by
 * `parseAIResult` before it becomes review findings.
 */
export class AnthropicProvider
  extends BaseAIProvider
{
  readonly name = "anthropic";

  constructor(
    config: AIProviderConfig,
    private readonly retryOptions: RetryOptions = {
      retries: 3,
      baseDelayMs: 1000,
    },
  ) {
    super(config);
  }

  async review(
    input: AIReviewInput,
  ): Promise<AIReviewResult> {
    return withRetry(
      () => this.requestReview(input),
      {
        ...this.retryOptions,
        shouldRetry: (error) =>
          error instanceof AnthropicRequestError
            ? error.retryable
            : true,
      },
    );
  }

  private async requestReview(
    input: AIReviewInput,
  ): Promise<AIReviewResult> {
    const controller = new AbortController();
    const timeoutId = setTimeout(
      () => controller.abort(),
      this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    );

    try {
      const response = await this.send(input, controller);

      if (!response.ok) {
        throw new AnthropicRequestError(
          `Anthropic request failed: ${response.status}`,
          response.status === 429 || response.status >= 500,
        );
      }

      const data = await this.readResponse(response, controller);

      const stopFailure = describeStopFailure(data.stop_reason);
      if (stopFailure !== undefined) {
        throw new AnthropicRequestError(stopFailure, false);
      }

      const content = extractText(data);

      if (!content) {
        throw new Error(
          "AI returned empty response",
        );
      }

      return parseAIResult(parseJsonContent(content));
    } finally {
      clearTimeout(timeoutId);
    }
  }

  private async send(
    input: AIReviewInput,
    controller: AbortController,
  ): Promise<Response> {
    try {
      return await fetch(
        `${this.config.baseUrl}/messages`,
        {
          method: "POST",

          headers: {
            "Content-Type": "application/json",
            "anthropic-version": ANTHROPIC_VERSION,
            "x-api-key": this.config.apiKey,
          },

          // Sampling parameters (`temperature`, `top_p`, `top_k`) are
          // intentionally omitted: current Claude models and API version
          // 2026-10-21 reject them. Every response is validated before use.
          body: JSON.stringify({
            model: this.config.model,

            max_tokens: MAXIMUM_OUTPUT_TOKENS,

            system: SYSTEM_PROMPT,

            messages: [
              {
                role: "user",
                content: buildReviewPrompt(input),
              },
            ],
          }),
          signal: controller.signal,
        },
      );
    } catch (error) {
      throw new AnthropicRequestError(
        error instanceof Error
          ? `Anthropic network request failed: ${error.message}`
          : "Anthropic network request failed",
        true,
      );
    }
  }

  private async readResponse(
    response: Response,
    controller: AbortController,
  ): Promise<AnthropicResponse> {
    try {
      const value: unknown = await response.json();

      if (!isAnthropicResponse(value)) {
        throw new Error("response body was not a message");
      }

      return value;
    } catch {
      throw new AnthropicRequestError(
        controller.signal.aborted
          ? "Anthropic request timed out"
          : "AI returned an invalid response body",
        controller.signal.aborted,
      );
    }
  }
}

/** Stop reasons that no retry can fix. */
function describeStopFailure(
  stopReason: string | null | undefined,
): string | undefined {
  switch (stopReason) {
    case "max_tokens":
      return "AI response was truncated before completion";
    case "refusal":
      return "AI declined the review request";
    case "model_context_window_exceeded":
      return "AI request exceeded the model context window";
    default:
      return undefined;
  }
}

function extractText(response: AnthropicResponse): string {
  return (response.content ?? [])
    .flatMap((block) =>
      block.type === "text" && typeof block.text === "string"
        ? [block.text]
        : [])
    .join("")
    .trim();
}

/**
 * Claude has no JSON-only response mode here, so tolerate a Markdown code
 * fence or short surrounding prose. The parsed value is still `unknown` and
 * must pass `parseAIResult` validation.
 */
function parseJsonContent(content: string): unknown {
  for (const candidate of jsonCandidates(content)) {
    try {
      return JSON.parse(candidate) as unknown;
    } catch {
      // Try the next, more tolerant candidate.
    }
  }

  throw new AnthropicRequestError(
    "AI returned invalid JSON",
    false,
  );
}

function jsonCandidates(content: string): readonly string[] {
  const candidates = [content];

  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(content);
  if (fenced?.[1] !== undefined) {
    candidates.push(fenced[1]);
  }

  const start = content.indexOf("{");
  const end = content.lastIndexOf("}");
  if (start !== -1 && end > start) {
    candidates.push(content.slice(start, end + 1));
  }

  return candidates;
}

function isAnthropicResponse(value: unknown): value is AnthropicResponse {
  if (!isRecord(value)) {
    return false;
  }

  const { content, stop_reason: stopReason } = value;

  if (
    stopReason !== undefined
    && stopReason !== null
    && typeof stopReason !== "string"
  ) {
    return false;
  }

  return (
    content === undefined
    || (Array.isArray(content) && content.every(isContentBlock))
  );
}

function isContentBlock(value: unknown): value is AnthropicContentBlock {
  return (
    isRecord(value)
    && typeof value.type === "string"
    && (value.text === undefined || typeof value.text === "string")
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object"
    && value !== null
    && !Array.isArray(value)
  );
}
