import type { AccountManager, ManagedAccount } from "../accounts.js";
import type { ModelFamily } from "../prompts/codex.js";
import type { RuntimePolicyDecision } from "../policy/runtime-policy.js";
import type { SessionAffinityStore } from "../session-affinity.js";

/**
 * `chooseAccount` is a SYNC selector that internally advances the rotation
 * cursor (the session-affinity-preferred branch and the round-robin fallback
 * both call `accountManager.markSwitched(...)`, and the hybrid selector advances
 * its own cursor). It does NOT acquire the routing mutex itself.
 *
 * Concurrency (L4): when `routingMutex === "enabled"`, the proxy hot path runs
 * this whole call AND the subsequent `markSwitchedLocked` commit inside a single
 * `withRoutingMutex` acquisition, so concurrent requests serialize selection +
 * cursor advance and cannot stampede the same account. `withRoutingMutex` is
 * reentrant (AsyncLocalStorage), so the nested `markSwitchedLocked` — and the
 * later one in `persistRuntimeActiveAccount` — run inline without re-acquiring
 * the non-reentrant FIFO queue (no deadlock). In legacy mode the inline
 * `markSwitched` calls below are used unchanged and no lock is taken, so default
 * behavior and perf are identical. See the hot-path caller in
 * `startRuntimeRotationProxy` and the regression in
 * `test/runtime-rotation-proxy.test.ts`.
 */
export function chooseAccount(params: {
	accountManager: AccountManager;
	sessionAffinityStore: SessionAffinityStore | null;
	sessionKey: string | null;
	family: ModelFamily;
	model: string | null;
	attemptedIndexes: ReadonlySet<number>;
	now: number;
	policy: RuntimePolicyDecision | null;
	pinnedIndex: number | null;
	skipReasons?: Map<number, string>;
	stickyBoostByAccount?: Record<number, number>;
	pidOffsetEnabled?: boolean;
	schedulingStrategy?: "hybrid" | "sequential" | "staged";
	globalActiveIndex?: number | null;
	stagedUsageByAccount?: ReadonlyMap<number, number>;
}): ManagedAccount | null {
	const {
		accountManager,
		sessionAffinityStore,
		sessionKey,
		family,
		model,
		attemptedIndexes,
		now,
		policy,
		pinnedIndex,
		skipReasons,
		stickyBoostByAccount,
		pidOffsetEnabled,
		schedulingStrategy,
		globalActiveIndex,
		stagedUsageByAccount,
	} = params;

	// A legacy persisted pin or invocation-scoped `--account` pin overrides
	// every other selection signal. Current manual switch commands clear the
	// legacy pin and update the global active account instead.
	if (typeof pinnedIndex === "number") {
		if (attemptedIndexes.has(pinnedIndex)) {
			skipReasons?.set(pinnedIndex, "already-attempted");
			return null;
		}
		if (pinnedIndex < 0 || pinnedIndex >= accountManager.getAccountCount()) {
			skipReasons?.set(pinnedIndex, "missing");
			return null;
		}
		if (policy?.blockedAccountIndexes.has(pinnedIndex)) {
			skipReasons?.set(pinnedIndex, "policy-blocked");
			return null;
		}
		const pinned = accountManager.getAccountByIndex(pinnedIndex);
		if (!pinned || pinned.enabled === false) {
			skipReasons?.set(pinnedIndex, "disabled");
			return null;
		}
		const reason = accountManager.getAccountRuntimeSkipReason(
			pinnedIndex,
			family,
			model,
		);
		if (reason) {
			skipReasons?.set(pinnedIndex, reason);
			return null;
		}
		return pinned;
	}

	if (schedulingStrategy === "staged") {
		return chooseStagedAccount({
			accountManager,
			family,
			model,
			attemptedIndexes,
			policy,
			skipReasons,
			globalActiveIndex,
			usageByAccount: stagedUsageByAccount,
		});
	}

	// Sequential / drain-first mode (issue #509): the active account governs ALL
	// new requests, so we deliberately SKIP the per-session affinity tier — there
	// is no per-chat stickiness, every request follows the single active account.
	// The manual pin above still wins (handled first). When the active account is
	// exhausted the selector advances to the next available account and earlier
	// accounts reclaim the slot once their quota recovers.
	if (schedulingStrategy === "sequential") {
		const selected = accountManager.getCurrentOrNextForFamilySequential(
			family,
			model,
			policy?.blockedAccountIndexes,
		);
		if (
			selected &&
			!attemptedIndexes.has(selected.index) &&
			!policy?.blockedAccountIndexes.has(selected.index)
		) {
			const reason = accountManager.getAccountRuntimeSkipReason(
				selected.index,
				family,
				model,
			);
			if (!reason) return selected;
			skipReasons?.set(selected.index, reason);
		}

		// Active account was attempted/blocked/skipped this request (e.g. it just
		// rate-limited mid-loop): fall through to the shared linear scan to find
		// the next eligible account to TRY. Pass advanceActivePointer=false so a
		// transient, non-exhausting failure on the active account does not
		// permanently move the drain-first primary — only
		// getCurrentOrNextForFamilySequential advances it, and only on true
		// exhaustion.
		return chooseLinearScanFallback({
			accountManager,
			family,
			model,
			attemptedIndexes,
			policy,
			skipReasons,
			advanceActivePointer: false,
		});
	}

	const preferredIndex = sessionAffinityStore?.getPreferredAccountIndex(sessionKey, now);
	if (
		typeof preferredIndex === "number" &&
		!attemptedIndexes.has(preferredIndex) &&
		!policy?.blockedAccountIndexes.has(preferredIndex)
	) {
		const preferred = accountManager.getAccountByIndex(preferredIndex);
		if (
			preferred) {
			const reason = accountManager.getAccountRuntimeSkipReason(
				preferred.index,
				family,
				model,
			);
			if (reason) {
				skipReasons?.set(preferred.index, reason);
			} else {
			// L4 (deferred): unlocked cursor mutation — see chooseAccount header.
			accountManager.markSwitched(preferred, "rotation", family);
			return preferred;
			}
		}
	}

	const selected = accountManager.getCurrentOrNextForFamilyHybrid(family, model, {
		scoreBoostByAccount: {
			...(policy?.scoreBoostByAccount ?? {}),
			...(stickyBoostByAccount ?? {}),
		},
		// accounts-05: carry the PID-offset distribution into the default-on proxy
		// path too (index.ts already does). Without it, parallel proxy processes can
		// stampede the same account instead of spreading across the pool.
		pidOffsetEnabled,
	});
	if (
		selected &&
		!attemptedIndexes.has(selected.index) &&
		!policy?.blockedAccountIndexes.has(selected.index)
	) {
		const reason = accountManager.getAccountRuntimeSkipReason(
			selected.index,
			family,
			model,
		);
		if (!reason) return selected;
		skipReasons?.set(selected.index, reason);
	}

	return chooseLinearScanFallback({
		accountManager,
		family,
		model,
		attemptedIndexes,
		policy,
		skipReasons,
	});
}

