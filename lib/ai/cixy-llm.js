/**
 * Cixy text completion. Free providers first, Anthropic last.
 *
 * Plain fetch, no SDK. This module only returns text. Launchixis has no
 * Anthropic tool-calling or vision call.
 *
 * Order (a provider whose env vars are missing is skipped):
 *   1. Cloudflare AI   CLOUDFLARE_AI_ACCOUNT_ID
 *                      + CLOUDFLARE_AI_API_TOKEN     15s
 *   2. Gemini          GEMINI_API_KEY               15s
 *   3. OpenRouter      OPENROUTER_API_KEY            6s
 *   4. Groq            GROQ_API_KEY                  6s
 *   5. Anthropic       ANTHROPIC_API_KEY            12s
 *
 * A 429 or a billing error benches that provider for 60 seconds. A timeout
 * does not. If every configured provider is benched, the call tries them
 * anyway. Auth errors, 5xx, network errors, and empty replies fail over
 * without a bench. `sensitive: true` skips the free providers and calls
 * Anthropic only. Free providers use `systemFree` when it is set.
 * Anthropic always uses `system`.
 *
 * Anthropic model: AI_MODEL, then ANTHROPIC_MODEL, then claude-sonnet-5.
 */

export const CIXY_LLM_ORDER = [
  "cloudflare",
  "gemini",
  "openrouter",
  "groq",
  "anthropic",
];

export const CIXY_LLM_DEFAULT_MODELS = {
  gemini: "gemini-2.5-flash-lite",
  cloudflare: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  openrouter: "google/gemma-4-31b-it:free",
  groq: "llama-3.3-70b-versatile",
  anthropic: "claude-sonnet-5",
};

/** Per-provider HTTP timeout. The sum stays under the 60s chat route limit. */
export const CIXY_LLM_TIMEOUT_MS = {
  cloudflare: 15_000,
  gemini: 15_000,
  openrouter: 6_000,
  groq: 6_000,
  anthropic: 12_000,
};

/** The Cixy route must allow at least this many seconds. */
export const CIXY_LLM_ROUTE_MAX_SECONDS = 60;

/** Env vars this module reads. Model overrides are optional. */
export const CIXY_LLM_ENV_KEYS = [
  "GEMINI_API_KEY",
  "GEMINI_MODEL",
  "CLOUDFLARE_AI_ACCOUNT_ID",
  "CLOUDFLARE_AI_API_TOKEN",
  "CLOUDFLARE_AI_MODEL",
  "OPENROUTER_API_KEY",
  "OPENROUTER_MODEL",
  "GROQ_API_KEY",
  "GROQ_MODEL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_MODEL",
  "AI_MODEL",
];

/** How long a rate-limited or billed-out provider stays benched. Timeouts do not bench. */
export const CIXY_LLM_BENCH_MS = 60_000;

const DEFAULT_MAX_TOKENS = 1024;
const MAX_TOKENS_CAP = 4096;

export class CixyLlmError extends Error {
  constructor(message = "Cixy could not answer.", status = null, billing = false) {
    super(message);
    this.name = "CixyLlmError";
    this.status = status;
    this.billing = billing;
  }
}

class ProviderFailure extends Error {
  constructor(kind, status) {
    super(kind);
    this.name = "ProviderFailure";
    this.kind = kind;
    this.status = status;
  }
}

const benchedUntil = new Map();
let nowFn = () => Date.now();

function nowMs() {
  return nowFn();
}

/** Test hook. Production calls do not need this. */
export function resetCixyLlmBench() {
  benchedUntil.clear();
  nowFn = () => Date.now();
}

/** Test hook. Production calls do not need this. */
export function setCixyLlmClock(fn) {
  nowFn = typeof fn === "function" ? fn : () => Date.now();
}

/**
 * True when at least one provider has the env vars it needs.
 * Does not reveal which, and never returns a key.
 */
export function cixyLlmConfigured(env = process.env) {
  return readyProviders(env, false).length > 0;
}

