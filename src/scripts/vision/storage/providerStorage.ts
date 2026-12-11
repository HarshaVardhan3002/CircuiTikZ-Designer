// src/scripts/vision/storage/providerStorage.ts
import type { ProviderConfig, ProviderId } from "../visionProvider"

const KEY_ACTIVE = "circuitvision.activeProvider"
const KEY_CONFIG_PREFIX = "circuitvision.providers."
const ENCRYPTED_SUFFIX = ".encrypted"
/** Marks a value encrypted with the AES-GCM key below. Older values without it were only base64. */
const FORMAT_V2 = "v2:"

/**
 * Provider configs (including API keys) are encrypted with AES-GCM before they go into
 * localStorage. The 256-bit key is random, created once per browser profile, and kept in
 * IndexedDB as a non-extractable CryptoKey: page scripts can use it to encrypt and decrypt, but
 * can never read its bytes. So a copy of localStorage (a backup, a synced profile, a debug dump)
 * no longer exposes the API keys in readable form.
 *
 * What this does not protect against: code running on this origin can still ask the browser to
 * decrypt, and anyone who controls the whole browser profile has both halves. There is no
 * client-side scheme that avoids that without asking the user for a passphrase.
 *
 * If Web Crypto or IndexedDB is unavailable (old browser, some private modes), configs are stored
 * as plain JSON under the unencrypted key, and a warning is logged. Nothing pretends otherwise.
 */

// ------------------------------------------------------------------------------------------ //
// Key storage
// ------------------------------------------------------------------------------------------ //

export interface KeyStore {
	get(): Promise<CryptoKey | undefined>
	set(key: CryptoKey): Promise<void>
}

const DB_NAME = "circuitikz-designer"
const DB_STORE = "keys"
const DB_KEY_ID = "provider-config-key"

function idbRequest<T>(req: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		req.onsuccess = () => resolve(req.result)
		req.onerror = () => reject(req.error)
	})
}

async function openKeyDb(): Promise<IDBDatabase> {
	const req = indexedDB.open(DB_NAME, 1)
	req.onupgradeneeded = () => {
		if (!req.result.objectStoreNames.contains(DB_STORE)) req.result.createObjectStore(DB_STORE)
	}
	return idbRequest(req)
}

const indexedDbKeyStore: KeyStore = {
	async get() {
		const db = await openKeyDb()
		try {
			return (await idbRequest(db.transaction(DB_STORE, "readonly").objectStore(DB_STORE).get(DB_KEY_ID))) as
				| CryptoKey
				| undefined
		} finally {
			db.close()
		}
	},
	async set(key) {
		const db = await openKeyDb()
		try {
			await idbRequest(db.transaction(DB_STORE, "readwrite").objectStore(DB_STORE).put(key, DB_KEY_ID))
		} finally {
			db.close()
		}
	},
}

let keyStore: KeyStore | null = typeof indexedDB !== "undefined" ? indexedDbKeyStore : null
let keyPromise: Promise<CryptoKey | null> | null = null

/** Tests (Node has Web Crypto but no IndexedDB) swap in an in-memory store. Pass null for "unavailable". */
export function __setKeyStoreForTests(store: KeyStore | null): void {
	keyStore = store
	keyPromise = null
}

function subtle(): SubtleCrypto | undefined {
	return globalThis.crypto?.subtle
}

/** The profile's AES-GCM key, created on first use. Null when encryption isn't available here. */
function getKey(): Promise<CryptoKey | null> {
	if (!keyPromise) {
		keyPromise = (async () => {
			const s = subtle()
			if (!s || !keyStore) return null
			try {
				const existing = await keyStore.get()
				if (existing) return existing
				const created = await s.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"])
				await keyStore.set(created)
				// Read back so two tabs racing to create a key end up using the same stored one.
				return (await keyStore.get()) ?? created
			} catch (err) {
				console.warn("Provider config encryption unavailable, storing configs unencrypted:", err)
				return null
			}
		})()
	}
	return keyPromise
}

function toBase64(bytes: Uint8Array): string {
	let bin = ""
	for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
	return btoa(bin)
}

function fromBase64(b64: string): Uint8Array {
	return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
}

