import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { uptime } from "node:os";
import { dirname } from "node:path";
import type {
	AccountStorageV3,
	FlaggedAccountStorageV1,
} from "./public-types.js";

export type TransactionSnapshotState = {
	snapshot: AccountStorageV3 | null;
	storagePath: string;
	active: boolean;
};

let storageMutex: Promise<void> = Promise.resolve();
const transactionSnapshotContext =
	new AsyncLocalStorage<TransactionSnapshotState>();
const storageLockHeldContext = new AsyncLocalStorage<true>();
const STORAGE_FILE_LOCK_STALE_MS = 30_000;
const STORAGE_FILE_LOCK_WAIT_MS = 10_000;
const BOOT_TIME_SKEW_MS = 5_000;

interface StorageFileLockOptions {
	waitMs?: number;
	staleMs?: number;
}

function sleep(delayMs: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, delayMs));
}

/** Serialize account-store mutations across independent CLI/proxy processes. */
export async function withStorageFileLock<T>(
	storagePath: string,
	fn: () => Promise<T>,
	options: StorageFileLockOptions = {},
): Promise<T> {
	const lockPath = `${storagePath}.mutation.lock`;
	const owner = `${process.pid}:${randomUUID()}`;
	const waitMs = options.waitMs ?? STORAGE_FILE_LOCK_WAIT_MS;
	const staleMs = options.staleMs ?? STORAGE_FILE_LOCK_STALE_MS;
	const deadline = Date.now() + waitMs;
	await fs.mkdir(dirname(storagePath), { recursive: true, mode: 0o700 });
	for (;;) {
		try {
			const handle = await fs.open(lockPath, "wx", 0o600);
			let initialized = false;
			try {
				await handle.writeFile(`${owner}\n`, "utf8");
				initialized = true;
			} finally {
				await handle.close();
				if (!initialized) await fs.rm(lockPath, { force: true });
			}
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			try {
				const [contents, stats] = await Promise.all([
					fs.readFile(lockPath, "utf8"),
					fs.stat(lockPath),
				]);
				const pidText = contents.trim().split(":", 1)[0];
				const pid = Number(pidText);
				let ownerAlive = false;
				if (Number.isSafeInteger(pid) && pid > 0) {
					try {
						process.kill(pid, 0);
						ownerAlive = true;
					} catch (probeError) {
						ownerAlive = (probeError as NodeJS.ErrnoException).code === "EPERM";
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
						? Date.now() - stats.mtimeMs > staleMs
						: true;
				if (stale) {
					const retiredPath = `${lockPath}.stale-${randomUUID()}`;
					try {
						await fs.rename(lockPath, retiredPath);
						const retiredOwner = await fs.readFile(retiredPath, "utf8");
						if (retiredOwner === contents) {
							await fs.rm(retiredPath, { force: true });
						} else {
							// The pathname changed between inspection and rename. Restore the
							// displaced owner only when the canonical name is still absent.
							// `link` is exclusive: unlike rename, it never replaces a third
							// owner's lock that appeared after our retirement step.
							try {
								await fs.link(retiredPath, lockPath);
								await fs.rm(retiredPath, { force: true });
							} catch (restoreError) {
								if (
									(restoreError as NodeJS.ErrnoException).code !== "EEXIST"
								) {
									throw restoreError;
								}
								// Another contender owns the canonical name. Preserve its lock
								// and retain the displaced file for diagnosis.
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
				throw statError;
			}
			if (Date.now() >= deadline) {
				throw new Error("Timed out acquiring account storage mutation lock");
			}
			await sleep(20);
		}
	}
	try {
		return await fn();
	} finally {
		try {
			const currentOwner = await fs.readFile(lockPath, "utf8");
			if (currentOwner.trim() === owner) {
				await fs.rm(lockPath, { force: true });
			}
		} catch {
			// A stale-lock contender may already have retired it.
		}
	}
}

/**
 * Reports whether the caller is already running inside a `withStorageLock`
 * critical section. The global storage mutex has no reentrancy, so callers
 * that may run both standalone and nested under a held lock (e.g. recovery
 * persistence triggered while loading flagged storage during a transaction)
 * must use this to avoid re-acquiring the lock and deadlocking.
 */
export function isStorageLockHeld(): boolean {
	return storageLockHeldContext.getStore() === true;
}

export function getTransactionSnapshotState():
	| TransactionSnapshotState
	| undefined {
	return transactionSnapshotContext.getStore();
}

export function runInTransactionSnapshotContext<T>(
	state: TransactionSnapshotState,
	fn: () => Promise<T>,
): Promise<T> {
	return transactionSnapshotContext.run(state, fn);
}

export function withStorageLock<T>(fn: () => Promise<T>): Promise<T> {
	const previousMutex = storageMutex;
	let releaseLock: () => void = () => undefined;
	storageMutex = new Promise<void>((resolve) => {
		releaseLock = resolve;
	});
	return previousMutex
		.then(() => storageLockHeldContext.run(true, fn))
		.finally(() => releaseLock());
}

export async function withAccountStorageTransaction<T>(
	handler: (
		current: AccountStorageV3 | null,
		persist: (storage: AccountStorageV3) => Promise<void>,
	) => Promise<T>,
	deps: {
		getStoragePath: () => string;
		loadCurrent: () => Promise<AccountStorageV3 | null>;
		saveAccounts: (storage: AccountStorageV3) => Promise<void>;
		withStorageLock?: <R>(fn: () => Promise<R>) => Promise<R>;
	},
): Promise<T> {
	const runLocked = deps.withStorageLock ?? withStorageLock;
	return runLocked(async () => {
		const state: TransactionSnapshotState = {
			snapshot: await deps.loadCurrent(),
			storagePath: deps.getStoragePath(),
			active: true,
		};
		const current = state.snapshot;
		const persist = async (storage: AccountStorageV3): Promise<void> => {
			await deps.saveAccounts(storage);
			state.snapshot = storage;
		};
		return transactionSnapshotContext.run(state, () =>
			handler(current, persist),
		);
	});
}

export async function withAccountAndFlaggedStorageTransaction<T>(
	handler: (
		current: AccountStorageV3 | null,
		persist: (
			accountStorage: AccountStorageV3,
			flaggedStorage: FlaggedAccountStorageV1,
		) => Promise<void>,
		currentFlagged: FlaggedAccountStorageV1,
	) => Promise<T>,
	deps: {
		getStoragePath: () => string;
		loadCurrent: () => Promise<AccountStorageV3 | null>;
		loadCurrentFlagged?: () => Promise<FlaggedAccountStorageV1>;
		saveAccounts: (storage: AccountStorageV3) => Promise<void>;
		saveFlaggedAccounts: (storage: FlaggedAccountStorageV1) => Promise<void>;
		cloneAccountStorageForPersistence: (
			storage: AccountStorageV3 | null | undefined,
		) => AccountStorageV3;
		logRollbackError: (error: unknown, rollbackError: unknown) => void;
		withStorageLock?: <R>(fn: () => Promise<R>) => Promise<R>;
	},
): Promise<T> {
	const runLocked = deps.withStorageLock ?? withStorageLock;
	return runLocked(async () => {
		const state: TransactionSnapshotState = {
			snapshot: await deps.loadCurrent(),
			storagePath: deps.getStoragePath(),
			active: true,
		};
		const current = state.snapshot;
		const currentFlagged = deps.loadCurrentFlagged
			? await deps.loadCurrentFlagged()
			: { version: 1 as const, accounts: [] };
		const persist = async (
			accountStorage: AccountStorageV3,
			flaggedStorage: FlaggedAccountStorageV1,
		): Promise<void> => {
			const previousAccounts = deps.cloneAccountStorageForPersistence(
				state.snapshot,
			);
			const nextAccounts =
				deps.cloneAccountStorageForPersistence(accountStorage);
			await deps.saveAccounts(nextAccounts);
			try {
				await deps.saveFlaggedAccounts({
					...flaggedStorage,
					accounts: [...flaggedStorage.accounts],
				});
				state.snapshot = nextAccounts;
			} catch (error) {
				try {
					await deps.saveAccounts(previousAccounts);
					state.snapshot = previousAccounts;
				} catch (rollbackError) {
					deps.logRollbackError(error, rollbackError);
					throw new AggregateError(
						[error, rollbackError],
						"Flagged save failed and account storage rollback also failed",
					);
				}
				throw error;
			}
		};
		return transactionSnapshotContext.run(state, () =>
			handler(current, persist, currentFlagged),
		);
	});
}
