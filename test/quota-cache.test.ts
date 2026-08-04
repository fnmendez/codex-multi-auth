import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

function makeErrnoError(
  message: string,
  code: "EBUSY" | "EPERM",
): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

describe("quota cache", () => {
  let tempDir: string;
  let originalDir: string | undefined;

  beforeEach(async () => {
    originalDir = process.env.CODEX_MULTI_AUTH_DIR;
    tempDir = await fs.mkdtemp(join(tmpdir(), "codex-multi-auth-quota-"));
    process.env.CODEX_MULTI_AUTH_DIR = tempDir;
    vi.resetModules();
  });

  afterEach(async () => {
    if (originalDir === undefined) {
      delete process.env.CODEX_MULTI_AUTH_DIR;
    } else {
      process.env.CODEX_MULTI_AUTH_DIR = originalDir;
    }
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("returns empty cache by default", async () => {
    const { loadQuotaCache } = await import("../lib/quota-cache.js");
    const data = await loadQuotaCache();
    expect(data).toEqual({ byAccountId: {}, byEmail: {} });
  });

  it("saves and reloads quota entries", async () => {
    const { loadQuotaCache, saveQuotaCache, getQuotaCachePath } =
      await import("../lib/quota-cache.js");

    await saveQuotaCache({
      byAccountId: {
        acc_1: {
          updatedAt: Date.now(),
          status: 200,
          model: "gpt-5-codex",
          planType: "plus",
          primary: { usedPercent: 40, windowMinutes: 300 },
          secondary: { usedPercent: 20, windowMinutes: 10080 },
        },
      },
      byEmail: {},
    });

    const loaded = await loadQuotaCache();
    expect(loaded.byAccountId.acc_1?.primary.usedPercent).toBe(40);

    const fileContent = await fs.readFile(getQuotaCachePath(), "utf8");
    expect(fileContent).toContain('"version": 1');
  });

  it("stages atomic writes through tempPathFor and leaves no .tmp behind", async () => {
    // End-to-end check of the staging contract this PR centralizes: the save
    // must write a sibling named by tempPathFor (<target>.<pid>.<ms>.<hex8>.tmp,
    // crypto-backed nonce), rename it onto the target, and leave the directory
    // free of staging leftovers.
    const renameSpy = vi.spyOn(fs, "rename");
    try {
      const { saveQuotaCache, getQuotaCachePath } =
        await import("../lib/quota-cache.js");

      await saveQuotaCache({ byAccountId: {}, byEmail: {} });

      const cachePath = getQuotaCachePath();
      const renameCall = renameSpy.mock.calls.find(
        ([, dest]) => String(dest) === cachePath,
      );
      expect(renameCall).toBeDefined();
      const stagedPath = String(renameCall?.[0]);
      expect(stagedPath.startsWith(`${cachePath}.`)).toBe(true);
      expect(stagedPath).toMatch(
        new RegExp(`\\.${process.pid}\\.\\d+\\.[0-9a-f]{8}\\.tmp$`),
      );

      const leftovers = (await fs.readdir(tempDir)).filter((name) =>
        name.endsWith(".tmp"),
      );
      expect(leftovers).toEqual([]);
      await expect(fs.readFile(cachePath, "utf8")).resolves.toContain(
        '"version": 1',
      );
    } finally {
      renameSpy.mockRestore();
    }
  });

  it("keeps the cache directory owner-only (0o700) on POSIX", async () => {
    // The quota cache sits alongside at-rest secrets; the dir must not be
    // world-listable. mode is a no-op on win32 (ACL-based), so skip there.
    if (process.platform === "win32") return;
    // beforeEach already created tempDir, so this exercises the chmod-on-an-
    // EXISTING-dir path (mkdir's mode only applies to a fresh dir). Loosen it to
    // 0o755 first; if saveQuotaCache failed to re-assert 0o700 the test fails.
    await fs.chmod(tempDir, 0o755);
    const { saveQuotaCache } = await import("../lib/quota-cache.js");
    await saveQuotaCache({ byAccountId: {}, byEmail: {} });
    const stats = await fs.stat(tempDir);
    // Low 9 perm bits should be rwx------ (0o700).
    expect(stats.mode & 0o777).toBe(0o700);
  });

  it("ignores cache files with unsupported version", async () => {
    const { loadQuotaCache, getQuotaCachePath } =
      await import("../lib/quota-cache.js");
    await fs.writeFile(
      getQuotaCachePath(),
      JSON.stringify({
        version: 2,
        byAccountId: {
          acc_1: {
            updatedAt: Date.now(),
            status: 200,
            model: "gpt-5-codex",
            primary: { usedPercent: 10 },
            secondary: { usedPercent: 5 },
          },
        },
        byEmail: {},
      }),
      "utf8",
    );

    const loaded = await loadQuotaCache();
    expect(loaded).toEqual({ byAccountId: {}, byEmail: {} });
  });

  it("retries transient EBUSY while loading cache", async () => {
    const { loadQuotaCache, getQuotaCachePath } =
      await import("../lib/quota-cache.js");
    await fs.writeFile(
      getQuotaCachePath(),
      JSON.stringify({
        version: 1,
        byAccountId: {
          acc_1: {
            updatedAt: Date.now(),
            status: 200,
            model: "gpt-5-codex",
            primary: { usedPercent: 10 },
            secondary: { usedPercent: 5 },
          },
        },
        byEmail: {},
      }),
      "utf8",
    );

    const realRead = fs.readFile.bind(fs);
    let attempts = 0;
    const readSpy = vi.spyOn(fs, "readFile");
    readSpy.mockImplementation(async (...args) => {
      if (String(args[0]) === getQuotaCachePath()) {
        attempts += 1;
        if (attempts === 1) {
          const error = new Error("busy") as NodeJS.ErrnoException;
          error.code = "EBUSY";
          throw error;
        }
      }
      return realRead(...args);
    });

    try {
      const loaded = await loadQuotaCache();
      expect(loaded.byAccountId.acc_1?.model).toBe("gpt-5-codex");
      expect(attempts).toBe(2);
    } finally {
      readSpy.mockRestore();
    }
  });

  it.each(["EBUSY", "EPERM"] as const)(
    "retries atomic rename on transient %s errors",
    async (code) => {
      const { saveQuotaCache, loadQuotaCache } =
        await import("../lib/quota-cache.js");
      const realRename = fs.rename;
      const renameSpy = vi.spyOn(fs, "rename");
      let attempts = 0;
      renameSpy.mockImplementation(async (...args) => {
        attempts += 1;
        if (attempts < 3) {
          const error = new Error(
            `rename failed: ${code}`,
          ) as NodeJS.ErrnoException;
          error.code = code;
          throw error;
        }
        return realRename(...args);
      });

      try {
        await saveQuotaCache({
          byAccountId: {
            acc_1: {
              updatedAt: Date.now(),
              status: 200,
              model: "gpt-5-codex",
              primary: { usedPercent: 40, windowMinutes: 300 },
              secondary: { usedPercent: 20, windowMinutes: 10080 },
            },
          },
          byEmail: {},
        });
        const loaded = await loadQuotaCache();
        expect(loaded.byAccountId.acc_1?.model).toBe("gpt-5-codex");
        expect(attempts).toBe(3);
      } finally {
        renameSpy.mockRestore();
      }
    },
  );

  it("keeps the cache file valid across concurrent save retries", async () => {
    vi.resetModules();
    const warnMock = vi.fn();
    vi.doMock("../lib/logger.js", () => ({
      logWarn: warnMock,
    }));
    const payload = {
      byAccountId: {
        acc_1: {
          updatedAt: Date.now(),
          status: 200,
          model: "gpt-5-codex",
          planType: "plus",
          primary: { usedPercent: 40, windowMinutes: 300 },
          secondary: { usedPercent: 20, windowMinutes: 10080 },
        },
      },
      byEmail: {
        "owner@example.com": {
          updatedAt: Date.now(),
          status: 200,
          model: "gpt-5-codex",
          planType: "plus",
          primary: { usedPercent: 40, windowMinutes: 300 },
          secondary: { usedPercent: 20, windowMinutes: 10080 },
        },
      },
    };
    let renameSpy: ReturnType<typeof vi.spyOn> | undefined;

    try {
      const { getQuotaCachePath, loadQuotaCache, saveQuotaCache } =
        await import("../lib/quota-cache.js");
      const realRename = fs.rename.bind(fs);
      renameSpy = vi.spyOn(fs, "rename");
      let attempts = 0;
      const retryableAttempts = new Map<number, "EBUSY" | "EPERM">([
        [1, "EBUSY"],
        [2, "EPERM"],
        [4, "EBUSY"],
        [5, "EPERM"],
      ]);
      renameSpy.mockImplementation(async (...args) => {
        attempts += 1;
        const code = retryableAttempts.get(attempts);
        if (code) {
          throw makeErrnoError(`rename failed: ${code}`, code);
        }
        return realRename(...args);
      });

      await Promise.all(
        Array.from({ length: 4 }, () => saveQuotaCache(payload)),
      );

      const raw = await fs.readFile(getQuotaCachePath(), "utf8");
      expect(() => JSON.parse(raw)).not.toThrow();
      expect(JSON.parse(raw)).toEqual({
        version: 1,
        byAccountId: payload.byAccountId,
        byEmail: payload.byEmail,
      });
      await expect(loadQuotaCache()).resolves.toEqual(payload);
      expect(attempts).toBeGreaterThan(4);
      expect(warnMock).not.toHaveBeenCalled();

      const entries = await fs.readdir(tempDir);
      expect(entries.some((entry) => entry.endsWith(".tmp"))).toBe(false);
    } finally {
      renameSpy?.mockRestore();
      vi.doUnmock("../lib/logger.js");
    }
  });

  it("retires a stale lock by atomic rename before writing", async () => {
    const { getQuotaCachePath, saveQuotaCache } =
      await import("../lib/quota-cache.js");
    const lockPath = `${getQuotaCachePath()}.lock`;
    await fs.writeFile(lockPath, "stale-owner\n", { mode: 0o600 });
    const staleTime = new Date(Date.now() - 20_000);
    await fs.utimes(lockPath, staleTime, staleTime);

    await saveQuotaCache({ byAccountId: {}, byEmail: {} });

    await expect(fs.stat(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
    const entries = await fs.readdir(tempDir);
    expect(entries.some((entry) => entry.includes(".lock.stale-"))).toBe(false);
  });

  it("never replaces a new quota lock when stale retirement loses the race", async () => {
    const warnMock = vi.fn();
    vi.doMock("../lib/logger.js", () => ({ logWarn: warnMock }));
    const { getQuotaCachePath, saveQuotaCache } =
      await import("../lib/quota-cache.js");
    const lockPath = `${getQuotaCachePath()}.lock`;
    await fs.writeFile(lockPath, "999999999:stale-owner\n", { mode: 0o600 });
    const staleTime = new Date(Date.now() - 20_000);
    await fs.utimes(lockPath, staleTime, staleTime);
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
      await saveQuotaCache({ byAccountId: {}, byEmail: {} });

      await expect(fs.readFile(lockPath, "utf8")).resolves.toBe(
        `${process.pid}:third-owner\n`,
      );
      const entries = await fs.readdir(tempDir);
      expect(entries.some((entry) => entry.includes(".lock.stale-"))).toBe(true);
      expect(warnMock).toHaveBeenCalledWith(
        expect.stringContaining("Timed out acquiring quota-cache.json lock"),
      );
    } finally {
      renameSpy.mockRestore();
      vi.doUnmock("../lib/logger.js");
    }
  });

  it("cleans up temp files when rename keeps failing", async () => {
    const { saveQuotaCache } = await import("../lib/quota-cache.js");
    const renameSpy = vi.spyOn(fs, "rename");
    const unlinkSpy = vi.spyOn(fs, "unlink");
    renameSpy.mockImplementation(async () => {
      const error = new Error("locked") as NodeJS.ErrnoException;
      error.code = "EPERM";
      throw error;
    });

    try {
      await saveQuotaCache({
        byAccountId: {
          acc_1: {
            updatedAt: Date.now(),
            status: 200,
            model: "gpt-5-codex",
            primary: { usedPercent: 40, windowMinutes: 300 },
            secondary: { usedPercent: 20, windowMinutes: 10080 },
          },
        },
        byEmail: {},
      });

      expect(unlinkSpy).toHaveBeenCalledTimes(1);
      const entries = await fs.readdir(tempDir);
      expect(entries.some((entry) => entry.endsWith(".tmp"))).toBe(false);
    } finally {
      unlinkSpy.mockRestore();
      renameSpy.mockRestore();
    }
  });

  it("logs sanitized cache filename for load/save failures", async () => {
    vi.resetModules();
    const warnMock = vi.fn();
    vi.doMock("../lib/logger.js", () => ({
      logWarn: warnMock,
    }));
    try {
      const { getQuotaCachePath, loadQuotaCache, saveQuotaCache } =
        await import("../lib/quota-cache.js");
      await fs.writeFile(getQuotaCachePath(), "{}", "utf8");

      const readSpy = vi.spyOn(fs, "readFile");
      readSpy.mockRejectedValueOnce(new Error("read failed"));
      await loadQuotaCache();
      readSpy.mockRestore();

      const renameSpy = vi.spyOn(fs, "rename");
      renameSpy.mockImplementation(async () => {
        const error = new Error("rename failed") as NodeJS.ErrnoException;
        error.code = "EIO";
        throw error;
      });
      await saveQuotaCache({ byAccountId: {}, byEmail: {} });
      renameSpy.mockRestore();

      const logMessages = warnMock.mock.calls.map((args) => String(args[0]));
      expect(
        logMessages.some((message) => message.includes("quota-cache.json")),
      ).toBe(true);
      expect(logMessages.some((message) => message.includes(tempDir))).toBe(
        false,
      );
    } finally {
      vi.doUnmock("../lib/logger.js");
    }
  });
  it("normalizes mixed valid and invalid cached entries", async () => {
    const { loadQuotaCache, getQuotaCachePath } =
      await import("../lib/quota-cache.js");
    await fs.writeFile(
      getQuotaCachePath(),
      JSON.stringify({
        version: 1,
        byAccountId: {
          "": {
            updatedAt: Date.now(),
            status: 200,
            model: "should-be-dropped",
            primary: {},
            secondary: {},
          },
          good: {
            updatedAt: Date.now(),
            status: 200,
            model: " gpt-5-codex ",
            planType: "plus",
            primary: {
              usedPercent: 55,
              windowMinutes: 60,
              resetAtMs: Date.now() + 1_000,
            },
            secondary: { usedPercent: 10, windowMinutes: 10_080 },
          },
          badType: "not-an-entry",
          missingUpdated: {
            status: 200,
            model: "missing-updated",
            primary: {},
            secondary: {},
          },
          nonStringModel: {
            updatedAt: Date.now(),
            status: 200,
            model: 123,
            primary: {},
            secondary: {},
          },
          invalidWindow: {
            updatedAt: Date.now(),
            status: 200,
            model: " model-edge ",
            planType: 123,
            primary: "invalid-window",
            secondary: {
              usedPercent: "bad",
              windowMinutes: 120,
              resetAtMs: Infinity,
            },
          },
        },
        byEmail: [],
      }),
      "utf8",
    );

    const loaded = await loadQuotaCache();
    expect(Object.keys(loaded.byAccountId)).toEqual(["good", "invalidWindow"]);
    expect(loaded.byAccountId.good?.model).toBe("gpt-5-codex");
    expect(loaded.byAccountId.good?.planType).toBe("plus");
    expect(loaded.byAccountId.invalidWindow?.planType).toBeUndefined();
    expect(loaded.byAccountId.invalidWindow?.primary).toEqual({});
    expect(loaded.byAccountId.invalidWindow?.secondary).toEqual({
      windowMinutes: 120,
    });
    expect(loaded.byEmail).toEqual({});
  });

  it("returns empty cache when parsed payload is not an object", async () => {
    const { loadQuotaCache, getQuotaCachePath } =
      await import("../lib/quota-cache.js");
    await fs.writeFile(getQuotaCachePath(), "[]", "utf8");

    const loaded = await loadQuotaCache();
    expect(loaded).toEqual({ byAccountId: {}, byEmail: {} });
  });

  it("logs stringified non-Error load/save failures", async () => {
    vi.resetModules();
    const warnMock = vi.fn();
    vi.doMock("../lib/logger.js", () => ({
      logWarn: warnMock,
    }));
    try {
      const { getQuotaCachePath, loadQuotaCache, saveQuotaCache } =
        await import("../lib/quota-cache.js");
      await fs.writeFile(getQuotaCachePath(), "{}", "utf8");

      const readSpy = vi.spyOn(fs, "readFile");
      readSpy.mockRejectedValueOnce("string-read-failure");
      await loadQuotaCache();
      readSpy.mockRestore();

      const mkdirSpy = vi.spyOn(fs, "mkdir");
      mkdirSpy.mockRejectedValueOnce("mkdir-string-failure");
      await saveQuotaCache({ byAccountId: {}, byEmail: {} });
      mkdirSpy.mockRestore();

      const messages = warnMock.mock.calls.map((args) => String(args[0]));
      expect(
        messages.some((message) => message.includes("string-read-failure")),
      ).toBe(true);
      expect(
        messages.some((message) => message.includes("mkdir-string-failure")),
      ).toBe(true);
    } finally {
      vi.doUnmock("../lib/logger.js");
    }
  });

  it("retries transient EACCES while loading cache", async () => {
    const { loadQuotaCache, getQuotaCachePath } =
      await import("../lib/quota-cache.js");
    await fs.writeFile(
      getQuotaCachePath(),
      JSON.stringify({
        version: 1,
        byAccountId: {
          acc_1: {
            updatedAt: Date.now(),
            status: 200,
            model: "gpt-5-codex",
            primary: { usedPercent: 12 },
            secondary: { usedPercent: 7 },
          },
        },
        byEmail: {},
      }),
      "utf8",
    );

    const realRead = fs.readFile.bind(fs);
    let attempts = 0;
    const readSpy = vi.spyOn(fs, "readFile");
    readSpy.mockImplementation(async (...args) => {
      if (String(args[0]) === getQuotaCachePath()) {
        attempts += 1;
        if (attempts === 1) {
          const error = new Error("permission denied") as NodeJS.ErrnoException;
          error.code = "EACCES";
          throw error;
        }
      }
      return realRead(...args);
    });

    try {
      const loaded = await loadQuotaCache();
      expect(loaded.byAccountId.acc_1?.model).toBe("gpt-5-codex");
      expect(attempts).toBeGreaterThan(1);
    } finally {
      readSpy.mockRestore();
    }
  });

  it("retries atomic rename on transient ENOTEMPTY errors", async () => {
    const { saveQuotaCache, loadQuotaCache } =
      await import("../lib/quota-cache.js");
    const realRename = fs.rename.bind(fs);
    let attempts = 0;
    const renameSpy = vi.spyOn(fs, "rename");
    renameSpy.mockImplementation(async (...args) => {
      attempts += 1;
      if (attempts === 1) {
        const error = new Error("dir not empty") as NodeJS.ErrnoException;
        error.code = "ENOTEMPTY";
        throw error;
      }
      return realRename(...args);
    });

    try {
      await saveQuotaCache({
        byAccountId: {
          acc_1: {
            updatedAt: Date.now(),
            status: 200,
            model: "gpt-5-codex",
            primary: { usedPercent: 40, windowMinutes: 300 },
            secondary: { usedPercent: 20, windowMinutes: 10080 },
          },
        },
        byEmail: {},
      });
      const loaded = await loadQuotaCache();
      expect(loaded.byAccountId.acc_1?.model).toBe("gpt-5-codex");
      expect(attempts).toBeGreaterThan(1);
    } finally {
      renameSpy.mockRestore();
    }
  });

  it("serializes concurrent saves so the last write wins", async () => {
    const { saveQuotaCache, loadQuotaCache, getQuotaCachePath } =
      await import("../lib/quota-cache.js");

    const makePayload = (usedPercent: number, updatedAt: number) => ({
      byAccountId: {
        acc_1: {
          updatedAt,
          status: 200,
          model: "gpt-5-codex",
          planType: "plus",
          primary: { usedPercent, windowMinutes: 300 },
          secondary: { usedPercent: 5, windowMinutes: 10080 },
        },
      },
      byEmail: {},
    });

    // Fire two writes back-to-back without awaiting the first; the internal
    // quotaCacheWriteQueue serializes them so the second (last) call wins and
    // the file is never left torn/interleaved.
    const first = saveQuotaCache(makePayload(11, 100));
    const second = saveQuotaCache(makePayload(99, 200));
    await Promise.all([first, second]);

    const raw = await fs.readFile(getQuotaCachePath(), "utf8");
    expect(() => JSON.parse(raw)).not.toThrow();
    const loaded = await loadQuotaCache();
    expect(loaded.byAccountId.acc_1?.primary.usedPercent).toBe(99);
  });

  it("upserts runtime snapshots by identity without letting stale writers win", async () => {
    const { upsertQuotaCacheEntry, loadQuotaCache } =
      await import("../lib/quota-cache.js");
    const newer = {
      updatedAt: 200,
      status: 200,
      model: "gpt-5-codex",
      primary: { usedPercent: 91, windowMinutes: 300 },
      secondary: { usedPercent: 22, windowMinutes: 10080 },
    };
    await upsertQuotaCacheEntry({
      accountId: "acc_1",
      email: "USER@EXAMPLE.COM",
      entry: newer,
    });
    await upsertQuotaCacheEntry({
      accountId: "acc_1",
      email: "user@example.com",
      entry: { ...newer, updatedAt: 100, primary: { usedPercent: 10 } },
    });

    const loaded = await loadQuotaCache();
    expect(loaded.byAccountId.acc_1?.primary.usedPercent).toBe(91);
    expect(loaded.byEmail["user@example.com"]).toBeUndefined();
  });

  it("merges disjoint concurrent snapshots and honors deletion tombstones", async () => {
    const { saveQuotaCache, loadQuotaCache } =
      await import("../lib/quota-cache.js");
    const entry = (updatedAt: number, usedPercent: number) => ({
      updatedAt,
      status: 200,
      model: "gpt-5-codex",
      primary: { usedPercent },
      secondary: {},
    });
    await saveQuotaCache({
      byAccountId: { concurrent: entry(200, 80) },
      byEmail: {},
    });
    await saveQuotaCache({
      byAccountId: { probe: entry(150, 20) },
      byEmail: {},
    });
    let loaded = await loadQuotaCache();
    expect(loaded.byAccountId.concurrent?.primary.usedPercent).toBe(80);
    expect(loaded.byAccountId.probe?.primary.usedPercent).toBe(20);

    await saveQuotaCache({
      byAccountId: {},
      byEmail: {},
      deletedAtByAccountId: { concurrent: 300 },
    });
    await saveQuotaCache({
      byAccountId: { concurrent: entry(250, 10) },
      byEmail: {},
    });
    loaded = await loadQuotaCache();
    expect(loaded.byAccountId.concurrent).toBeUndefined();
    expect(loaded.deletedAtByAccountId?.concurrent).toBe(300);
  });

  it("uses only unambiguous identities for runtime upserts", async () => {
    const { upsertQuotaCacheEntry, loadQuotaCache } =
      await import("../lib/quota-cache.js");
    const accounts = [
      { accountId: "shared", email: "alpha@example.com" },
      { accountId: "shared", email: "beta@example.com" },
    ];
    await upsertQuotaCacheEntry({
      accountId: "shared",
      email: "alpha@example.com",
      accounts,
      entry: {
        updatedAt: 400,
        status: 200,
        model: "gpt-5-codex",
        primary: { usedPercent: 42 },
        secondary: {},
      },
    });
    const loaded = await loadQuotaCache();
    expect(loaded.byAccountId.shared).toBeUndefined();
    expect(loaded.byEmail["alpha@example.com"]?.primary.usedPercent).toBe(42);
    expect(loaded.byEmail["beta@example.com"]).toBeUndefined();
    expect(loaded.deletedAtByAccountId?.shared).toEqual(expect.any(Number));
  });

  it("tombstones an obsolete email key when runtime can use a unique account id", async () => {
    const { upsertQuotaCacheEntry, loadQuotaCache } =
      await import("../lib/quota-cache.js");
    await upsertQuotaCacheEntry({
      accountId: "unique-id",
      email: "unique@example.com",
      accounts: [{ accountId: "unique-id", email: "unique@example.com" }],
      entry: {
        updatedAt: 500,
        status: 200,
        model: "gpt-5-codex",
        primary: { usedPercent: 12 },
        secondary: {},
      },
    });
    const loaded = await loadQuotaCache();
    expect(loaded.byAccountId["unique-id"]?.primary.usedPercent).toBe(12);
    expect(loaded.byEmail["unique@example.com"]).toBeUndefined();
    expect(loaded.deletedAtByEmail?.["unique@example.com"]).toEqual(
      expect.any(Number),
    );
  });

  it("flushes fire-and-forget runtime upserts before shutdown", async () => {
    const { flushQuotaCacheWrites, loadQuotaCache, upsertQuotaCacheEntry } =
      await import("../lib/quota-cache.js");
    void upsertQuotaCacheEntry({
      accountId: "acc_shutdown",
      entry: {
        updatedAt: Date.now(),
        status: 200,
        model: "gpt-5-codex",
        primary: { usedPercent: 42, windowMinutes: 300 },
        secondary: {},
      },
    });

    await flushQuotaCacheWrites();

    const loaded = await loadQuotaCache();
    expect(loaded.byAccountId.acc_shutdown?.primary.usedPercent).toBe(42);
  });
});