async function encrypt(key: CryptoKey, text: string): Promise<string> {
	const iv = globalThis.crypto.getRandomValues(new Uint8Array(12))
	const ct = new Uint8Array(await subtle()!.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(text)))
	const combined = new Uint8Array(iv.length + ct.length)
	combined.set(iv)
	combined.set(ct, iv.length)
	return FORMAT_V2 + toBase64(combined)
}

async function decrypt(key: CryptoKey, stored: string): Promise<string> {
	const combined = fromBase64(stored.slice(FORMAT_V2.length))
	if (combined.length < 13) throw new Error("Encrypted provider config is too short")
	const plain = await subtle()!.decrypt({ name: "AES-GCM", iv: combined.slice(0, 12) }, key, combined.slice(12))
	return new TextDecoder().decode(plain)
}

function isValidConfig(c: unknown): c is ProviderConfig {
	return typeof (c as ProviderConfig)?.apiKey === "string" && typeof (c as ProviderConfig)?.model === "string"
}

// ------------------------------------------------------------------------------------------ //
// Public API
// ------------------------------------------------------------------------------------------ //

export function getActiveProviderId(): ProviderId | null {
	const v = localStorage.getItem(KEY_ACTIVE)
	return v && v.length > 0 ? (v as ProviderId) : null
}

export async function setActiveProviderId(id: ProviderId): Promise<void> {
	localStorage.setItem(KEY_ACTIVE, id)
}

export async function clearActiveProviderId(): Promise<void> {
	localStorage.removeItem(KEY_ACTIVE)
}

/**
 * Load a provider config. Reads, in order: the encrypted value; an older ".encrypted" value that
 * was only base64 (versions before this fix); a plain JSON value. Older formats are re-saved
 * encrypted. A value that can no longer be decrypted (for example after site data was partly
 * cleared) is removed, so the user is simply asked to enter the key again.
 */
export async function loadProviderConfig(id: ProviderId): Promise<ProviderConfig | null> {
	const key = KEY_CONFIG_PREFIX + id
	const encryptedKey = key + ENCRYPTED_SUFFIX

	const stored = localStorage.getItem(encryptedKey)
	if (stored) {
		try {
			let parsed: unknown
			if (stored.startsWith(FORMAT_V2)) {
				const cryptoKey = await getKey()
				if (!cryptoKey) throw new Error("No encryption key available to read this config")
				parsed = JSON.parse(await decrypt(cryptoKey, stored))
			} else {
				// Before this fix "encryption" always failed and fell back to base64.
				parsed = JSON.parse(new TextDecoder().decode(fromBase64(stored)))
			}
			if (isValidConfig(parsed)) {
				if (!stored.startsWith(FORMAT_V2)) await saveProviderConfig(parsed)
				return parsed
			}
		} catch (err) {
			console.warn("Couldn't read the saved provider config; please enter it again:", err)
		}
		localStorage.removeItem(encryptedKey)
	}

	const raw = localStorage.getItem(key)
	if (!raw) return null
	try {
		const parsed = JSON.parse(raw)
		if (!isValidConfig(parsed)) {
			localStorage.removeItem(key)
			return null
		}
		// Upgrade a plain config to encrypted storage when this browser supports it.
		if (await getKey()) await saveProviderConfig(parsed)
		return parsed
	} catch {
		// Corrupted JSON - wipe so the user sees a clean re-config UX.
		localStorage.removeItem(key)
		return null
	}
}

/**
 * Save a provider config, encrypted when Web Crypto and IndexedDB are available, otherwise as
 * plain JSON (with a console warning from getKey). Only one of the two forms is kept.
 */
export async function saveProviderConfig(c: ProviderConfig): Promise<void> {
	const key = KEY_CONFIG_PREFIX + c.providerId
	const encryptedKey = key + ENCRYPTED_SUFFIX
	const json = JSON.stringify(c)
	const cryptoKey = await getKey()
	if (cryptoKey) {
		localStorage.setItem(encryptedKey, await encrypt(cryptoKey, json))
		localStorage.removeItem(key)
	} else {
		localStorage.setItem(key, json)
		localStorage.removeItem(encryptedKey)
	}
}

export async function deleteProviderConfig(id: ProviderId): Promise<void> {
	const key = KEY_CONFIG_PREFIX + id
	localStorage.removeItem(key + ENCRYPTED_SUFFIX)
	localStorage.removeItem(key)
}
