import { randomUUID } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import { uptime } from "node:os";
import { basename, join } from "node:path";
import { withRetry } from "./fs-retry.js";
import { logWarn } from "./logger.js";
import {
	buildQuotaEmailFallbackState,
	hasSafeQuotaEmailFallback,
	hasUniqueQuotaAccountId,
	normalizeQuotaAccountId,
	normalizeQuotaEmail,
	type QuotaCacheAccountRef,
} from "./quota-readiness.js";
import { getCodexMultiAuthDir } from "./runtime-paths.js";
import { tempPathFor } from "./temp-path.js";
import { isRecord } from "./utils.js";

export interface QuotaCacheWindow {
	usedPercent?: number;
	windowMinutes?: number;
	resetAtMs?: number;
}

export interface QuotaCacheEntry {
	updatedAt: number;
	status: number;
	model: string;
	planType?: string;
	primary: QuotaCacheWindow;
	secondary: QuotaCacheWindow;
}

export interface QuotaCacheData {
	byAccountId: Record<string, QuotaCacheEntry>;
	byEmail: Record<string, QuotaCacheEntry>;
	deletedAtByAccountId?: Record<string, number>;
	deletedAtByEmail?: Record<string, number>;
}

interface QuotaCacheFile {
	version: 1;
	byAccountId: Record<string, QuotaCacheEntry>;
	byEmail: Record<string, QuotaCacheEntry>;
	deletedAtByAccountId?: Record<string, number>;
	deletedAtByEmail?: Record<string, number>;
}

const QUOTA_CACHE_PATH = join(getCodexMultiAuthDir(), "quota-cache.json");
const QUOTA_CACHE_LABEL = basename(QUOTA_CACHE_PATH);
const QUOTA_CACHE_LOCK_PATH = `${QUOTA_CACHE_PATH}.lock`;
const QUOTA_CACHE_LOCK_STALE_MS = 10_000;
const QUOTA_CACHE_LOCK_WAIT_MS = 2_000;
const BOOT_TIME_SKEW_MS = 5_000;
let quotaCacheWriteQueue: Promise<void> = Promise.resolve();

function sleep(delayMs: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, delayMs));
}

async function withQuotaCacheFileLock<T>(fn: () => Promise<T>): Promise<T> {
	const owner = `${process.pid}:${randomUUID()}`;
	const deadline = Date.now() + QUOTA_CACHE_LOCK_WAIT_MS;
	await fs.mkdir(getCodexMultiAuthDir(), { recursive: true, mode: 0o700 });
	for (;;) {
		try {
			const handle = await fs.open(QUOTA_CACHE_LOCK_PATH, "wx", 0o600);
			await handle.writeFile(`${owner}\n`, "utf8");
			await handle.close();
			break;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "EEXIST") throw error;
			try {
				const [contents, stats] = await Promise.all([
					fs.readFile(QUOTA_CACHE_LOCK_PATH, "utf8"),
					fs.stat(QUOTA_CACHE_LOCK_PATH),
				]);
				const pid = Number(contents.trim().split(":", 1)[0]);
				let ownerAlive = false;
				if (Number.isSafeInteger(pid) && pid > 0) {
					try {
						process.kill(pid, 0);
						ownerAlive = true;
					} catch (probeError) {
						ownerAlive =
							(probeError as NodeJS.ErrnoException).code === "EPERM";
					}
				}
				const malformedOwner = !Number.isSafeInteger(pid) || pid <= 0;
				const predatesCurrentBoot =
					stats.mtimeMs < Date.now() - uptime() * 1_000 - BOOT_TIME_SKEW_MS;
				const stale = predatesCurrentBoot
					? true
					: ownerAlive
						? false
						: malformedOwner
							? Date.now() - stats.mtimeMs > QUOTA_CACHE_LOCK_STALE_MS
							: true;
				if (stale) {
					const retiredPath = `${QUOTA_CACHE_LOCK_PATH}.stale-${randomUUID()}`;
					try {
						await fs.rename(QUOTA_CACHE_LOCK_PATH, retiredPath);
						const retiredOwner = await fs.readFile(retiredPath, "utf8");
						if (retiredOwner === contents) {
							await fs.rm(retiredPath, { force: true });
						} else {
							try {
								await fs.link(retiredPath, QUOTA_CACHE_LOCK_PATH);
								await fs.rm(retiredPath, { force: true });
							} catch (restoreError) {
								if (
									(restoreError as NodeJS.ErrnoException).code !== "EEXIST"
								) {
									throw restoreError;
								}
								// Keep the displaced owner for diagnosis; never replace the
								// canonical lock that a third contender now owns.
							}
						}
					} catch (retireError) {
						if ((retireError as NodeJS.ErrnoException).code !== "ENOENT") {
							throw retireError;
						}
					}
					continue;
				}
			} catch (statError) {
				if ((statError as NodeJS.ErrnoException).code === "ENOENT") continue;
			}
			if (Date.now() >= deadline) {
				throw new Error(`Timed out acquiring ${QUOTA_CACHE_LABEL} lock`);
			}
			await sleep(20);
		}
	}
	try {
		return await fn();
	} finally {
		try {
			const currentOwner = await fs.readFile(QUOTA_CACHE_LOCK_PATH, "utf8");
			if (currentOwner.trim() === owner) {
				await fs.rm(QUOTA_CACHE_LOCK_PATH, { force: true });
			}
		} catch {
			// Best effort: a stale-lock contender may already have retired it.
		}
	}
}