/**
 * Anthropic model id. AI_MODEL wins over ANTHROPIC_MODEL.
 * Empty values fall through to claude-sonnet-5.
 */
export function resolveCixyAnthropicModel(env = process.env, override) {
  return modelId(
    clean(override) || clean(env.AI_MODEL) || clean(env.ANTHROPIC_MODEL),
    CIXY_LLM_DEFAULT_MODELS.anthropic,
    /^[A-Za-z0-9._-]{1,80}$/,
  );
}

const PRIVATE_CARD = /(?:^|\D)(?:\d[ -]?){13,19}(?!\d)/;
const PRIVATE_IBAN = /\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/;
const PRIVATE_ACCOUNT =
  /\b(?:bank\s+account|account\s+number|card\s+number|routing\s+number)\b[^.\n]{0,32}\d{4,}/i;
const PRIVATE_BALANCE = /\b(?:wallet\s+)?balance\s*(?:is|of|:)\s*[$€£]?\s*\d/i;
const PRIVATE_WALLET = /\bwallet\s+(?:balance|holds|has|contains)\b[^.\n]{0,24}\d/i;
const PRIVATE_TRADING =
  /\b(?:trading\s+account|brokerage(?:\s+account)?|seed\s+phrase|private\s+key|secret\s+key)\b/i;
const PRIVATE_SECRET =
  /\b(?:apx_(?:live|test)_[A-Za-z0-9]{8,}|sk-(?:ant|live|test)-[A-Za-z0-9]{8,})/;

/** True when text itself holds wallet, bank, card, trading, or account data. */
export function cixyTextIsSensitive(text) {
  const value = String(text || "");
  return (
    PRIVATE_CARD.test(value) ||
    PRIVATE_IBAN.test(value) ||
    PRIVATE_ACCOUNT.test(value) ||
    PRIVATE_BALANCE.test(value) ||
    PRIVATE_WALLET.test(value) ||
    PRIVATE_TRADING.test(value) ||
    PRIVATE_SECRET.test(value)
  );
}

/**
 * True when the chat itself includes wallet, payment, bank, or account data.
 * Prices in the static Cixy prompt are not scanned here.
 */
export function cixyTranscriptIsSensitive(messages) {
  return (messages || []).some((message) => cixyTextIsSensitive(message?.content ?? message?.text));
}

/** Drop a surrounding markdown fence so JSON.parse sees the payload. */
export function stripCodeFences(text) {
  const trimmed = String(text ?? "").trim();
  const fenced = trimmed.match(/^```(?:json|JSON)?[^\n]*\n?([\s\S]*?)\n?```$/);
  return (fenced ? fenced[1] : trimmed).trim();
}

/**
 * Parse a model reply that may be wrapped in a ```json fence.
 * Accepts a JSON object or array. Anything else throws.
 */
export function parseModelJson(text) {
  let parsed;
  try {
    parsed = JSON.parse(stripCodeFences(text));
  } catch {
    throw new CixyLlmError("Cixy could not answer.");
  }
  if (!parsed || typeof parsed !== "object") {
    throw new CixyLlmError("Cixy could not answer.");
  }
  return parsed;
}

export async function cixyComplete(input) {
  const env = input?.env ?? process.env;
  const prepared = prepare(input);
  const sensitive = input?.sensitive === true;
  const providers = readyProviders(env, sensitive, input?.anthropicModel);
  if (providers.length === 0) {
    throw new CixyLlmError();
  }

  const now = nowMs();
  const unbenched = providers.filter((provider) => sensitive || !isBenched(provider.id, now));
  const lineup = unbenched.length > 0 ? unbenched : providers;
  let lastStatus = null;
  let billing = false;

  for (const provider of lineup) {
    try {
      const text = await provider.complete(prepared);
      logEvent({
        msg: "cixy_llm_answered",
        provider: provider.id,
        model: provider.model,
        sensitive,
      });
      return { text, provider: provider.id, model: provider.model };
    } catch (error) {
      const failure = asFailure(error);
      lastStatus = failure.status > 0 ? failure.status : lastStatus;
      if (failure.kind === "quota") billing = true;
      if (failure.kind === "rate_limit" || failure.kind === "quota") {
        benchedUntil.set(provider.id, nowMs() + CIXY_LLM_BENCH_MS);
      }
      logEvent({
        msg: "cixy_llm_failover",
        provider: provider.id,
        status: failure.status,
        kind: failure.kind,
        sensitive,
      });
    }
  }

  throw new CixyLlmError(
    billing ? "Your credit balance is too low." : "Cixy could not answer.",
    lastStatus,
    billing,
  );
}

