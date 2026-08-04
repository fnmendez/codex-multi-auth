import { formatAccountLabel } from "../../accounts.js";
import type { PersistedSwitchReason } from "../../schemas.js";
import type { AccountStorageV3 } from "../../storage.js";

type LoadedStorage = AccountStorageV3 | null;

type PersistAndSyncSelectedAccount = (params: {
	storage: AccountStorageV3;
	targetIndex: number;
	parsed: number;
	switchReason: PersistedSwitchReason;
	setPin?: boolean;
	clearPin?: boolean;
	bumpAffinityGeneration?: boolean;
}) => Promise<{ synced: boolean; wasDisabled: boolean }>;

type PersistAndSyncSelectedAccountByIdentity = (
	identity: string,
) => Promise<{
	synced: boolean;
	wasDisabled: boolean;
	targetIndex: number;
	account: AccountStorageV3["accounts"][number];
} | null>;

export interface SwitchCommandDeps {
	setStoragePath: (path: string | null) => void;
	loadAccounts: () => Promise<LoadedStorage>;
	persistAndSyncSelectedAccount: PersistAndSyncSelectedAccount;
	persistAndSyncSelectedAccountByIdentity?: PersistAndSyncSelectedAccountByIdentity;
	logError?: (message: string) => void;
	logWarn?: (message: string) => void;
	logInfo?: (message: string) => void;
}

export async function runSwitchCommand(
	args: string[],
	deps: SwitchCommandDeps,
): Promise<number> {
	deps.setStoragePath(null);
	const indexArg = args[0];
	if (!indexArg) {
		(deps.logError ?? console.error)(
			"Missing index. Usage: codex-multi-auth switch <index>",
		);
		return 1;
	}
	if (indexArg === "--identity") {
		const identity = args[1]?.trim();
		if (!identity || args.length !== 2) {
			(deps.logError ?? console.error)(
				"Missing identity. Usage: codex-multi-auth switch --identity <account-id|email>",
			);
			return 1;
		}
		if (!deps.persistAndSyncSelectedAccountByIdentity) {
			(deps.logError ?? console.error)("Identity switching is unavailable.");
			return 1;
		}
		const result = await deps.persistAndSyncSelectedAccountByIdentity(identity);
		if (!result) {
			(deps.logError ?? console.error)(
				"Account identity is unavailable or ambiguous.",
			);
			return 1;
		}
		const parsed = result.targetIndex + 1;
		if (!result.synced) {
			(deps.logWarn ?? console.warn)(
				`Switched account ${parsed} locally, but Codex auth sync did not complete. Multi-auth routing will still use this account.`,
			);
		}
		(deps.logInfo ?? console.log)(
			`Switched to account ${parsed}: ${formatAccountLabel(result.account, result.targetIndex)}${result.wasDisabled ? " (re-enabled)" : ""} (auto rotation remains enabled)`,
		);
		return 0;
	}

	// Require a plain positive integer. Number.parseInt would silently truncate
	// "1.5" -> 1 (or "2abc" -> 2), selecting a real account from malformed input;
	// reject anything that isn't all digits so the index is unambiguous.
	if (!/^\d+$/.test(indexArg.trim())) {
		(deps.logError ?? console.error)(`Invalid index: ${indexArg}`);
		return 1;
	}
	const parsed = Number.parseInt(indexArg, 10);
	if (!Number.isFinite(parsed) || parsed < 1) {
		(deps.logError ?? console.error)(`Invalid index: ${indexArg}`);
		return 1;
	}

	const targetIndex = parsed - 1;
	const storage = await deps.loadAccounts();
	if (!storage || storage.accounts.length === 0) {
		(deps.logError ?? console.error)("No accounts configured.");
		return 1;
	}

	if (targetIndex < 0 || targetIndex >= storage.accounts.length) {
		(deps.logError ?? console.error)(
			`Index out of range. Valid range: 1-${storage.accounts.length}`,
		);
		return 1;
	}

	const account = storage.accounts[targetIndex];
	if (!account) {
		(deps.logError ?? console.error)(`Account ${parsed} not found.`);
		return 1;
	}

	const { synced, wasDisabled } = await deps.persistAndSyncSelectedAccount({
		storage,
		targetIndex,
		parsed,
		switchReason: "manual",
		clearPin: true,
		bumpAffinityGeneration: true,
	});

	if (!synced) {
		(deps.logWarn ?? console.warn)(
			`Switched account ${parsed} locally, but Codex auth sync did not complete. Multi-auth routing will still use this account.`,
		);
	}

	(deps.logInfo ?? console.log)(
		`Switched to account ${parsed}: ${formatAccountLabel(account, targetIndex)}${wasDisabled ? " (re-enabled)" : ""} (auto rotation remains enabled)`,
	);
	return 0;
}