/**
 * Normalizes an unknown value to a finite number.
 *
 * @param value - The value to normalize
 * @returns The input as a finite number, or `undefined` if the value is not a finite number
 */
function normalizeNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value)
		? value
		: undefined;
}

/**
 * Produce a normalized QuotaCacheWindow from an arbitrary value.
 *
 * @param value - The raw input to normalize; if not an object, an empty window is returned.
 * @returns A QuotaCacheWindow whose `usedPercent`, `windowMinutes`, and `resetAtMs` are finite numbers or `undefined` when missing/invalid.
 */
function normalizeWindow(value: unknown): QuotaCacheWindow {
	if (!isRecord(value)) return {};
	return {
		usedPercent: normalizeNumber(value.usedPercent),
		windowMinutes: normalizeNumber(value.windowMinutes),
		resetAtMs: normalizeNumber(value.resetAtMs),
	};
}

/**
 * Normalize and validate a raw parsed value into a quota cache entry.
 *
 * Produces a QuotaCacheEntry with a trimmed `model`, optional `planType`, and normalized
 * `primary`/`secondary` windows when `updatedAt`, `status`, and `model` are present and valid;
 * returns `null` for any invalid input. This helper is pure (no I/O), safe to call concurrently,
 * and platform-agnostic (works with data read from files on Windows or POSIX). It does not perform
 * token redaction — callers must redact sensitive fields before persisting or logging.
 *
 * @param value - The arbitrary input (typically parsed JSON) to validate and normalize
 * @returns A normalized `QuotaCacheEntry` if validation succeeds, `null` otherwise
 */
function normalizeEntry(value: unknown): QuotaCacheEntry | null {
	if (!isRecord(value)) return null;
	const updatedAt = normalizeNumber(value.updatedAt);
	const status = normalizeNumber(value.status);
	const model = typeof value.model === "string" ? value.model : "";
	if (
		typeof updatedAt !== "number" ||
		typeof status !== "number" ||
		model.trim().length === 0
	) {
		return null;
	}

	return {
		updatedAt,
		status,
		model: model.trim(),
		planType: typeof value.planType === "string" ? value.planType : undefined,
		primary: normalizeWindow(value.primary),
		secondary: normalizeWindow(value.secondary),
	};
}

/**
 * Convert a raw parsed value into a map of validated quota cache entries.
 *
 * @param value - Parsed JSON value (typically an object) containing raw entries keyed by identifier; non-objects, empty keys, or invalid entries are ignored.
 * @returns A record mapping valid string keys to normalized `QuotaCacheEntry` objects; malformed entries are omitted.
 *
 * Note: This function is pure and performs no filesystem I/O. Callers are responsible for any filesystem concurrency or Windows-specific behavior when loading/saving the on-disk cache, and for redacting any sensitive tokens before logging or persisting.
 */
