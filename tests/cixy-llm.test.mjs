import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, describe, test } from "node:test";
import { CIXY_SYSTEM_PROMPT, buildCixySystems, callCixyModel, cixyContextIsSensitive } from "../lib/cixy.js";
import {
  CIXY_LLM_BENCH_MS,
  CIXY_LLM_DEFAULT_MODELS,
  CIXY_LLM_ORDER,
  CIXY_LLM_ROUTE_MAX_SECONDS,
  CIXY_LLM_TIMEOUT_MS,
  CixyLlmError,
  cixyComplete,
  cixyCompleteJson,
  parseModelJson,
  resetCixyLlmBench,
  setCixyLlmClock,
  stripCodeFences,
} from "../lib/ai/cixy-llm.js";

const SECRET = "test-provider-key";
const ACCOUNT = "a".repeat(32);
const USER_TEXT = "plan the waitlist for this launch";
const original = {
  fetch: globalThis.fetch,
  info: console.info,
};

afterEach(() => {
  globalThis.fetch = original.fetch;
  console.info = original.info;
  resetCixyLlmBench();
});

function envFor(ids) {
  const env = {};
  if (ids.includes("cloudflare")) {
    env.CLOUDFLARE_AI_ACCOUNT_ID = ACCOUNT;
    env.CLOUDFLARE_AI_API_TOKEN = SECRET;
  }
  if (ids.includes("gemini")) env.GEMINI_API_KEY = SECRET;
  if (ids.includes("openrouter")) env.OPENROUTER_API_KEY = SECRET;
  if (ids.includes("groq")) env.GROQ_API_KEY = SECRET;
  if (ids.includes("anthropic")) env.ANTHROPIC_API_KEY = SECRET;
  return env;
}

function providerOf(url) {
  const value = String(url);
  if (value.includes("api.cloudflare.com")) return "cloudflare";
  if (value.includes("generativelanguage.googleapis.com")) return "gemini";
  if (value.includes("openrouter.ai")) return "openrouter";
  if (value.includes("api.groq.com")) return "groq";
  if (value.includes("api.anthropic.com")) return "anthropic";
  return "unknown";
}

function successBody(provider, text) {
  if (provider === "gemini") return { candidates: [{ content: { parts: [{ text }] } }] };
  if (provider === "anthropic") return { content: [{ type: "text", text }] };
  if (provider === "cloudflare") return { success: true, result: { response: text } };
  return { choices: [{ message: { content: text } }] };
}