export const STAGED_CEILINGS = [90, 95, 98, 100] as const;

export function getStagedCeiling(params: {
	accountManager: AccountManager;
	family: ModelFamily;
	model: string | null;
	policy: RuntimePolicyDecision | null;
	usageByAccount?: ReadonlyMap<number, number>;
	attemptedIndexes?: ReadonlySet<number>;
}): number {
	const attemptedIndexes = params.attemptedIndexes ?? new Set<number>();
	const readableUsage = params.accountManager
		.getAccountsSnapshot()
		.filter(
			(account) =>
				!attemptedIndexes.has(account.index) &&
				!params.policy?.blockedAccountIndexes.has(account.index) &&
				params.accountManager.getAccountRuntimeSkipReason(
					account.index,
					params.family,
					params.model,
				) === null,
		)
		.map((account) => params.usageByAccount?.get(account.index))
		.filter((value): value is number => typeof value === "number");
	return (
		STAGED_CEILINGS.find((candidate) =>
			readableUsage.some((used) => used < candidate),
		) ?? 100
	);
}

function chooseStagedAccount(params: {
	accountManager: AccountManager;
	family: ModelFamily;
	model: string | null;
	attemptedIndexes: ReadonlySet<number>;
	policy: RuntimePolicyDecision | null;
	skipReasons?: Map<number, string>;
	globalActiveIndex?: number | null;
	usageByAccount?: ReadonlyMap<number, number>;
}): ManagedAccount | null {
	const {
		accountManager,
		family,
		model,
		attemptedIndexes,
		policy,
		skipReasons,
		globalActiveIndex,
		usageByAccount,
	} = params;
	const accounts = accountManager.getAccountsSnapshot();

	const runtimeReason = (index: number): string | null => {
		if (policy?.blockedAccountIndexes.has(index)) return "policy-blocked";
		return accountManager.getAccountRuntimeSkipReason(index, family, model);
	};
	const eligible = (index: number): ManagedAccount | null => {
		if (attemptedIndexes.has(index)) {
			skipReasons?.set(index, "already-attempted");
			return null;
		}
		const reason = runtimeReason(index);
		if (reason) {
			skipReasons?.set(index, reason);
			return null;
		}
		return accountManager.getAccountByIndex(index);
	};

	// Stage progression must be based only on accounts that can actually carry
	// the request. A disabled, policy-blocked, or cooling-down account below the
	// current ceiling must not hold every healthy account at that stage.
	const ceiling = getStagedCeiling({
		accountManager,
		family,
		model,
		policy,
		usageByAccount,
		attemptedIndexes,
	});
	const activeIndex =
		typeof globalActiveIndex === "number" &&
		globalActiveIndex >= 0 &&
		globalActiveIndex < accounts.length
			? globalActiveIndex
			: accounts[0]?.index;
	const active =
		typeof activeIndex === "number" ? eligible(activeIndex) : null;
	if (active) {
		const activeUsage = usageByAccount?.get(active.index);
		if (typeof activeUsage !== "number" || activeUsage < ceiling) {
			// The disk cursor may already match while this long-running manager's
			// in-memory cursor is stale. The manager method is idempotent, so always
			// reconcile memory before a later debounced save snapshots it.
			accountManager.markGloballySwitched(active, "rotation");
			return active;
		}
	}

	const candidates = accounts
		.map((account) => {
			const live = eligible(account.index);
			if (!live) return null;
			const used = usageByAccount?.get(account.index);
			if (typeof used === "number" && used >= ceiling) {
				return null;
			}
			return { account: live, used };
		})
		.filter(
			(
				value,
			): value is { account: ManagedAccount; used: number | undefined } =>
				value !== null,
		)
		.sort((left, right) => {
			const leftUsed = left.used ?? Number.POSITIVE_INFINITY;
			const rightUsed = right.used ?? Number.POSITIVE_INFINITY;
			return leftUsed - rightUsed || left.account.index - right.account.index;
		});
	const selected = candidates[0]?.account ?? null;
	if (selected) {
		accountManager.markGloballySwitched(selected, "rotation");
	}
	return selected;
}

