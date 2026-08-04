import {
	extractAccountEmail,
	extractAccountId,
	sanitizeEmail,
} from "../accounts.js";
import { setCodexCliActiveSelection } from "../codex-cli/writer.js";
import { MODEL_FAMILIES } from "../prompts/codex.js";
import { queuedRefresh } from "../refresh-queue.js";
import type { PersistedSwitchReason } from "../schemas.js";
import {
	type AccountMetadataV3,
	type AccountStorageV3,
	getStoragePath,
	loadAccounts,
	readAffinityGenerationFromDisk,
	saveAccounts,
	withAccountStorageTransaction,
} from "../storage.js";
import {
	applyTokenAccountIdentity,
	hasUsableAccessToken,
} from "./account-credentials.js";
import { normalizeFailureDetail } from "./formatters/index.js";
import { saveAccountsWithRetry } from "./forecast-report-shared.js";

/**
 * Persist an explicit account selection and sync it to the Codex CLI state.
 *
 * Shared by the `switch` and `best` commands (injected via their deps objects)
 * and by the login dashboard's backup-restore flow. Moved verbatim out of
 * lib/codex-manager.ts (audit roadmap §4.1.1 phase 3).
 */
export async function persistAndSyncSelectedAccount({
	storage,
	targetIndex,
	parsed,
	switchReason,
	initialSyncIdToken,
	preserveActiveIndexByFamily = false,
	setPin = false,
	clearPin = false,
	bumpAffinityGeneration = false,
}: {
	storage: AccountStorageV3;
	targetIndex: number;
	parsed: number;
	switchReason: PersistedSwitchReason;
	initialSyncIdToken?: string;
	preserveActiveIndexByFamily?: boolean;
	setPin?: boolean;
	clearPin?: boolean;
	bumpAffinityGeneration?: boolean;
}): Promise<{ synced: boolean; wasDisabled: boolean }> {
	const account = storage.accounts[targetIndex];
	if (!account) {
		throw new Error(`Account ${parsed} not found.`);
	}

	const shouldPreserveActiveIndexByFamily =
		preserveActiveIndexByFamily &&
		!!storage.activeIndexByFamily &&
		targetIndex === storage.activeIndex;
	storage.activeIndex = targetIndex;
	storage.activeIndexByFamily = storage.activeIndexByFamily ?? {};
	if (shouldPreserveActiveIndexByFamily) {
		const maxIndex = Math.max(0, storage.accounts.length - 1);
		for (const family of MODEL_FAMILIES) {
			const raw = storage.activeIndexByFamily[family];
			const candidate =
				typeof raw === "number" && Number.isFinite(raw) ? raw : targetIndex;
			storage.activeIndexByFamily[family] = Math.max(
				0,
				Math.min(candidate, maxIndex),
			);
		}
	} else {
		storage.activeIndexByFamily = storage.activeIndexByFamily ?? {};
		for (const family of MODEL_FAMILIES) {
			storage.activeIndexByFamily[family] = targetIndex;
		}
	}
	const wasDisabled = account.enabled === false;
	if (wasDisabled) {
		account.enabled = true;
	}
	const switchNow = Date.now();
	let syncAccessToken = account.accessToken;
	let syncRefreshToken = account.refreshToken;
	let syncExpiresAt = account.expiresAt;
	let syncIdToken = initialSyncIdToken;

	if (!hasUsableAccessToken(account, switchNow)) {
		const refreshResult = await queuedRefresh(account.refreshToken);
		if (refreshResult.type === "success") {
			const tokenAccountId = extractAccountId(refreshResult.access);
			const nextEmail = sanitizeEmail(
				extractAccountEmail(refreshResult.access, refreshResult.idToken),
			);
			if (account.refreshToken !== refreshResult.refresh) {
				account.refreshToken = refreshResult.refresh;
			}
			if (account.accessToken !== refreshResult.access) {
				account.accessToken = refreshResult.access;
			}
			if (account.expiresAt !== refreshResult.expires) {
				account.expiresAt = refreshResult.expires;
			}
			if (nextEmail && nextEmail !== account.email) {
				account.email = nextEmail;
			}
			applyTokenAccountIdentity(account, tokenAccountId);
			syncAccessToken = refreshResult.access;
			syncRefreshToken = refreshResult.refresh;
			syncExpiresAt = refreshResult.expires;
			syncIdToken = refreshResult.idToken;
		} else {
			console.warn(
				`Switch validation refresh failed for account ${parsed}: ${normalizeFailureDetail(refreshResult.message, refreshResult.reason)}.`,
			);
		}
	}

	account.lastUsed = switchNow;
	account.lastSwitchReason = switchReason;
	if (setPin) {
		storage.pinnedAccountIndex = targetIndex;
	} else if (clearPin) {
		delete storage.pinnedAccountIndex;
	}
	if (bumpAffinityGeneration) {
		// Re-read the on-disk generation right before saving so concurrent CLI
		// processes don't lose increments via lost-update on the load+mutate
		// pair. Math.max keeps the counter monotonically increasing — extra
		// bumps are harmless (just an additional affinity invalidation), but a
		// missed bump can let the proxy cling to the wrong account. The save
		// itself is serialized by withStorageLock; this only narrows the
		// lost-update window. See issue #474.
		const diskGeneration = readAffinityGenerationFromDisk(getStoragePath());
		const inMemoryGeneration = storage.affinityGeneration ?? 0;
		storage.affinityGeneration =
			Math.max(inMemoryGeneration, diskGeneration) + 1;
	}
	await saveAccountsWithRetry(storage, saveAccounts);

	const synced = await setCodexCliActiveSelection({
		accountId: account.accountId,
		email: account.email,
		accessToken: syncAccessToken,
		refreshToken: syncRefreshToken,
		expiresAt: syncExpiresAt,
		...(syncIdToken ? { idToken: syncIdToken } : {}),
	});
	return { synced, wasDisabled };
}

