// tests/vision/storage.test.mjs
import { fileURLToPath, pathToFileURL } from "node:url"
import path from "node:path"

// Provide a localStorage stub before importing the module under test.
const memory = new Map()
globalThis.localStorage = {
	getItem: (k) => (memory.has(k) ? memory.get(k) : null),
	setItem: (k, v) => memory.set(k, String(v)),
	removeItem: (k) => memory.delete(k),
	clear: () => memory.clear(),
}

const here = path.dirname(fileURLToPath(import.meta.url))
const root = pathToFileURL(path.resolve(here, "../../src/scripts")).href
const storage = await import(`${root}/vision/storage/providerStorage.ts`)

// Node has Web Crypto but no IndexedDB, so the encryption key lives in memory here.
function memoryKeyStore() {
	let key
	return { get: async () => key, set: async (k) => void (key = k) }
}

let passes = 0, failures = 0
const assert = (c, l, d) => { if (c) passes++; else { failures++; console.error(`  ✗ ${l}`); if (d) console.error("    " + d) } }

const ENC = "circuitvision.providers.anthropic.encrypted"
const PLAIN = "circuitvision.providers.anthropic"
const cfg = { providerId: "anthropic", apiKey: "sk-test-123", model: "claude-sonnet-4-6" }

export async function run() {
	console.log("\n=== vision: provider storage ===")

	memory.clear()
	storage.__setKeyStoreForTests(memoryKeyStore())

	// Empty state.
	assert(storage.getActiveProviderId() === null, "no active provider initially")

	await storage.setActiveProviderId("anthropic")
	assert(storage.getActiveProviderId() === "anthropic", "active provider round-trips")

	// Saving encrypts.
	await storage.saveProviderConfig(cfg)
	const stored = memory.get(ENC)
	assert(typeof stored === "string" && stored.startsWith("v2:"), "config is saved encrypted (v2 format)", stored)
	assert(!stored.includes("sk-test-123"), "API key is not in the stored text")
	assert(!stored.includes(btoa(JSON.stringify(cfg)).slice(0, 20)), "stored text is not just base64 of the JSON")
	assert(!memory.has(PLAIN), "no plain copy is kept")
	const got = await storage.loadProviderConfig("anthropic")
	assert(got?.apiKey === "sk-test-123", "config round-trips")
	assert(got?.model === "claude-sonnet-4-6", "model preserved")

	// Two saves of the same config differ (fresh IV each time).
	await storage.saveProviderConfig(cfg)
	assert(memory.get(ENC) !== stored, "each save uses a fresh IV")

	// Missing returns null.
	assert((await storage.loadProviderConfig("never-stored")) === null, "missing config returns null")

	// Old ".encrypted" values were only base64 (the old encryption always failed): read and upgrade.
	memory.clear()
	memory.set(ENC, btoa(JSON.stringify(cfg)))
	const legacy = await storage.loadProviderConfig("anthropic")
	assert(legacy?.apiKey === "sk-test-123", "legacy base64 value still loads")
	assert(memory.get(ENC)?.startsWith("v2:"), "legacy base64 value is upgraded to encrypted", memory.get(ENC))

	// Old plain JSON values: read and upgrade.
	memory.clear()
	memory.set(PLAIN, JSON.stringify(cfg))
	const plain = await storage.loadProviderConfig("anthropic")
	assert(plain?.apiKey === "sk-test-123", "plain JSON value still loads")
	assert(memory.get(ENC)?.startsWith("v2:") && !memory.has(PLAIN), "plain value is upgraded and removed")

	// A value encrypted with a key this profile no longer has is dropped, not crashed on.
	const foreign = memory.get(ENC)
	storage.__setKeyStoreForTests(memoryKeyStore())
	memory.set(ENC, foreign)
	const warnOnce = console.warn
	console.warn = () => {}
	const undecryptable = await storage.loadProviderConfig("anthropic")
	console.warn = warnOnce
	assert(undecryptable === null, "undecryptable value returns null")
	assert(!memory.has(ENC), "undecryptable value is removed")

	// Corruption returns null + clears the bad key (defensive).
	memory.set("circuitvision.providers.gemini", "{ not json")
	assert((await storage.loadProviderConfig("gemini")) === null, "corrupted JSON returns null")
	assert(!memory.has("circuitvision.providers.gemini"), "corrupted key is cleared")

	// Without a key store (no IndexedDB), configs are stored as plain JSON, honestly named.
	memory.clear()
	storage.__setKeyStoreForTests(null)
	const warn = console.warn
	console.warn = () => {}
	await storage.saveProviderConfig(cfg)
	const fallback = await storage.loadProviderConfig("anthropic")
	console.warn = warn
	assert(memory.get(PLAIN) === JSON.stringify(cfg) && !memory.has(ENC), "falls back to the plain key, not '.encrypted'")
	assert(fallback?.apiKey === "sk-test-123", "fallback config round-trips")

	// Delete removes both forms.
	memory.set(ENC, "v2:x")
	await storage.deleteProviderConfig("anthropic")
	assert(!memory.has(ENC) && !memory.has(PLAIN), "delete removes both forms")

	storage.__setKeyStoreForTests(memoryKeyStore())
	return { passes, failures }
}
