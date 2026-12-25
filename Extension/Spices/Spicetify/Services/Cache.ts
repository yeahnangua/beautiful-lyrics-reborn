// Spicetify Services
import { IsDevelopment } from "./Session.ts"

// Configuration Types
export type ExpirationSettings = {
	Duration: number;
	Unit: ("Minutes" | "Days" | "Weeks" | "Months");
}

// Instant Store Types
type InstantStoreItems = Record<string, unknown>
type InstantStore = {
	Version: number;
	Items: InstantStoreItems;
}

// Expire Store Types
type ExpireItem<C> = {
	ExpiresAt: number;
	CacheVersion: number;

	Content: C;
}

// Instant Store
type InstantStoreInterface<Items> = {
	Items: Items;
	SaveChanges: () => void;
}

const RetrievedInstantStores: Set<string> = new Set()
export const GetInstantStore = <InstantStoreTemplate extends InstantStoreItems>(
	storeName: string, version: number,
	template: InstantStoreTemplate,
	forceNewData?: true
): Readonly<InstantStoreInterface<InstantStoreTemplate>> => {
	// Make sure we can't get the same store twice
	if (RetrievedInstantStores.has(storeName)) {
		throw new Error(`Can't retrieve InstantStore (${storeName}) twice.`)
	}
	RetrievedInstantStores.add(storeName)

	// Defaults also provide an in-memory store when persistence is unavailable.
	const isRecord = (value: unknown): value is InstantStoreItems => (
		typeof value === "object" && value !== null && !Array.isArray(value)
	)
	let store: InstantStore = { Version: version, Items: structuredClone(template) }
	if ((IsDevelopment === false) || (forceNewData === undefined)) {
		try {
			const serialized = localStorage.getItem(storeName)
			const parsed: unknown = serialized === null ? undefined : JSON.parse(serialized)
			if (isRecord(parsed) && parsed.Version === version && isRecord(parsed.Items)) {
				store = { Version: version, Items: parsed.Items }
			}
		} catch { /* Corrupt JSON or blocked storage must not prevent startup. */ }
	}
	// Repair only invalid template fields, retaining valid preferences and per-song maps.
	const checks: [InstantStoreItems, InstantStoreItems][] = [[store.Items, template]]
	while (checks.length > 0) {
		const [saved, defaults] = checks.pop()!
		for (const [key, fallback] of Object.entries(defaults)) {
			const value = Object.hasOwn(saved, key) ? saved[key] : undefined
			const valid = fallback === null ? value === null
				: Array.isArray(fallback) ? Array.isArray(value)
				: isRecord(fallback) ? isRecord(value)
				: typeof value === typeof fallback && (typeof value !== "number" || Number.isFinite(value))
			if (!valid) saved[key] = structuredClone(fallback)
			else if (isRecord(fallback) && isRecord(value)) checks.push([value, fallback])
		}
	}

	// Finally, return our public interface
	return Object.freeze(
		{
			Items: store.Items as InstantStoreTemplate,
			SaveChanges: () => {
				try { localStorage.setItem(storeName, JSON.stringify(store)) }
				catch { /* Keep edits usable in memory when storage is blocked or full. */ }
			}
		}
	)
}

// Dynamic Store
export const GetDynamicStoreItem = <I>(storeName: string, itemName: string): (I | undefined) => (
	(localStorage.getItem(`${storeName}:${itemName}`) as unknown as I)
	?? undefined
)
export const SetDynamicStoreItem = (storeName: string, itemName: string, content: string): void => (
	localStorage.setItem(`${storeName}:${itemName}`, content)
)

// Expire Store
type ExpireStoreInterface<ItemType> = {
	GetItem: (itemName: string) => Promise<ItemType | undefined>;
	SetItem: (itemName: string, content: ItemType, expirationOverride?: ExpirationSettings) => Promise<ItemType>;
	Clear: () => Promise<boolean>;
	DeleteItem: (itemName: string) => Promise<boolean>;
}

