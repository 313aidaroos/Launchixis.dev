import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanCixyMessage, isCixyHealthy } from "../lib/cixy.js";

test("Cixy message is trimmed and routed correctly", () => {
  const msg = cleanCixyMessage("  Hello Cixy  ");
  assert.equal(msg, "Hello Cixy");
});

test("Cixy rejects empty messages", () => {
  assert.equal(cleanCixyMessage("  "), "");
  assert.equal(cleanCixyMessage(""), "");
});

test("Cixy health check accepts any configured provider", () => {
  assert.equal(isCixyHealthy({ ANTHROPIC_API_KEY: "" }), false);
  assert.equal(isCixyHealthy({ ANTHROPIC_API_KEY: "sk-test-key" }), true);
  assert.equal(isCixyHealthy({ GEMINI_API_KEY: "test-gemini-key" }), true);
  assert.equal(isCixyHealthy({ CLOUDFLARE_AI_ACCOUNT_ID: "abc" }), false);
});

test("Cixy prompt and welcome have no religious content outside Halaxis (Awad lock 2026-10-04)", async () => {
  const { CIXY_SYSTEM_PROMPT, CIXY_FREE_SYSTEM_PROMPT } = await import("../lib/cixy.js");
  const { readFileSync } = await import("node:fs");
  const ui = readFileSync(new URL("../app/cixy.jsx", import.meta.url), "utf8");
  const banned = /salaam|salam|insha|alhamdulillah|bismillah|halal|haram|prayer|ramadan|hijri|\beid\b|muslim|scholar|riba|alcohol|pork|gambl/i;
  assert.doesNotMatch(CIXY_SYSTEM_PROMPT, banned);
  assert.doesNotMatch(CIXY_FREE_SYSTEM_PROMPT, banned);
  assert.doesNotMatch(ui, banned);
});