/**
 * Shared linear-scan fallback used by both the hybrid and sequential selection
 * paths in `chooseAccount`. Walks every account in pool order and returns the
 * first one that is not already attempted, not policy-blocked, and has no
 * runtime skip reason (rate-limited / cooling down / circuit-open), recording a
 * skip reason for each rejected candidate. Returns null when no eligible
 * account remains.
 *
 * `advanceActivePointer` (default `true`) controls whether the winner is
 * committed as the new active/cursor position via `markSwitched`. The hybrid
 * path wants this (round-robin advance). The sequential path passes `false`:
 * its within-request fallback only needs an account to TRY this request, and
 * must NOT move `currentAccountIndexByFamily` — otherwise a transient,
 * non-exhausting failure on the active account (which leaves it `isUsable` but
 * present in `attemptedIndexes`) would permanently switch the drain-first
 * primary even though it was never exhausted (issue #509 regression caught in
 * review). In sequential mode only `getCurrentOrNextForFamilySequential` is
 * allowed to advance the active pointer, and only on true exhaustion.
 */
function chooseLinearScanFallback(params: {
	accountManager: AccountManager;
	family: ModelFamily;
	model: string | null;
	attemptedIndexes: ReadonlySet<number>;
	policy: RuntimePolicyDecision | null;
	skipReasons?: Map<number, string>;
	advanceActivePointer?: boolean;
}): ManagedAccount | null {
	const {
		accountManager,
		family,
		model,
		attemptedIndexes,
		policy,
		skipReasons,
		advanceActivePointer = true,
	} = params;

	for (const account of accountManager.getAccountsSnapshot()) {
		if (attemptedIndexes.has(account.index)) {
			skipReasons?.set(account.index, "already-attempted");
			continue;
		}
		if (policy?.blockedAccountIndexes.has(account.index)) {
			skipReasons?.set(account.index, "policy-blocked");
			continue;
		}
		const reason = accountManager.getAccountRuntimeSkipReason(
			account.index,
			family,
			model,
		);
		if (!reason) {
			const live = accountManager.getAccountByIndex(account.index);
			if (!live) continue;
			// L4 (deferred): unlocked cursor mutation — see chooseAccount header.
			// Skipped in sequential mode (advanceActivePointer=false) so a
			// within-request retry never reassigns the drain-first primary.
			if (advanceActivePointer) {
				accountManager.markSwitched(live, "rotation", family);
			}
			return live;
		}
		skipReasons?.set(account.index, reason);
	}

	return null;
}