const RetrievedExpireStores: Set<string> = new Set()
const SweepIntervalMs = 24 * 60 * 60 * 1000
export const GetExpireStore = <ItemType>(
	storeName: string, version: number,
	itemExpirationSettings: ExpirationSettings,
	forceNewData?: true
): Readonly<ExpireStoreInterface<ItemType>> => {
	// Make sure we can't get the same store twice
	if (RetrievedExpireStores.has(storeName)) {
		throw new Error(`Can't retrieve ExpireStore (${storeName}) twice.`)
	}
	RetrievedExpireStores.add(storeName)

	// A sweep and a foreground read can share the same response. A later write
	// invalidates that read before it can delete a newly refreshed entry.
	const pendingReads = new Map<string, Promise<ItemType | undefined>>()
	const readItem = (cache: Cache, key: Request | string) => {
		const path = typeof key === "string" ? key : new URL(key.url).pathname
		const pending = pendingReads.get(path)
		if (pending) return pending
		const read = cache.match(key).then(async response => {
			if (!response) return undefined
			const item: ExpireItem<ItemType> | undefined = await response.json().catch(() => undefined)
			if (pendingReads.get(path) !== read) return undefined
			if (item && item.CacheVersion === version && Number.isFinite(item.ExpiresAt) && item.ExpiresAt > Date.now()) {
				return item.Content
			}
			await cache.delete(key)
			return undefined
		}).finally(() => {
			if (pendingReads.get(path) === read) pendingReads.delete(path)
		})
		pendingReads.set(path, read)
		return read
	}

	// Each read checks expiry independently. Only repeat a full scan after a day or a schema change.
	void (async () => {
		const marker = `BeautifulLyrics/CacheSweep/${storeName}/${version}`
		try {
			const lastSweep = Number(localStorage.getItem(marker))
			const elapsed = Date.now() - lastSweep
			if (lastSweep > 0 && elapsed >= 0 && elapsed < SweepIntervalMs) return
		} catch { /* Restricted storage still permits a best-effort sweep. */ }

		const cache = await caches.open(storeName)
		const keys = await cache.keys()
		for (let i = 0; i < keys.length; i += 32) {
			await Promise.all(keys.slice(i, i + 32).map(key => readItem(cache, key)))
			if (i + 32 < keys.length) await new Promise(resolve => setTimeout(resolve, 0))
		}
		localStorage.setItem(marker, String(Date.now()))
	})().catch(() => {})

	// Return our public interface
	return Object.freeze(
		{
			Clear: () => {
				pendingReads.clear()
				return caches.delete(storeName)
			},
			DeleteItem: async (itemName: string) => {
				const cache = await caches.open(storeName)
				pendingReads.delete('/' + itemName)
				return cache.delete('/' + itemName)
			},
			GetItem: (itemName: string) => {
				if (IsDevelopment && forceNewData) return Promise.resolve(undefined)
				return caches.open(storeName).then(cache => readItem(cache, '/' + itemName)).catch(() => undefined)
			},
			SetItem: (itemName: string, content: ItemType, expirationOverride?: ExpirationSettings) => {
				// Determine when we expire
				const expirationSettings = (expirationOverride ?? itemExpirationSettings)
				const expireAtDate = new Date()
				if (expirationSettings.Unit == "Minutes") {
					expireAtDate.setTime(expireAtDate.getTime() + (expirationSettings.Duration * 60_000))
				} else {
					expireAtDate.setHours(0, 0, 0, 0)
					if (expirationSettings.Unit == "Days") {
						expireAtDate.setDate(expireAtDate.getDate() + expirationSettings.Duration)
					} else if (expirationSettings.Unit == "Weeks") {
						expireAtDate.setDate(expireAtDate.getDate() + (expirationSettings.Duration * 7))
					} else {
						const day = expireAtDate.getDate()
						expireAtDate.setDate(1)
						expireAtDate.setMonth(expireAtDate.getMonth() + expirationSettings.Duration)
						expireAtDate.setDate(Math.min(day, new Date(expireAtDate.getFullYear(), expireAtDate.getMonth() + 1, 0).getDate()))
					}
				}
				const expireAt = expireAtDate.getTime()
	
				// Create our expire-item
				const expireItem: ExpireItem<ItemType> = {
					ExpiresAt: expireAt,
					CacheVersion: version,
	
					Content: content
				}
	
				// Store ourselves
				return caches.open(storeName).then(cache => {
					pendingReads.delete('/' + itemName)
					return cache.put('/' + itemName, Response.json(expireItem))
				}).catch(error => console.warn("Could not update cache", storeName, itemName, error))
					.then(() => content)
			}
		}
	)
}