export interface IdentitySelectedAccountResult {
	synced: boolean;
	wasDisabled: boolean;
	targetIndex: number;
	account: AccountMetadataV3;
}

/** Resolve a stable identity against the storage snapshot held by the mutation. */
export async function persistAndSyncSelectedAccountByIdentity(
	identity: string,
): Promise<IdentitySelectedAccountResult | null> {
	const normalizedIdentity = identity.trim();
	if (!normalizedIdentity) return null;
	const emailIdentity = normalizedIdentity.toLowerCase();
	const matchesIdentity = (account: AccountMetadataV3): boolean =>
		account.accountId?.trim() === normalizedIdentity ||
		account.email?.trim().toLowerCase() === emailIdentity;
	const initialStorage = await loadAccounts();
	const initialMatches = initialStorage?.accounts.filter(matchesIdentity) ?? [];
	if (initialMatches.length !== 1) return null;
	const initialAccount = initialMatches[0];
	if (!initialAccount) return null;
	const initialRefreshToken = initialAccount.refreshToken;
	let refreshed:
		| {
				accessToken: string;
				refreshToken: string;
				expiresAt: number;
				idToken?: string;
				accountId?: string;
				email?: string;
		  }
		| undefined;
	if (!hasUsableAccessToken(initialAccount, Date.now())) {
		const refreshResult = await queuedRefresh(initialRefreshToken);
		if (refreshResult.type === "success") {
			refreshed = {
				accessToken: refreshResult.access,
				refreshToken: refreshResult.refresh,
				expiresAt: refreshResult.expires,
				idToken: refreshResult.idToken,
				accountId: extractAccountId(refreshResult.access),
				email: sanitizeEmail(
					extractAccountEmail(refreshResult.access, refreshResult.idToken),
				),
			};
		} else {
			console.warn(
				`Switch validation refresh failed: ${normalizeFailureDetail(refreshResult.message, refreshResult.reason)}.`,
			);
		}
	}
	let selected:
		| {
				account: AccountMetadataV3;
				targetIndex: number;
				wasDisabled: boolean;
				synced: boolean;
		  }
		| undefined;

	await withAccountStorageTransaction(async (current, persist) => {
		if (!current || current.accounts.length === 0) return;
		const matches = current.accounts
			.map((account, index) => ({ account, index }))
			.filter(({ account }) => matchesIdentity(account));
		if (matches.length !== 1) return;

		const nextStorage = structuredClone(current);
		const targetIndex = matches[0]?.index;
		if (targetIndex === undefined) return;
		const account = nextStorage.accounts[targetIndex];
		if (!account) return;
		const wasDisabled = account.enabled === false;
		account.enabled = true;
		account.lastUsed = Date.now();
		account.lastSwitchReason = "manual";
		nextStorage.activeIndex = targetIndex;
		nextStorage.activeIndexByFamily = nextStorage.activeIndexByFamily ?? {};
		for (const family of MODEL_FAMILIES) {
			nextStorage.activeIndexByFamily[family] = targetIndex;
		}
		delete nextStorage.pinnedAccountIndex;
		nextStorage.affinityGeneration = (nextStorage.affinityGeneration ?? 0) + 1;

		let syncIdToken: string | undefined;
		if (refreshed && account.refreshToken === initialRefreshToken) {
			account.refreshToken = refreshed.refreshToken;
			account.accessToken = refreshed.accessToken;
			account.expiresAt = refreshed.expiresAt;
			if (refreshed.email) account.email = refreshed.email;
			applyTokenAccountIdentity(account, refreshed.accountId);
			syncIdToken = refreshed.idToken;
		}

		await persist(nextStorage);
		const synced = await setCodexCliActiveSelection({
			accountId: account.accountId,
			email: account.email,
			accessToken: account.accessToken,
			refreshToken: account.refreshToken,
			expiresAt: account.expiresAt,
			...(syncIdToken ? { idToken: syncIdToken } : {}),
		});
		selected = {
			account: structuredClone(account),
			targetIndex,
			wasDisabled,
			synced,
		};
	});

	if (!selected) return null;
	return {
		synced: selected.synced,
		wasDisabled: selected.wasDisabled,
		targetIndex: selected.targetIndex,
		account: selected.account,
	};
}