function scriptedFetch(scripts) {
  const urls = [];
  const inits = [];
  const queues = Object.fromEntries(Object.entries(scripts).map(([id, steps]) => [id, [...steps]]));
  globalThis.fetch = async (url, init) => {
    urls.push(String(url));
    inits.push(init);
    const id = providerOf(url);
    const next = queues[id]?.shift();
    if (!next) throw new Error(`no scripted response for ${id}`);
    if (next === "timeout") {
      const error = new Error("timed out");
      error.name = "TimeoutError";
      throw error;
    }
    const status = next.status ?? 200;
    const body = next.body ?? successBody(id, next.text);
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
  return { urls, inits };
}

const ask = {
  system: "You are Cixy.",
  messages: [{ role: "user", content: USER_TEXT }],
  maxTokens: 256,
};

describe("cixy text provider chain", { concurrency: false }, () => {

test("tries Cloudflare first, then Gemini, and stops at the first success", async () => {
  assert.deepEqual(CIXY_LLM_ORDER, ["cloudflare", "gemini", "openrouter", "groq", "anthropic"]);
  assert.equal(CIXY_LLM_TIMEOUT_MS.cloudflare, 15_000);
  assert.equal(CIXY_LLM_TIMEOUT_MS.gemini, 15_000);
  assert.equal(CIXY_LLM_DEFAULT_MODELS.gemini, "gemini-2.5-flash-lite");
  assert.equal(CIXY_LLM_DEFAULT_MODELS.openrouter, "google/gemma-4-31b-it:free");
  assert.equal(CIXY_LLM_BENCH_MS, 60_000);
  const budget = CIXY_LLM_ORDER.reduce((sum, id) => sum + CIXY_LLM_TIMEOUT_MS[id], 0);
  assert.ok(budget <= CIXY_LLM_ROUTE_MAX_SECONDS * 1000);

  const seen = scriptedFetch({
    cloudflare: [{ text: "from cloudflare" }],
    gemini: [{ text: "from gemini" }],
    openrouter: [{ text: "from openrouter" }],
    groq: [{ text: "from groq" }],
    anthropic: [{ text: "from anthropic" }],
  });
  const result = await cixyComplete({ ...ask, env: envFor(CIXY_LLM_ORDER) });
  assert.deepEqual(result, {
    text: "from cloudflare",
    provider: "cloudflare",
    model: CIXY_LLM_DEFAULT_MODELS.cloudflare,
  });
  assert.deepEqual(seen.urls.map(providerOf), ["cloudflare"]);
  assert.equal(seen.urls[0].includes(SECRET), false);
  const headers = new Headers(seen.inits[0].headers);
  assert.equal(headers.get("authorization"), `Bearer ${SECRET}`);
  assert.ok(seen.inits[0].signal instanceof AbortSignal);
  const body = JSON.parse(String(seen.inits[0].body));
  assert.equal(body.messages[0].content, "You are Cixy.");
  assert.equal(body.max_tokens, 256);
});

test("skips providers whose env vars are missing, including Groq", async () => {
  const seen = scriptedFetch({
    openrouter: [{ status: 500, body: { error: "down" } }],
    anthropic: [{ text: "from anthropic" }],
  });
  const result = await cixyComplete({
    ...ask,
    env: envFor(["openrouter", "anthropic"]),
  });
  assert.equal(result.provider, "anthropic");
  assert.equal(result.model, "claude-sonnet-5");
  assert.deepEqual(seen.urls.map(providerOf), ["openrouter", "anthropic"]);
  const body = JSON.parse(String(seen.inits[1].body));
  assert.equal(body.model, "claude-sonnet-5");
  assert.equal(body.temperature, undefined);
  const headers = new Headers(seen.inits[1].headers);
  assert.equal(headers.get("anthropic-version"), "2023-06-01");
  assert.equal(headers.get("x-api-key"), SECRET);
});

test("falls through a low credit balance and a 429, and benches both for 60 seconds", async () => {
  let now = 1_000_000;
  setCixyLlmClock(() => now);
  const seen = scriptedFetch({
    cloudflare: [{ status: 429, body: { error: "rate limit" } }, { text: "from cloudflare" }],
    gemini: [{ status: 400, body: { error: { message: "Your credit balance is too low to access the Anthropic API." } } }],
    openrouter: [{ text: "from openrouter" }, { text: "from openrouter" }],
  });
  const env = envFor(["cloudflare", "gemini", "openrouter"]);

  const first = await cixyComplete({ ...ask, env });
  assert.equal(first.provider, "openrouter");
  assert.equal(first.model, CIXY_LLM_DEFAULT_MODELS.openrouter);
  assert.deepEqual(seen.urls.map(providerOf), ["cloudflare", "gemini", "openrouter"]);

  seen.urls.length = 0;
  now = 1_000_000 + 30_000;
  const second = await cixyComplete({ ...ask, env });
  assert.equal(second.provider, "openrouter");
  assert.deepEqual(seen.urls.map(providerOf), ["openrouter"]);

  seen.urls.length = 0;
  now = 1_000_000 + CIXY_LLM_BENCH_MS + 1;
  const third = await cixyComplete({ ...ask, env });
  assert.equal(third.provider, "cloudflare");
  assert.equal(seen.urls.map(providerOf)[0], "cloudflare");
});

test("does not bench a timeout or a plain 500, and still tries when every provider is benched", async () => {
  let now = 5_000;
  setCixyLlmClock(() => now);
  const seen = scriptedFetch({
    cloudflare: ["timeout", { status: 500, body: { error: "down" } }, { text: "from cloudflare" }],
    gemini: [{ text: "from gemini" }, { text: "from gemini again" }],
  });
  const env = envFor(["cloudflare", "gemini"]);

  const first = await cixyComplete({ ...ask, env });
  assert.equal(first.provider, "gemini");
  assert.deepEqual(seen.urls.map(providerOf), ["cloudflare", "gemini"]);

  seen.urls.length = 0;
  now = 5_000 + 1_000;
  const during = await cixyComplete({ ...ask, env });
  assert.equal(during.provider, "gemini");
  assert.deepEqual(seen.urls.map(providerOf), ["cloudflare", "gemini"]);

  let logs = [];
  console.info = (...args) => {
    logs.push(args.map(String).join(" "));
  };
  now = 9_000;
  const blocked = scriptedFetch({
    cloudflare: [{ status: 429, body: { error: "rate limit" } }, { text: "from cloudflare" }],
    gemini: [{ status: 429, body: { error: "too many requests" } }],
    anthropic: [{ status: 400, body: { error: { message: "Your credit balance is too low" } } }],
  });
  const billed = envFor(["cloudflare", "gemini", "anthropic"]);
  await assert.rejects(() => cixyComplete({ ...ask, env: billed }), (error) => error instanceof CixyLlmError);
  blocked.urls.length = 0;
  now = 9_000 + 1_000;
  const forced = await cixyComplete({ ...ask, env: billed });
  assert.equal(forced.provider, "cloudflare");
  assert.equal(blocked.urls.map(providerOf)[0], "cloudflare");
  assert.equal(logs.join("\n").includes(SECRET), false);
  assert.equal(logs.join("\n").includes(USER_TEXT), false);
});

test("keeps wallet, bank, card, and trading data on Anthropic", async () => {
  const sensitive = [
    "my card number is 4242 4242 4242 4242",
    "routing number 021000021 and account number 123456789",
    "wallet balance is $40",
    "the trading account is at the brokerage",
    "seed phrase abandon abandon abandon",
  ];
  const seen = scriptedFetch({
    cloudflare: [{ text: "from cloudflare" }],
    gemini: [{ text: "from gemini" }],
    anthropic: sensitive.map(() => ({ text: "from anthropic" })),
  });
  const env = envFor(["cloudflare", "gemini", "anthropic"]);
  for (const content of sensitive) {
    seen.urls.length = 0;
    const result = await cixyComplete({
      ...ask,
      env,
      sensitive: true,
      messages: [{ role: "user", content }],
    });
    assert.equal(result.provider, "anthropic");
    assert.deepEqual(seen.urls.map(providerOf), ["anthropic"]);
  }

  seen.urls.length = 0;
  const ordinary = await cixyComplete({
    ...ask,
    env,
    messages: [{ role: "user", content: "should I take card or Ixis for the checklist" }],
  });
  assert.equal(ordinary.provider, "cloudflare");
  assert.equal(cixyContextIsSensitive("should I take card or Ixis for the checklist", {}), false);
  assert.equal(cixyContextIsSensitive("my card number is 4242424242424242", {}), true);
  assert.equal(cixyContextIsSensitive("hello", { launch: { notes: "trading account 998877" } }), true);
});

test("free models get the short prompt only when the full prompt is very long", async () => {
  const short = buildCixySystems({});
  assert.equal(short.systemFree, undefined);
  assert.match(short.system, /Customers choose card or Ixis/);
  assert.equal(short.system.startsWith(CIXY_SYSTEM_PROMPT), true);

  const tail = "UNIQUE_TAIL_TOKEN";
  const notes = `${"n".repeat(8000)}${tail}`;
  const long = buildCixySystems({ launch: { name: "Example", notes } });
  assert.ok(long.system.length > 4500);
  assert.ok(long.systemFree.length < long.system.length);
  assert.match(long.systemFree, /one shared native AI/);
  assert.equal(long.systemFree.includes(tail), false);
  assert.equal(long.system.includes(tail), true);

  const seen = scriptedFetch({
    cloudflare: [{ text: "from cloudflare" }, { status: 500, body: { error: "down" } }],
    anthropic: [{ text: "from anthropic" }],
  });
  const env = { ...envFor(["cloudflare", "anthropic"]), AI_MODEL: "claude-sonnet-5", ANTHROPIC_MODEL: "other-model" };
  const first = await callCixyModel("Help me sequence this launch", env, { launch: { name: "Example", notes } });
  assert.equal(first.ok, true);
  assert.equal(first.text, "from cloudflare");
  const freeBody = JSON.parse(String(seen.inits[0].body));
  assert.equal(freeBody.messages[0].content, long.systemFree);

  const second = await callCixyModel("Help me sequence this launch", env, { launch: { name: "Example", notes } });
  assert.equal(second.text, "from anthropic");
  const anthropicBody = JSON.parse(String(seen.inits[2].body));
  assert.equal(anthropicBody.system, long.system);
  assert.equal(anthropicBody.model, "claude-sonnet-5");
  assert.equal(anthropicBody.system.includes(tail), true);
});

test("strips code fences and validates JSON output", async () => {
  assert.equal(stripCodeFences("```json\n{\"ok\":true}\n```"), "{\"ok\":true}");
  assert.deepEqual(parseModelJson("```json\n{\"ok\":true}\n```"), { ok: true });
  assert.throws(() => parseModelJson("not json"), CixyLlmError);
  assert.throws(() => parseModelJson("```\n\"just a string\"\n```"), CixyLlmError);

  scriptedFetch({
    gemini: [{ text: "```json\n{\"step\":\"waitlist\"}\n```" }],
  });
  const result = await cixyCompleteJson({
    ...ask,
    env: envFor(["gemini"]),
  });
  assert.equal(result.provider, "gemini");
  assert.deepEqual(result.json, { step: "waitlist" });
});

test("the Cixy route allows the full provider chain", () => {
  const route = readFileSync(new URL("../app/api/cixy/route.js", import.meta.url), "utf8");
  assert.match(route, /export const maxDuration = 60/);
  assert.ok(60 >= CIXY_LLM_ROUTE_MAX_SECONDS);
});

test("a sensitive turn is not sent to a free provider when Anthropic is missing", async () => {
  const seen = scriptedFetch({ cloudflare: [{ text: "should not be used" }] });
  const result = await callCixyModel("wallet balance is 500", envFor(["cloudflare"]));
  assert.equal(result.ok, false);
  assert.equal(result.code, "cixy_unavailable");
  assert.equal(seen.urls.length, 0);
  assert.equal(result.error.toLowerCase().includes("credit"), false);
});

});