function normalizeEntryMap(value: unknown): Record<string, QuotaCacheEntry> {
	if (!isRecord(value)) return {};
	const entries: Record<string, QuotaCacheEntry> = {};
	for (const [key, raw] of Object.entries(value)) {
		if (typeof key !== "string" || key.trim().length === 0) continue;
		const normalized = normalizeEntry(raw);
		if (!normalized) continue;
		entries[key] = normalized;
	}
	return entries;
}

function normalizeTombstoneMap(value: unknown): Record<string, number> {
	if (!isRecord(value)) return {};
	const entries: Record<string, number> = {};
	for (const [key, raw] of Object.entries(value)) {
		if (key.trim().length === 0) continue;
		const timestamp = normalizeNumber(raw);
		if (timestamp !== undefined) entries[key] = timestamp;
	}
	return entries;
}

function readCacheFileWithRetry(path: string): Promise<string> {
	// Retries the shared FILE_RETRY_CODES taxonomy (lib/fs-retry.ts) so a
	// transient Windows lock (AV/indexer/concurrent reader) on the quota cache
	// is retried consistently with every other fs path, not just EBUSY/EPERM.
	return withRetry(() => fs.readFile(path, "utf8"), {
		maxAttempts: 5,
		backoffMs: (attempt) => 10 * 2 ** (attempt - 1),
	});
}

/**
 * Get the absolute filesystem path to the quota-cache.json file.
 *
 * The resolved path points to quota-cache.json inside the Codex multi-auth directory.
 * Callers must observe normal filesystem concurrency semantics (no internal locking is provided),
 * and handle platform-specific path behavior (for example, on Windows the file may reside under %APPDATA%).
 * The file can contain sensitive values; redact tokens or secrets before logging or exposing its contents.
 *
 * @returns The absolute path to the quota-cache.json file
 */
export function getQuotaCachePath(): string {
	return QUOTA_CACHE_PATH;
}

/**
 * Loads and returns the normalized quota cache from disk.
 *
 * Reads the JSON cache at the configured quota-cache path, validates and normalizes entries,
 * and returns maps keyed by account ID and email. If the file is missing, invalid, or an I/O
 * error occurs, returns empty maps and logs a warning.
 *
 * Notes:
 * - Concurrency: callers should expect concurrent readers and writers; the function performs
 *   a best-effort read and does not perform file locking.
 * - Windows: uses standard UTF-8 file reads; caller should ensure the quota-cache path is
 *   compatible with Windows path semantics when used on that platform.
 * - Redaction: callers should avoid logging or exposing the file contents; any tokens or
 *   sensitive identifiers contained in the cache should be redacted before external reporting.
 *
 * @returns The quota cache as `{ byAccountId, byEmail }` with normalized entries; each map
 *          will be empty if the on-disk file is absent, malformed, or could not be read.
 */
