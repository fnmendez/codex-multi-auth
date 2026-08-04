import { describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	getTransactionSnapshotState,
	withAccountAndFlaggedStorageTransaction,
	withAccountStorageTransaction,
	withStorageFileLock,
} from "../lib/storage/transactions.js";
import { cloneAccountStorageForPersistence } from "../lib/storage/account-persistence.js";
import type { AccountStorageV3 } from "../lib/storage.js";
import { removeWithRetry } from "./helpers/remove-with-retry.js";

describe("storage transaction helpers", () => {
	it("serializes independent process-style mutations with a filesystem lock", async () => {
		const directory = await fs.mkdtemp(join(tmpdir(), "account-storage-lock-"));
		const storagePath = join(directory, "accounts.json");
		const order: string[] = [];
		let releaseFirst: (() => void) | undefined;
		const firstGate = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		try {
			const first = withStorageFileLock(storagePath, async () => {
				order.push("first-start");
				await firstGate;
				order.push("first-end");
			});
			while (!order.includes("first-start")) {
				await new Promise((resolve) => setTimeout(resolve, 1));
			}
			const second = withStorageFileLock(storagePath, async () => {
				order.push("second-start");
			});
			await new Promise((resolve) => setTimeout(resolve, 30));
			expect(order).toEqual(["first-start"]);
			releaseFirst?.();
			await Promise.all([first, second]);
			expect(order).toEqual(["first-start", "first-end", "second-start"]);
		} finally {
			await removeWithRetry(directory, { recursive: true, force: true });
		}
	});

	it("does not retire an old lock while its owner process is alive", async () => {
		const directory = await fs.mkdtemp(join(tmpdir(), "account-storage-lock-"));
		const storagePath = join(directory, "accounts.json");
		const lockPath = `${storagePath}.mutation.lock`;
		await fs.writeFile(lockPath, `${process.pid}:foreign-owner\n`, {
			mode: 0o600,
		});
		const oldTime = new Date(Date.now() - 60_000);
		await fs.utimes(lockPath, oldTime, oldTime);
		try {
			await expect(
				withStorageFileLock(storagePath, async () => undefined, {
					waitMs: 40,
					staleMs: 10,
				}),
			).rejects.toThrow("Timed out acquiring account storage mutation lock");
			await expect(fs.readFile(lockPath, "utf8")).resolves.toContain(
				"foreign-owner",
			);
		} finally {
			await removeWithRetry(directory, { recursive: true, force: true });
		}
	});

	it("retires a live-pid lock left by an earlier boot", async () => {
		const directory = await fs.mkdtemp(join(tmpdir(), "account-storage-lock-"));
		const storagePath = join(directory, "accounts.json");
		const lockPath = `${storagePath}.mutation.lock`;
		await fs.writeFile(lockPath, `${process.pid}:previous-boot\n`, {
			mode: 0o600,
		});
		await fs.utimes(lockPath, new Date(0), new Date(0));
		let entered = false;
		try {
			await withStorageFileLock(storagePath, async () => {
				entered = true;
			});
			expect(entered).toBe(true);
			await expect(fs.stat(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
		} finally {
			await removeWithRetry(directory, { recursive: true, force: true });
		}
	});

	it("never replaces a third-party lock while restoring a displaced owner", async () => {
		const directory = await fs.mkdtemp(join(tmpdir(), "account-storage-lock-"));
		const storagePath = join(directory, "accounts.json");
		const lockPath = `${storagePath}.mutation.lock`;
		await fs.writeFile(lockPath, "999999999:stale-owner\n", { mode: 0o600 });
		const oldTime = new Date(Date.now() - 60_000);
		await fs.utimes(lockPath, oldTime, oldTime);
		const realRename = fs.rename.bind(fs);
		const renameSpy = vi.spyOn(fs, "rename");
		let injected = false;
		renameSpy.mockImplementation(async (source, destination) => {
			if (!injected && String(source) === lockPath) {
				injected = true;
				await fs.writeFile(lockPath, `${process.pid}:displaced-owner\n`);
				await realRename(source, destination);
				await fs.writeFile(lockPath, `${process.pid}:third-owner\n`);
				return;
			}
			await realRename(source, destination);
		});
		try {
			await expect(
				withStorageFileLock(storagePath, async () => undefined, {
					waitMs: 40,
					staleMs: 10,
				}),
			).rejects.toThrow("Timed out acquiring account storage mutation lock");
			await expect(fs.readFile(lockPath, "utf8")).resolves.toBe(
				`${process.pid}:third-owner\n`,
			);
		} finally {
			renameSpy.mockRestore();
			await removeWithRetry(directory, { recursive: true, force: true });
		}
	});
	it("runs account transaction with current snapshot and persist callback", async () => {
		const saved: unknown[] = [];
		const result = await withAccountStorageTransaction(
			async (current, persist) => {
				expect(current?.accounts).toHaveLength(1);
				expect(getTransactionSnapshotState()?.active).toBe(true);
				await persist({
					version: 3,
					accounts: [],
					activeIndex: 0,
					activeIndexByFamily: {},
				});
				return "ok";
			},
			{
				getStoragePath: () => "/tmp/accounts.json",
				loadCurrent: async () => ({
					version: 3,
					accounts: [{ refreshToken: "a" }],
					activeIndex: 0,
					activeIndexByFamily: {},
				}),
				saveAccounts: async (storage) => {
					saved.push(storage);
				},
			},
		);

		expect(result).toBe("ok");
		expect(saved).toHaveLength(1);
	});

	it("forwards loaded flagged storage to handler as third argument", async () => {
		const flagged = {
			version: 1 as const,
			accounts: [{ refreshToken: "flagged-acct" }],
		};
		const loadCurrentFlagged = vi.fn(async () => flagged);

		await withAccountAndFlaggedStorageTransaction(
			async (_current, _persist, currentFlagged) => {
				expect(currentFlagged).toEqual(flagged);
				expect(currentFlagged.accounts).toHaveLength(1);
			},
			{
				getStoragePath: () => "/tmp/accounts.json",
				loadCurrent: async () => null,
				loadCurrentFlagged,
				saveAccounts: async () => undefined,
				saveFlaggedAccounts: async () => undefined,
				cloneAccountStorageForPersistence: (storage) =>
					storage ?? {
						version: 3,
						accounts: [],
						activeIndex: 0,
						activeIndexByFamily: {},
					},
				logRollbackError: vi.fn(),
			},
		);

		expect(loadCurrentFlagged).toHaveBeenCalledTimes(1);
	});

	it("falls back to empty flagged storage when loadCurrentFlagged is omitted", async () => {
		const seen: unknown[] = [];

		await withAccountAndFlaggedStorageTransaction(
			async (_current, _persist, currentFlagged) => {
				seen.push(currentFlagged);
			},
			{
				getStoragePath: () => "/tmp/accounts.json",
				loadCurrent: async () => null,
				saveAccounts: async () => undefined,
				saveFlaggedAccounts: async () => undefined,
				cloneAccountStorageForPersistence: (storage) =>
					storage ?? {
						version: 3,
						accounts: [],
						activeIndex: 0,
						activeIndexByFamily: {},
					},
				logRollbackError: vi.fn(),
			},
		);

		expect(seen).toEqual([{ version: 1, accounts: [] }]);
	});

	it("releases the storage lock when a queued transaction rejects", async () => {
		const order: string[] = [];
		const deps = {
			getStoragePath: () => "/tmp/accounts.json",
			loadCurrent: async () => null,
			saveAccounts: async () => undefined,
		};

		const failing = withAccountStorageTransaction(async () => {
			order.push("failing-start");
			throw new Error("boom");
		}, deps);

		const succeeding = withAccountStorageTransaction(async () => {
			order.push("succeeding-start");
			return "ok";
		}, deps);

		await expect(failing).rejects.toThrow("boom");
		await expect(succeeding).resolves.toBe("ok");
		expect(order).toEqual(["failing-start", "succeeding-start"]);
	});

	it("releases the storage lock when a queued account+flagged transaction rejects", async () => {
		// Mirror of the prior test but for the
		// withAccountAndFlaggedStorageTransaction code path so a future
		// refactor that splits the lock chain between the two helpers can't
		// silently regress only one of them.
		const order: string[] = [];
		const deps = {
			getStoragePath: () => "/tmp/accounts.json",
			loadCurrent: async () => null,
			loadCurrentFlagged: async () => ({ version: 1 as const, accounts: [] }),
			saveAccounts: async () => undefined,
			saveFlaggedAccounts: async () => undefined,
			cloneAccountStorageForPersistence: (
				storage: AccountStorageV3 | null | undefined,
			): AccountStorageV3 =>
				storage ?? {
					version: 3,
					accounts: [],
					activeIndex: 0,
					activeIndexByFamily: {},
				},
			logRollbackError: vi.fn(),
		};

		const failing = withAccountAndFlaggedStorageTransaction(async () => {
			order.push("failing-start");
			throw new Error("boom");
		}, deps);

		const succeeding = withAccountAndFlaggedStorageTransaction(async () => {
			order.push("succeeding-start");
			return "ok" as const;
		}, deps);

		await expect(failing).rejects.toThrow("boom");
		await expect(succeeding).resolves.toBe("ok");
		expect(order).toEqual(["failing-start", "succeeding-start"]);
	});

	it("rolls back account storage when flagged save fails", async () => {
		const saveAccounts = vi.fn(async () => undefined);
		await expect(
			withAccountAndFlaggedStorageTransaction(
				async (_current, persist) => {
					await persist(
						{
							version: 3,
							accounts: [{ refreshToken: "new" }],
							activeIndex: 0,
							activeIndexByFamily: {},
						},
						{ version: 1, accounts: [] },
					);
					return "ok";
				},
				{
					getStoragePath: () => "/tmp/accounts.json",
					loadCurrent: async () => ({
						version: 3,
						accounts: [{ refreshToken: "old" }],
						activeIndex: 0,
						activeIndexByFamily: {},
					}),
					saveAccounts,
					saveFlaggedAccounts: async () => {
						throw new Error("flagged failed");
					},
					cloneAccountStorageForPersistence: (storage) =>
						storage ?? {
							version: 3,
							accounts: [],
							activeIndex: 0,
							activeIndexByFamily: {},
						},
					logRollbackError: vi.fn(),
				},
			),
		).rejects.toThrow("flagged failed");

		expect(saveAccounts).toHaveBeenCalledTimes(2);
	});

	it("preserves pinnedAccountIndex and affinityGeneration through the combined transaction", async () => {
		// Regression for the clone dropping the manual pin: persisting through the
		// real cloneAccountStorageForPersistence must carry both fields to disk.
		const saved: AccountStorageV3[] = [];
		await withAccountAndFlaggedStorageTransaction(
			async (_current, persist) => {
				await persist(
					{
						version: 3,
						accounts: [{ refreshToken: "new" }],
						activeIndex: 1,
						activeIndexByFamily: { codex: 1 },
						pinnedAccountIndex: 1,
						affinityGeneration: 9,
					},
					{ version: 1, accounts: [] },
				);
			},
			{
				getStoragePath: () => "/tmp/accounts.json",
				loadCurrent: async () => null,
				loadCurrentFlagged: async () => ({ version: 1 as const, accounts: [] }),
				saveAccounts: async (storage) => {
					saved.push(storage);
				},
				saveFlaggedAccounts: async () => undefined,
				cloneAccountStorageForPersistence,
				logRollbackError: vi.fn(),
			},
		);

		expect(saved).toHaveLength(1);
		expect(saved[0]?.pinnedAccountIndex).toBe(1);
		expect(saved[0]?.affinityGeneration).toBe(9);
	});
});