/**
 * Text completion, then fence-stripping and JSON validation.
 * Launchixis chat returns prose and does not call this.
 */
export async function cixyCompleteJson(input) {
  const result = await cixyComplete(input);
  return { ...result, json: parseModelJson(result.text) };
}

function prepare(input) {
  const messages = [];
  for (const message of input?.messages ?? []) {
    if (message?.role !== "user" && message?.role !== "assistant") continue;
    const content = typeof message.content === "string" ? message.content.trim() : "";
    if (!content) continue;
    messages.push({ role: message.role, content });
  }

  const last = messages[messages.length - 1];
  if (!last || last.role !== "user") {
    throw new CixyLlmError();
  }

  const system = typeof input.system === "string" ? input.system.trim() : "";
  const systemFree = typeof input.systemFree === "string" ? input.systemFree.trim() : "";
  const temperature = clampTemperature(input.temperature);
  return {
    ...(system ? { system } : {}),
    ...(systemFree ? { systemFree } : {}),
    messages,
    maxTokens: clampMaxTokens(input.maxTokens),
    ...(temperature === undefined ? {} : { temperature }),
  };
}

function providerView(input, free) {
  if (!free) return input;
  const system = input.systemFree?.trim() || input.system;
  return { ...input, ...(system ? { system } : {}) };
}

function clampMaxTokens(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_MAX_TOKENS;
  return Math.min(MAX_TOKENS_CAP, Math.max(1, Math.floor(value)));
}

function clampTemperature(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  if (value < 0 || value > 2) return undefined;
  return value;
}

function readyProviders(env, sensitive, anthropicModel) {
  const providers = [
    readyCloudflare(env),
    readyGemini(env),
    readyOpenRouter(env),
    readyGroq(env),
    readyAnthropic(env, anthropicModel),
  ].filter(Boolean);
  if (!sensitive) return providers;
  return providers.filter((provider) => provider.id === "anthropic");
}

function readyGemini(env) {
  const apiKey = readEnv(env, "GEMINI_API_KEY");
  if (!apiKey) return null;
  const model = modelId(readEnv(env, "GEMINI_MODEL"), CIXY_LLM_DEFAULT_MODELS.gemini, /^[A-Za-z0-9._-]{1,80}$/);
  return {
    id: "gemini",
    model,
    complete: async (input) => {
      const view = providerView(input, true);
      const { json } = await postJson(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
        { "x-goog-api-key": apiKey },
        {
          ...(view.system ? { system_instruction: { parts: [{ text: view.system }] } } : {}),
          contents: geminiContents(view.messages),
          generationConfig: {
            maxOutputTokens: view.maxTokens,
            ...(view.temperature === undefined ? {} : { temperature: view.temperature }),
          },
        },
        CIXY_LLM_TIMEOUT_MS.gemini,
      );
      return requireText(geminiText(json));
    },
  };
}

