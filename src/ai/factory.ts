import { AnthropicProvider } from "./anthropic-provider";
import { MultiAgentAIProvider } from "./multi-agent-provider";
import { OpenAIProvider } from "./openai-provider";
import type { AIProviderConfig } from "./provider";
import type { AIProvider } from "./types";

export type AIEnvironment = Readonly<Record<string, string | undefined>>;

export type AIProviderId = "openai" | "anthropic";

interface AIProviderDefaults {
  readonly model: string;
  readonly baseUrl: string;
  readonly timeoutMs: number;
}

const DEFAULT_PROVIDER: AIProviderId = "openai";
const PROVIDER_DEFAULTS: Readonly<Record<AIProviderId, AIProviderDefaults>> = {
  openai: {
    model: "gpt-4o-mini",
    baseUrl: "https://api.openai.com/v1",
    timeoutMs: 15_000,
  },
  anthropic: {
    model: "claude-sonnet-5-5",
    baseUrl: "https://api.anthropic.com/v1",
    // Current Claude models think before answering by default, so a review
    // takes longer than a non-thinking chat completion.
    timeoutMs: 60_000,
  },
};

export function createAIProviderFromEnv(
  environment: AIEnvironment = process.env,
): AIProvider | undefined {
  if (!hasApiKey(environment)) return undefined;

  const provider = parseProviderId(environment.AI_PROVIDER) === "anthropic"
    ? createAnthropicProviderFromEnv(environment)
    : createOpenAIProviderFromEnv(environment);
  if (!provider) return undefined;

  const reviewMode = parseReviewMode(environment.AI_REVIEW_MODE);
  return reviewMode === "multi-agent"
    ? new MultiAgentAIProvider(provider)
    : provider;
}

export function createOpenAIProviderFromEnv(
  environment: AIEnvironment = process.env,
): OpenAIProvider | undefined {
  const config = resolveProviderConfig(environment, "openai");
  return config === undefined ? undefined : new OpenAIProvider(config);
}

export function createAnthropicProviderFromEnv(
  environment: AIEnvironment = process.env,
): AnthropicProvider | undefined {
  const config = resolveProviderConfig(environment, "anthropic");
  return config === undefined ? undefined : new AnthropicProvider(config);
}

function resolveProviderConfig(
  environment: AIEnvironment,
  providerId: AIProviderId,
): AIProviderConfig | undefined {
  const apiKey = environment.AI_API_KEY?.trim();

  if (!apiKey) {
    return undefined;
  }

  const defaults = PROVIDER_DEFAULTS[providerId];
  const baseUrl = normalizeBaseUrl(
    environment.AI_BASE_URL?.trim() || defaults.baseUrl,
    "AI_BASE_URL",
  );
  const allowedBaseUrls = new Set([
    normalizeBaseUrl(defaults.baseUrl, "default AI base URL"),
    ...parseAllowedBaseUrls(environment.AI_ALLOWED_BASE_URLS),
  ]);
  if (!allowedBaseUrls.has(baseUrl)) {
    throw new Error("AI_BASE_URL must match AI_ALLOWED_BASE_URLS allowlist.");
  }

  return {
    apiKey,
    model: environment.AI_MODEL?.trim() || defaults.model,
    baseUrl,
    timeoutMs: parseTimeout(environment.AI_TIMEOUT_MS, defaults.timeoutMs),
  };
}

function hasApiKey(environment: AIEnvironment): boolean {
  return Boolean(environment.AI_API_KEY?.trim());
}

function parseProviderId(value: string | undefined): AIProviderId {
  if (value === undefined || value.trim().length === 0) return DEFAULT_PROVIDER;

  const providerId = value.trim();
  if (providerId === "openai" || providerId === "anthropic") {
    return providerId;
  }

  throw new Error("AI_PROVIDER must be either openai or anthropic.");
}

function parseReviewMode(value: string | undefined): "single" | "multi-agent" {
  if (value === undefined || value.trim().length === 0) return "single";

  const reviewMode = value.trim();
  if (reviewMode === "single" || reviewMode === "multi-agent") {
    return reviewMode;
  }

  throw new Error("AI_REVIEW_MODE must be either single or multi-agent.");
}

function parseTimeout(value: string | undefined, defaultTimeoutMs: number): number {
  if (value === undefined || value.trim().length === 0) return defaultTimeoutMs;
  const timeoutMs = Number(value);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 120_000) {
    throw new Error("AI_TIMEOUT_MS must be an integer between 1000 and 120000.");
  }
  return timeoutMs;
}

function parseAllowedBaseUrls(value: string | undefined): readonly string[] {
  if (value === undefined || value.trim().length === 0) return [];
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => normalizeBaseUrl(item, "AI_ALLOWED_BASE_URLS"));
}

function normalizeBaseUrl(value: string, label: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${label} must be a valid HTTPS URL.`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`${label} must use HTTPS.`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(`${label} must not include credentials, query parameters, or fragments.`);
  }
  return parsed.toString().replace(/\/+$/, "");
}