export async function loadQuotaCache(): Promise<QuotaCacheData> {
	if (!existsSync(QUOTA_CACHE_PATH)) {
		return { byAccountId: {}, byEmail: {} };
	}

	try {
		const content = await readCacheFileWithRetry(QUOTA_CACHE_PATH);
		const parsed = JSON.parse(content) as unknown;
		if (!isRecord(parsed)) {
			return { byAccountId: {}, byEmail: {} };
		}
		if (parsed.version !== 1) {
			logWarn(
				`Quota cache rejected due to version mismatch: ${String(parsed.version)}`,
			);
			return { byAccountId: {}, byEmail: {} };
		}

		const deletedAtByAccountId = normalizeTombstoneMap(
			parsed.deletedAtByAccountId,
		);
		const deletedAtByEmail = normalizeTombstoneMap(parsed.deletedAtByEmail);
		return {
			byAccountId: normalizeEntryMap(parsed.byAccountId),
			byEmail: normalizeEntryMap(parsed.byEmail),
			...(Object.keys(deletedAtByAccountId).length > 0
				? { deletedAtByAccountId }
				: {}),
			...(Object.keys(deletedAtByEmail).length > 0 ? { deletedAtByEmail } : {}),
		};
	} catch (error) {
		logWarn(
			`Failed to load quota cache from ${QUOTA_CACHE_LABEL}: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
		return { byAccountId: {}, byEmail: {} };
	}
}

/**
 * Persist the quota cache to the on-disk JSON file used by the multi-auth runtime.
 *
 * Writes a versioned, pretty-printed JSON representation of `data` to the configured
 * quota cache path. Failures are logged and do not throw, so callers should handle
 * eventual consistency or retry as needed.
 *
 * Concurrency: callers serialize writes and merge them against the latest on-disk
 * snapshot before this low-level writer is invoked.
 *
 * Filesystem notes: Windows path length, permissions, or antivirus locks may cause
 * write failures; such errors are logged rather than thrown.
 *
 * Security: this function does not redact secrets or tokens — callers must ensure
 * `data` contains no sensitive plaintext tokens before calling.
 *
 * @param data - The quota cache data (byAccountId and byEmail maps) to persist; callers
 *               should pass normalized QuotaCacheData.
 */
async function writeQuotaCacheFile(data: QuotaCacheData): Promise<void> {
	const payload: QuotaCacheFile = {
		version: 1,
		byAccountId: data.byAccountId,
		byEmail: data.byEmail,
		...(data.deletedAtByAccountId &&
		Object.keys(data.deletedAtByAccountId).length > 0
			? { deletedAtByAccountId: data.deletedAtByAccountId }
			: {}),
		...(data.deletedAtByEmail && Object.keys(data.deletedAtByEmail).length > 0
			? { deletedAtByEmail: data.deletedAtByEmail }
			: {}),
	};

	try {
		const cacheDir = getCodexMultiAuthDir();
		await fs.mkdir(cacheDir, { recursive: true, mode: 0o700 });
		if (process.platform !== "win32") {
			try {
				await fs.chmod(cacheDir, 0o700);
			} catch {
				// Best-effort hardening only.
			}
		}
		const tempPath = tempPathFor(QUOTA_CACHE_PATH);
		await fs.writeFile(tempPath, `${JSON.stringify(payload, null, 2)}\n`, {
			encoding: "utf8",
			mode: 0o600,
		});
		let renamed = false;
		try {
			await withRetry(() => fs.rename(tempPath, QUOTA_CACHE_PATH), {
				maxAttempts: 5,
				backoffMs: (attempt) => 10 * 2 ** (attempt - 1),
			});
			renamed = true;
		} finally {
			if (!renamed) {
				try {
					await fs.unlink(tempPath);
				} catch {
					// Best effort temp cleanup.
				}
			}
		}
	} catch (error) {
		logWarn(
			`Failed to save quota cache to ${QUOTA_CACHE_LABEL}: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
	}
}

function queueQuotaCacheWrite(task: () => Promise<void>): Promise<void> {
	const queued = quotaCacheWriteQueue.catch(() => undefined).then(task);
	quotaCacheWriteQueue = queued.then(
		() => undefined,
		() => undefined,
	);
	return queued;
}

export async function flushQuotaCacheWrites(): Promise<void> {
	await quotaCacheWriteQueue.catch(() => undefined);
}

function mergeQuotaCacheData(
	current: QuotaCacheData,
	incoming: QuotaCacheData,
): QuotaCacheData {
	const mergeScope = (
		currentEntries: Record<string, QuotaCacheEntry>,
		incomingEntries: Record<string, QuotaCacheEntry>,
		currentTombstones: Record<string, number>,
		incomingTombstones: Record<string, number>,
	): {
		entries: Record<string, QuotaCacheEntry>;
		tombstones: Record<string, number>;
	} => {
		const entries: Record<string, QuotaCacheEntry> = {};
		const tombstones: Record<string, number> = {};
		const keys = new Set([
			...Object.keys(currentEntries),
			...Object.keys(incomingEntries),
			...Object.keys(currentTombstones),
			...Object.keys(incomingTombstones),
		]);
		for (const key of keys) {
			const currentEntry = currentEntries[key];
			const incomingEntry = incomingEntries[key];
			const newestEntry =
				!currentEntry ||
				(incomingEntry && incomingEntry.updatedAt >= currentEntry.updatedAt)
					? incomingEntry
					: currentEntry;
			const newestDeletion = Math.max(
				currentTombstones[key] ?? Number.NEGATIVE_INFINITY,
				incomingTombstones[key] ?? Number.NEGATIVE_INFINITY,
			);
			if (newestEntry && newestEntry.updatedAt > newestDeletion) {
				entries[key] = newestEntry;
			} else if (Number.isFinite(newestDeletion)) {
				tombstones[key] = newestDeletion;
			}
		}
		return { entries, tombstones };
	};
	const byAccountId = mergeScope(
		current.byAccountId,
		incoming.byAccountId,
		current.deletedAtByAccountId ?? {},
		incoming.deletedAtByAccountId ?? {},
	);
	const byEmail = mergeScope(
		current.byEmail,
		incoming.byEmail,
		current.deletedAtByEmail ?? {},
		incoming.deletedAtByEmail ?? {},
	);
	return {
		byAccountId: byAccountId.entries,
		byEmail: byEmail.entries,
		...(Object.keys(byAccountId.tombstones).length > 0
			? { deletedAtByAccountId: byAccountId.tombstones }
			: {}),
		...(Object.keys(byEmail.tombstones).length > 0
			? { deletedAtByEmail: byEmail.tombstones }
			: {}),
	};
}

export async function saveQuotaCache(data: QuotaCacheData): Promise<void> {
	await queueQuotaCacheWrite(async () => {
		try {
			await withQuotaCacheFileLock(async () => {
				const current = await loadQuotaCache();
				await writeQuotaCacheFile(mergeQuotaCacheData(current, data));
			});
		} catch (error) {
			logWarn(
				`Failed to save quota cache to ${QUOTA_CACHE_LABEL}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
	});
}

export async function upsertQuotaCacheEntry(params: {
	accountId?: string;
	email?: string;
	entry: QuotaCacheEntry;
	accounts?: readonly QuotaCacheAccountRef[];
}): Promise<void> {
	const account = { accountId: params.accountId, email: params.email };
	const accounts = params.accounts ?? [account];
	const emailFallbackState = buildQuotaEmailFallbackState(accounts);
	const normalizedAccountId = normalizeQuotaAccountId(params.accountId);
	const normalizedEmail = normalizeQuotaEmail(params.email);
	const accountId = hasUniqueQuotaAccountId(accounts, account)
		? normalizedAccountId
		: null;
	const email =
		!accountId && hasSafeQuotaEmailFallback(emailFallbackState, account)
			? normalizedEmail
			: null;
	const deletionTimestamp = Math.max(params.entry.updatedAt, Date.now());
	const deletedAtByAccountId =
		!accountId && normalizedAccountId
			? { [normalizedAccountId]: deletionTimestamp }
			: undefined;
	const deletedAtByEmail =
		accountId && normalizedEmail
			? { [normalizedEmail]: deletionTimestamp }
			: undefined;
	if (!accountId && !email && !deletedAtByAccountId && !deletedAtByEmail)
		return;
	await queueQuotaCacheWrite(async () => {
		try {
			await withQuotaCacheFileLock(async () => {
				const current = await loadQuotaCache();
				const incoming: QuotaCacheData = {
					byAccountId: accountId ? { [accountId]: params.entry } : {},
					byEmail: email ? { [email]: params.entry } : {},
					...(deletedAtByAccountId ? { deletedAtByAccountId } : {}),
					...(deletedAtByEmail ? { deletedAtByEmail } : {}),
				};
				await writeQuotaCacheFile(mergeQuotaCacheData(current, incoming));
			});
		} catch (error) {
			logWarn(
				`Failed to update quota cache ${QUOTA_CACHE_LABEL}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
	});
}