function readyCloudflare(env) {
  const accountId = readEnv(env, "CLOUDFLARE_AI_ACCOUNT_ID");
  const apiToken = readEnv(env, "CLOUDFLARE_AI_API_TOKEN");
  if (!accountId || !apiToken) return null;
  if (!/^[A-Za-z0-9]{16,64}$/.test(accountId)) return null;
  const model = modelId(
    readEnv(env, "CLOUDFLARE_AI_MODEL"),
    CIXY_LLM_DEFAULT_MODELS.cloudflare,
    /^@[A-Za-z0-9._/-]{1,120}$/,
  );
  return {
    id: "cloudflare",
    model,
    complete: async (input) => {
      const view = providerView(input, true);
      const { json, sample } = await postJson(
        `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${model}`,
        { authorization: `Bearer ${apiToken}` },
        {
          messages: openAiMessages(view.system, view.messages),
          max_tokens: view.maxTokens,
          ...(view.temperature === undefined ? {} : { temperature: view.temperature }),
        },
        CIXY_LLM_TIMEOUT_MS.cloudflare,
      );
      if (isRecord(json) && json.success === false) {
        throw new ProviderFailure(kindFrom(200, sample), 200);
      }
      return requireText(cloudflareText(json));
    },
  };
}

function readyOpenRouter(env) {
  const apiKey = readEnv(env, "OPENROUTER_API_KEY");
  if (!apiKey) return null;
  const model = modelId(
    readEnv(env, "OPENROUTER_MODEL"),
    CIXY_LLM_DEFAULT_MODELS.openrouter,
    /^[A-Za-z0-9._:@/-]{1,120}$/,
  );
  return {
    id: "openrouter",
    model,
    complete: (input) => openAiComplete(
      "https://openrouter.ai/api/v1/chat/completions",
      {
        authorization: `Bearer ${apiKey}`,
        "http-referer": "https://launchixis.vercel.app",
        "x-title": "Cixy",
      },
      model,
      providerView(input, true),
      CIXY_LLM_TIMEOUT_MS.openrouter,
    ),
  };
}

function readyGroq(env) {
  const apiKey = readEnv(env, "GROQ_API_KEY");
  if (!apiKey) return null;
  const model = modelId(readEnv(env, "GROQ_MODEL"), CIXY_LLM_DEFAULT_MODELS.groq, /^[A-Za-z0-9._-]{1,80}$/);
  return {
    id: "groq",
    model,
    complete: (input) => openAiComplete(
      "https://api.groq.com/openai/v1/chat/completions",
      { authorization: `Bearer ${apiKey}` },
      model,
      providerView(input, true),
      CIXY_LLM_TIMEOUT_MS.groq,
    ),
  };
}

function readyAnthropic(env, override) {
  const apiKey = readEnv(env, "ANTHROPIC_API_KEY");
  if (!apiKey) return null;
  const model = resolveCixyAnthropicModel(env, override);
  return {
    id: "anthropic",
    model,
    complete: async (input) => {
      const { json } = await postJson(
        "https://api.anthropic.com/v1/messages",
        {
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        {
          model,
          max_tokens: input.maxTokens,
          ...(input.temperature === undefined ? {} : { temperature: input.temperature }),
          ...(input.system ? { system: input.system } : {}),
          messages: input.messages.map((message) => ({
            role: message.role,
            content: message.content,
          })),
        },
        CIXY_LLM_TIMEOUT_MS.anthropic,
      );
      return requireText(anthropicText(json));
    },
  };
}

async function openAiComplete(url, headers, model, input, timeoutMs) {
  const { json } = await postJson(
    url,
    headers,
    {
      model,
      max_tokens: input.maxTokens,
      ...(input.temperature === undefined ? {} : { temperature: input.temperature }),
      messages: openAiMessages(input.system, input.messages),
    },
    timeoutMs,
  );
  return requireText(openAiText(json));
}

function openAiMessages(system, messages) {
  const out = [];
  if (system) out.push({ role: "system", content: system });
  for (const message of messages) out.push({ role: message.role, content: message.content });
  return out;
}

function geminiContents(messages) {
  const contents = [];
  for (const message of messages) {
    const role = message.role === "assistant" ? "model" : "user";
    const last = contents[contents.length - 1];
    if (last && last.role === role) {
      last.parts[0].text = `${last.parts[0].text}\n\n${message.content}`;
      continue;
    }
    contents.push({ role, parts: [{ text: message.content }] });
  }
  return contents;
}

async function postJson(url, headers, body, timeoutMs) {
  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new ProviderFailure(isTimeout(error) ? "timeout" : "network", 0);
  }

  const raw = await response.text();
  const sample = raw.slice(0, 800).toLowerCase();
  let json = null;
  if (raw) {
    try {
      json = JSON.parse(raw);
    } catch {
      json = null;
    }
  }

  if (!response.ok) {
    throw new ProviderFailure(kindFrom(response.status, sample), response.status);
  }
  return { json, sample };
}

