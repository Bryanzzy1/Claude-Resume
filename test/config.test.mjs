// Tests for config normalization. normalizeConfig is pure, so no filesystem needed.
import assert from "node:assert";
import { normalizeConfig, DEFAULTS } from "../src/config.mjs";

// No input or non-objects -> defaults.
assert.strictEqual(normalizeConfig(undefined).chatsPerDir, DEFAULTS.chatsPerDir);
assert.strictEqual(normalizeConfig(null).chatsPerDir, DEFAULTS.chatsPerDir);
assert.strictEqual(normalizeConfig(42).chatsPerDir, DEFAULTS.chatsPerDir);
assert.strictEqual(normalizeConfig("nope").chatsPerDir, DEFAULTS.chatsPerDir);

// Valid override is taken.
assert.strictEqual(normalizeConfig({ chatsPerDir: 5 }).chatsPerDir, 5);

// Floors a fractional value.
assert.strictEqual(normalizeConfig({ chatsPerDir: 3.9 }).chatsPerDir, 3);

// Rejects below 1, NaN, and non-numeric -> default.
assert.strictEqual(normalizeConfig({ chatsPerDir: 0 }).chatsPerDir, DEFAULTS.chatsPerDir);
assert.strictEqual(normalizeConfig({ chatsPerDir: -2 }).chatsPerDir, DEFAULTS.chatsPerDir);
assert.strictEqual(normalizeConfig({ chatsPerDir: "x" }).chatsPerDir, DEFAULTS.chatsPerDir);

// Accepts a numeric string (Number() coerces).
assert.strictEqual(normalizeConfig({ chatsPerDir: "4" }).chatsPerDir, 4);

// Does not mutate DEFAULTS.
normalizeConfig({ chatsPerDir: 9 });
assert.strictEqual(DEFAULTS.chatsPerDir, 3, "DEFAULTS must stay unchanged");

console.log("OK: config normalization");
