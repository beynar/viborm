import { type CacheEntry, INVALIDATE, SERVE, scopedKey } from "@cache/driver";
import { MemoryCache } from "@cache/drivers/memory";
import { staleWhileRevalidate } from "@cache/revalidate";
import { getEntry, markRevalidating, setEntry } from "@cache/storage";
import { parseTTL } from "@cache/ttl";
import { stableStringify } from "@extensions/key";
import type { Clock } from "@src/clock";
import { createTestClock } from "@tests/fixtures/test-clock";
import { describe, expect, it } from "vitest";

class ClockedMemory extends MemoryCache {
  protected override readonly clock: Clock;
  constructor(clock: Clock, maxEntries = 1024) {
    super({ maxEntries });
    this.clock = clock;
  }
}
class AliasedMemory extends ClockedMemory {
  alias?: string;
  protected override async set<T>(
    key: string,
    ttl: number,
    entry: CacheEntry<T>
  ): Promise<void> {
    this.alias ??= key;
    await super.set(key, ttl, entry);
  }
  protected override get<T>(key: string): Promise<CacheEntry<T> | null> {
    return super.get<T>(this.alias ?? key);
  }
}
/** A serve codec whose stored form is the answer: the number `execute` gave. */
const codec = (execute: () => Promise<number>) => {
  let last = 0;
  return {
    run: async () => (last = await execute()),
    snapshot: () => last,
    materialize(value: unknown): number {
      if (typeof value !== "number") throw new Error("bad snapshot");
      return value;
    },
  };
};
function reader(
  cache: MemoryCache,
  pending: Promise<unknown>[],
  swr: number | false = false
) {
  const scope = "viborm:cache:adversarial";
  return {
    scope,
    read: (args: unknown, execute: () => Promise<number>) =>
      cache[SERVE]({
        revalidate: staleWhileRevalidate,
        id: stableStringify(["post", "count", args]),
        codec: codec(execute),
        read: { ttlMs: 10, swr, bypass: false },
        namespace: scope,
        waitUntil: (p) => pending.push(p),
        model: "post",
        operation: "count",
        origin: {},
        database: { dialect: "sqlite", namespace: undefined, driverName: "t" },
      }),
  };
}