function requireText(text) {
  if (!text) throw new ProviderFailure("empty", 200);
  return text;
}

const QUOTA_RE =
  /quota|billing|insufficient[_\s-]?credit|resource_exhausted|payment required|credit balance|out of credits|exceeded your current quota/;
const RATE_RE = /rate[\s_-]?limit|too many requests/;

function kindFrom(status, sample) {
  if (status === 429) return "rate_limit";
  if (status === 402 || QUOTA_RE.test(sample)) return "quota";
  if (RATE_RE.test(sample)) return "rate_limit";
  if (status === 401 || status === 403) return "auth";
  if (status === 408 || status >= 500) return "server";
  return "other";
}

function asFailure(error) {
  if (error instanceof ProviderFailure) return { kind: error.kind, status: error.status };
  if (isTimeout(error)) return { kind: "timeout", status: 0 };
  return { kind: "network", status: 0 };
}

function isTimeout(error) {
  const name = error && typeof error === "object" ? error.name : "";
  return name === "AbortError" || name === "TimeoutError";
}

function isBenched(id, now) {
  const until = benchedUntil.get(id);
  if (until === undefined) return false;
  if (until <= now) {
    benchedUntil.delete(id);
    return false;
  }
  return true;
}

function readEnv(env, name) {
  return clean(env?.[name]);
}

function clean(value) {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function modelId(override, fallback, pattern) {
  if (override && pattern.test(override)) return override;
  return fallback;
}

function logEvent(event) {
  console.info(JSON.stringify(event));
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function geminiText(payload) {
  if (!isRecord(payload) || !Array.isArray(payload.candidates)) return null;
  const first = payload.candidates[0];
  if (!isRecord(first) || !isRecord(first.content) || !Array.isArray(first.content.parts)) return null;
  const texts = [];
  for (const part of first.content.parts) {
    if (!isRecord(part) || part.thought === true) continue;
    if (typeof part.text === "string" && part.text.trim()) texts.push(part.text);
  }
  const joined = texts.join("").trim();
  return joined.length > 0 ? joined : null;
}

function openAiText(payload) {
  if (!isRecord(payload) || !Array.isArray(payload.choices)) return null;
  const first = payload.choices[0];
  if (!isRecord(first) || !isRecord(first.message)) return null;
  const content = first.message.content;
  if (typeof content === "string") {
    const text = content.trim();
    return text.length > 0 ? text : null;
  }
  if (!Array.isArray(content)) return null;
  const texts = [];
  for (const part of content) {
    if (isRecord(part) && typeof part.text === "string" && part.text.trim()) texts.push(part.text);
  }
  const joined = texts.join("").trim();
  return joined.length > 0 ? joined : null;
}

function anthropicText(payload) {
  if (!isRecord(payload) || !Array.isArray(payload.content)) return null;
  const texts = [];
  for (const block of payload.content) {
    if (!isRecord(block) || block.type !== "text") continue;
    if (typeof block.text === "string" && block.text.trim()) texts.push(block.text);
  }
  const joined = texts.join("").trim();
  return joined.length > 0 ? joined : null;
}

function cloudflareText(payload) {
  if (!isRecord(payload) || payload.success === false) return null;
  const result = payload.result;
  if (typeof result === "string") {
    const text = result.trim();
    return text.length > 0 ? text : null;
  }
  if (!isRecord(result)) return null;
  if (typeof result.response === "string" && result.response.trim()) return result.response.trim();
  return openAiText(result);
}
