import { PostgresDriver, vibormTypes } from "@drivers/postgres";
import {
  type DriverTransactionOptions,
  readSuppressedFailures,
} from "@drivers/shared";
import postgres from "postgres";
import { afterEach, describe, expect, it, vi } from "vitest";

class BeginProbe extends PostgresDriver {
  invoke(
    client: postgres.Sql<Record<string, unknown>>,
    callback: (tx: postgres.TransactionSql) => Promise<string>,
    options?: DriverTransactionOptions
  ): Promise<string> {
    return this.transaction(client, callback, undefined, options);
  }
}

function fixture() {
  const client = postgres({ types: vibormTypes });
  const release = vi.fn();
  const lease = Object.assign(postgres({ types: vibormTypes }), {
    release,
    savepoint: () => {
      throw new Error("Unexpected savepoint in the controlled BEGIN fixture");
    },
    prepare: () => {
      throw new Error("Unexpected prepare in the controlled BEGIN fixture");
    },
    rollback: () =>
      Promise.reject(
        new Error("Unexpected rollback in the controlled BEGIN fixture")
      ),
  });
  const end = vi.spyOn(client, "end");
  const reserve = vi.spyOn(client, "reserve");
  // The driver's own probe, which drains what postgres.js retained. Never a
  // lease: a lease the retained error refuses loses its connection.
  const probe = vi.spyOn(client, "unsafe");
  const driver = new BeginProbe({ client });
  return { client, release, lease, end, reserve, probe, driver };
}
const answered = () =>
  Object.assign([{ "?column?": 1 }], { count: 1, command: "SELECT" }) as never;
const closed = () =>
  Object.assign(new Error("Physical socket closed"), {
    code: "CONNECTION_CLOSED",
  });
const stale = () =>
  Object.assign(new Error("Prior fatal response"), { code: "57P01" });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("postgres.js failed BEGIN recovery", () => {
  it("drains a stale acquisition without replaying callback, taking a lease or closing the borrowed pool", async () => {
    const { client, end, reserve, probe, driver } = fixture();
    const primary = closed();
    const prior = stale();
    vi.spyOn(client, "begin").mockRejectedValue(primary);
    probe.mockRejectedValueOnce(prior).mockResolvedValueOnce(answered());
    const callback = vi.fn(async () => "unreachable");
    await expect(driver.invoke(client, callback)).rejects.toBe(primary);
    expect(callback).not.toHaveBeenCalled();
    expect(probe.mock.calls).toEqual([["SELECT 1"], ["SELECT 1"]]);
    expect(reserve).not.toHaveBeenCalled();
    expect(readSuppressedFailures(primary)).toEqual([prior]);
    await driver._disconnect();
    expect(end).not.toHaveBeenCalled();
  });

  it("successful native BEGIN has no recovery probe", async () => {
    const { client, lease, reserve, probe, driver } = fixture();
    Object.defineProperty(client, "begin", {
      configurable: true,
      value: (callback: (tx: postgres.TransactionSql) => Promise<string>) =>
        callback(lease),
    });
    const callback = vi.fn(async () => "committed");
    await expect(driver.invoke(client, callback)).resolves.toBe("committed");
    expect(callback).toHaveBeenCalledOnce();
    expect(reserve).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
  });

  it("retains primary and both terminal probe failures, then stays usable because no live session remains", async () => {
    const { client, end, probe, driver } = fixture();
    const primary = closed();
    const prior = stale();
    const terminal = closed();
    vi.spyOn(client, "begin").mockRejectedValue(primary);
    probe.mockRejectedValueOnce(prior).mockRejectedValueOnce(terminal);
    await expect(driver.invoke(client, async () => "unreachable")).rejects.toBe(
      primary
    );
    expect(readSuppressedFailures(primary)).toEqual([prior, terminal]);
    const dispatch = vi.fn(async () =>
      Object.assign([{ x: 1 }], { count: 1, command: "SELECT" })
    );
    Object.defineProperty(client, "unsafe", { value: dispatch });
    await expect(driver._executeRaw("SELECT 1")).resolves.toMatchObject({
      rowCount: 1,
    });
    expect(dispatch).toHaveBeenCalledOnce();
    await driver._disconnect();
    expect(end).not.toHaveBeenCalled();
  });

  it("keeps one cleanup deadline and does not wait for a probe still pending at expiry", async () => {
    vi.useFakeTimers();
    const { client, end, reserve, probe, driver } = fixture();
    const primary = closed();
    let arrive: ((value: never) => void) | undefined;
    vi.spyOn(client, "begin").mockRejectedValue(primary);
    probe.mockRejectedValueOnce(stale()).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          arrive = resolve;
        }) as never
    );
    const invocation = driver.invoke(client, async () => "unreachable", {
      maxWaitMs: 20,
    });
    const settled = expect(invocation).rejects.toBe(primary);
    await vi.advanceTimersByTimeAsync(20);
    await settled;
    expect(readSuppressedFailures(primary)).toHaveLength(2);
    expect(readSuppressedFailures(primary)[1]).toMatchObject({ code: "V5002" });
    if (!arrive) throw new Error("The probe did not start");
    arrive(answered());
    await vi.advanceTimersByTimeAsync(0);
    expect(reserve).not.toHaveBeenCalled();
    expect(end).not.toHaveBeenCalled();
  });

  it("does not start a second probe when the original deadline is exhausted", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { client, probe, driver } = fixture();
    const primary = closed();
    vi.spyOn(client, "begin").mockRejectedValue(primary);
    probe
      .mockImplementationOnce((async () => {
        vi.setSystemTime(20);
        throw stale();
      }) as never)
      .mockResolvedValueOnce(answered());
    await expect(
      driver.invoke(client, async () => "unreachable", { maxWaitMs: 20 })
    ).rejects.toBe(primary);
    expect(probe).toHaveBeenCalledOnce();
  });

  it("never probes after callback entry or a configuration refusal", async () => {
    const { client, lease, reserve, probe, driver } = fixture();
    const callbackFailure = closed();
    Object.defineProperty(client, "begin", {
      configurable: true,
      value: (callback: (tx: postgres.TransactionSql) => Promise<string>) =>
        callback(lease),
    });
    await expect(
      driver.invoke(client, async () => {
        throw callbackFailure;
      })
    ).rejects.toBe(callbackFailure);
    Object.defineProperty(client, "begin", {
      value: () =>
        Promise.reject(
          Object.assign(new Error("Authentication refused"), { code: "28P01" })
        ),
    });
    await expect(
      driver.invoke(client, async () => "unreachable")
    ).rejects.toThrow("Authentication refused");
    expect(reserve).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
  });

  it("never probes on a dial refusal and stops probing if a recovery probe hits one", async () => {
    const { client, reserve, probe, driver } = fixture();
    const refused = Object.assign(new Error("connect ECONNREFUSED"), {
      code: "ECONNREFUSED",
    });
    vi.spyOn(client, "begin").mockRejectedValueOnce(refused);
    await expect(driver.invoke(client, async () => "unreachable")).rejects.toBe(
      refused
    );
    expect(reserve).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();

    const primary = closed();
    vi.spyOn(client, "begin").mockRejectedValueOnce(primary);
    probe.mockRejectedValueOnce(refused).mockResolvedValueOnce(answered());
    await expect(driver.invoke(client, async () => "unreachable")).rejects.toBe(
      primary
    );
    expect(probe).toHaveBeenCalledOnce();
    expect(readSuppressedFailures(primary)).toEqual([refused]);
  });
});