describe("adversarial cache boundaries", () => {
  it("bounds memory by LRU entries and owns only one sweep timer", async () => {
    const clock = createTestClock();
    const cache = new ClockedMemory(clock, 2);
    await setEntry(cache, "a", 1, { ttl: 3_000_000_000 });
    await setEntry(cache, "b", 2, { ttl: 3_000_000_000 });
    expect(clock.pendingCount()).toBe(1);
    expect((await getEntry(cache, "a"))?.value).toBe(1);
    await setEntry(cache, "c", 3, { ttl: 3_000_000_000 });
    expect(await getEntry(cache, "b")).toBeNull();
    expect((await getEntry(cache, "c"))?.value).toBe(3);
    clock.advance(60_000);
    expect(clock.pendingCount()).toBe(1);
    await cache.disconnect();
    expect(clock.pendingCount()).toBe(0);
  });
  it("rejects aliased hash lookups by exact identity", async () => {
    const cache = new AliasedMemory(createTestClock());
    const pending: Promise<unknown>[] = [];
    const { read } = reader(cache, pending);
    expect(await read({ where: { id: 1 } }, async () => 11)).toBe(11);
    await Promise.all(pending.splice(0));
    expect(await read({ where: { id: 2 } }, async () => 22)).toBe(22);
    await Promise.all(pending.splice(0));
    await cache.disconnect();
  });
  it("does not serve a stale entry beyond the logical storage window", async () => {
    const clock = createTestClock();
    const pending: Promise<unknown>[] = [];
    // This backend intentionally retains data beyond storage TTL, as KV's minimum TTL does.
    class RetainedMemory extends ClockedMemory {
      protected override set<T>(
        key: string,
        _ttl: number,
        entry: CacheEntry<T>
      ): Promise<void> {
        return super.set(key, 60_000, entry);
      }
    }
    const cache = new RetainedMemory(clock);
    const { read } = reader(cache, pending, 20);
    await read({}, async () => 1);
    await Promise.all(pending.splice(0));
    clock.advance(21);
    expect(await read({}, async () => 2)).toBe(2);
    await Promise.all(pending.splice(0));
    await cache.disconnect();
  });
  it("suppresses a query fill begun before durable invalidation", async () => {
    const cache = new ClockedMemory(createTestClock());
    const pending: Promise<unknown>[] = [];
    const { scope, read } = reader(cache, pending);
    let resolve!: (value: number) => void;
    let started!: () => void;
    const begun = new Promise<void>((r) => {
      started = r;
    });
    const old = read(
      {},
      () =>
        new Promise<number>((r) => {
          resolve = r;
          started();
        })
    );
    await begun;
    await cache[INVALIDATE]("", undefined, undefined, (key) =>
      scopedKey(scope, key)
    );
    resolve(1);
    expect(await old).toBe(1);
    await Promise.all(pending.splice(0));
    expect(await read({}, async () => 2)).toBe(2);
    await Promise.all(pending.splice(0));
    await cache.disconnect();
  });
  it("cleans a backend fill that finishes after invalidation", async () => {
    const clock = createTestClock();
    const pending: Promise<unknown>[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let announce!: () => void;
    const started = new Promise<void>((r) => {
      announce = r;
    });
    class PausedMemory extends ClockedMemory {
      first = true;
      protected override async set<T>(
        key: string,
        ttl: number,
        entry: CacheEntry<T>
      ): Promise<void> {
        if (this.first) {
          this.first = false;
          announce();
          await gate;
        }
        await super.set(key, ttl, entry);
      }
    }
    const cache = new PausedMemory(clock);
    const { scope, read } = reader(cache, pending);
    expect(await read({}, async () => 1)).toBe(1);
    await started;
    await cache[INVALIDATE]("", undefined, undefined, (key) =>
      scopedKey(scope, key)
    );
    release();
    await Promise.all(pending.splice(0));
    expect(await read({}, async () => 2)).toBe(2);
    await Promise.all(pending.splice(0));
    await cache.disconnect();
  });
  it("expires retained revalidation markers by their own age", async () => {
    const clock = createTestClock();
    class RetainedMemory extends ClockedMemory {
      protected override set<T>(
        key: string,
        _ttl: number,
        entry: CacheEntry<T>
      ): Promise<void> {
        return super.set(key, 60_000, entry);
      }
    }
    const cache = new RetainedMemory(clock);
    expect(await markRevalidating(cache, "row")).toBe(true);
    expect(await markRevalidating(cache, "row")).toBe(false);
    clock.advance(30_001);
    expect(await markRevalidating(cache, "row")).toBe(true);
    await cache.disconnect();
  });
  it("defaults durable invalidation to the complete bound scope", async () => {
    const cache = new ClockedMemory(createTestClock());
    const pending: Promise<unknown>[] = [];
    const { scope, read } = reader(cache, pending);
    await read({}, async () => 1);
    await Promise.all(pending.splice(0));
    await cache[INVALIDATE]("", undefined, undefined, (key) =>
      scopedKey(scope, key)
    );
    expect(await read({}, async () => 2)).toBe(2);
    await Promise.all(pending.splice(0));
    await cache.disconnect();
  });
  it("refuses non-finite and overflowing TTL", () => {
    expect(() => parseTTL(Number.POSITIVE_INFINITY)).toThrow();
    expect(() => parseTTL("999999999999999999days")).toThrow();
  });
  it("keys the maxEntries option through non-fresh public construction", () => {
    const good = { maxEntries: 2 };
    new MemoryCache(good);
    const bad = { maxEntries: 2, maxEntires: 3 };
    const probe = () => {
      // @ts-expect-error a typo beside the real key is structurally refused
      new MemoryCache(bad);
    };
    expect(probe).toBeTypeOf("function");
  });

  it("skips materializing expired retained entries and refills on miss", async () => {
    const clock = createTestClock();
    class RetainedMemory extends ClockedMemory {
      seedRaw<T>(
        key: string,
        ttl: number,
        entry: CacheEntry<T>
      ): Promise<void> {
        return super.set(key, ttl, entry);
      }
      protected override set<T>(
        key: string,
        _ttl: number,
        entry: CacheEntry<T>
      ): Promise<void> {
        return super.set(key, 60_000, entry);
      }
    }
    const cache = new RetainedMemory(clock);
    const scope = "viborm:cache:expired-materialize";
    const id = stableStringify(["post", "count", {}]);
    const storageKey = scopedKey(scope, id);
    // Write a retained entry with a malformed payload (not a number) whose TTL will expire.
    await cache.seedRaw(storageKey, 60_000, {
      value: { broken: true },
      createdAt: clock.now(),
      ttl: 60_000,
    });
    clock.advance(50);

    let materialized = 0;
    const pending: Promise<unknown>[] = [];
    const result = await cache[SERVE]({
      revalidate: staleWhileRevalidate,
      id,
      codec: {
        run: async () => 42,
        snapshot: () => 42,
        materialize(value: unknown): number {
          materialized++;
          if (typeof value !== "number") throw new Error("bad snapshot");
          return value;
        },
      },
      read: { ttlMs: 10, swr: false, bypass: false },
      namespace: scope,
      waitUntil: (p) => pending.push(p),
      model: "post",
      operation: "count",
      origin: {},
      database: { dialect: "sqlite", namespace: undefined, driverName: "t" },
    });
    await Promise.all(pending);
    expect(result).toBe(42);
    expect(materialized).toBe(0);
    await cache.disconnect();
  });
});
