/**
 * A statement led by `LET`, outside a transaction, is one transaction the
 * SurrealDB driver opens for it. Refused at its commit, only a statement the
 * migration engine built runs again (`executeExactSql`); a caller's raw
 * statement is sent once and fails, since part of it may have committed.
 * Statements a migration commits together are one request the driver makes
 * one transaction of (`executeDispatchGroup`), run again the same way.
 */

import { createClient } from "@client/client";
import { bindExecutionTransactionPhases } from "@drivers/execution-context";
import { SurrealDriver } from "@drivers/surrealdb";
import { surrealName } from "@drivers/surrealdb/read-backend";
import { ReplayedTransaction } from "@drivers/surrealdb/transaction";
import { TransactionError, UniqueConstraintError } from "@errors";
import {
  executeDispatchGroup,
  executeExactSql,
} from "@migrations/execute-dispatch";
import { SqlAssembly } from "@migrations/sql-assembly";
import { s } from "@schema";
import type { Surreal } from "surrealdb";
import { afterEach, describe, expect, it, vi } from "vitest";

const CONFLICT = "Transaction write conflict. This transaction can be retried";

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * Each wait before a refused commit is sent again, taken at its ceiling
 * (`Math.random()` at 1) and not slept.
 */
function waits(): number[] {
  const taken: number[] = [];
  vi.spyOn(Math, "random").mockReturnValue(1);
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((
    resume: () => void,
    ms: number
  ) => {
    taken.push(ms);
    resume();
    return 0;
  }) as never);
  return taken;
}

/** A connected client whose first `failures` sends are refused at their commit. */
function refusingClient(failures: number) {
  const sent: string[] = [];
  const client = {
    query(text: string) {
      sent.push(text);
      return sent.length <= failures
        ? Promise.reject(new Error(CONFLICT))
        : Promise.resolve([null, [{ n: 1 }], null]);
    },
  };
  return { client: client as unknown as Surreal, sent };
}

describe("SurrealDB: a statement refused at the commit of its own transaction", () => {
  it("a caller's raw LET statement is sent once and fails with the conflict", async () => {
    const statement =
      "LET $n = (SELECT VALUE n FROM counter:one)[0]; UPDATE counter:one SET n = $n + 1; COMMIT; BEGIN; UPDATE other:one SET n += 1;";
    const { client, sent } = refusingClient(1);
    const driver = new SurrealDriver({ client });
    const failure = await driver._executeRaw(statement).catch((error) => error);
    expect(failure).toBeInstanceOf(TransactionError);
    expect(sent).toEqual([`BEGIN; ${statement}; COMMIT;`]);
  });

  it("a migration's LET statement runs again until it commits", async () => {
    const rewrite =
      "LET $rows = (SELECT * FROM card); FOR $row IN $rows { DELETE $row.id; INSERT INTO card [$row] RETURN NONE; };";
    const { client, sent } = refusingClient(2);
    const driver = new SurrealDriver({ client });
    await executeExactSql(driver, rewrite);
    expect(sent).toEqual(new Array(3).fill(`BEGIN; ${rewrite}; COMMIT;`));
  });

  it("a migration's statement the driver does not wrap is sent once", async () => {
    const { client, sent } = refusingClient(1);
    const driver = new SurrealDriver({ client });
    const statement = "DEFINE FIELD n ON card TYPE int;";
    await expect(executeExactSql(driver, statement)).rejects.toBeInstanceOf(
      TransactionError
    );
    expect(sent).toEqual([statement]);
  });
});

const BATCH_MARKER = /RETURN "(viborm:\|[^"]+)"/;
const ANY_BATCH_MARKER = /RETURN "viborm:\|[^"]+"/g;

/** A connected client answering a batch, whose first `failures` sends fail with `error`. */
function refusingBatchClient(failures: number, error = CONFLICT) {
  const sent: string[] = [];
  const client = {
    query(text: string) {
      sent.push(text);
      if (sent.length <= failures) return Promise.reject(new Error(error));
      // `BEGIN`, each statement and its marker, `COMMIT`.
      const marker = BATCH_MARKER.exec(text)?.[1] ?? "viborm:|";
      const statements = text.split(`RETURN "${marker}"`).length - 1;
      return Promise.resolve([
        null,
        ...Array.from({ length: statements }, () => [[], marker]).flat(),
        null,
      ]);
    },
  };
  return { client: client as unknown as Surreal, sent };
}

/** One operation's dispatches, as a sealed migration program holds them. */
function operation(...statements: string[]) {
  const assembly = new SqlAssembly();
  for (const statement of statements) assembly.add(statement);
  const { bytes, dispatches } = assembly.seal();
  return { bytes, dispatches };
}

describe("SurrealDB: statements a migration commits together", () => {
  const { bytes, dispatches } = operation(
    "DEFINE TABLE card SCHEMAFULL;",
    "DEFINE FIELD n ON card TYPE int;"
  );
  const request =
    'BEGIN; DEFINE TABLE card SCHEMAFULL;; RETURN "viborm:|"; DEFINE FIELD n ON card TYPE int;; RETURN "viborm:|"; COMMIT;';

  const normalize = (texts: readonly string[]) =>
    texts.map((text) => text.replace(ANY_BATCH_MARKER, 'RETURN "viborm:|"'));

  it("are one request, one transaction, run again until it commits", async () => {
    const { client, sent } = refusingBatchClient(2);
    await executeDispatchGroup(
      new SurrealDriver({ client }),
      bytes,
      dispatches
    );
    expect(normalize(sent)).toEqual(new Array(3).fill(request));
  });

  it("are sent once when refused for anything but a conflict", async () => {
    const { client, sent } = refusingBatchClient(1, "Field n already exists");
    await expect(
      executeDispatchGroup(new SurrealDriver({ client }), bytes, dispatches)
    ).rejects.toBeInstanceOf(UniqueConstraintError);
    expect(normalize(sent)).toEqual([request]);
  });

  it("fail with the conflict once every attempt met one", async () => {
    const { client, sent } = refusingBatchClient(Number.POSITIVE_INFINITY);
    const taken = waits();
    await expect(
      executeDispatchGroup(new SurrealDriver({ client }), bytes, dispatches)
    ).rejects.toBeInstanceOf(TransactionError);
    expect(sent).toHaveLength(16);
    expect(taken).toHaveLength(15);
  });

  it("wait longer each time they are refused, up to a second, and land", async () => {
    const { client, sent } = refusingBatchClient(10);
    const taken = waits();
    await executeDispatchGroup(
      new SurrealDriver({ client }),
      bytes,
      dispatches
    );
    expect(sent).toHaveLength(11);
    expect(taken).toEqual([20, 40, 80, 160, 320, 640, 1000, 1000, 1000, 1000]);
  });
});

describe("SurrealDB: a transaction refused at its commit", () => {
  it("runs again, waiting longer each time, until it commits", async () => {
    let refusals = 4;
    const commits: string[] = [];
    const transaction = () => ({
      query: () => Promise.resolve([]),
      cancel: () => Promise.resolve(),
      commit() {
        commits.push("commit");
        return refusals-- > 0
          ? Promise.reject(new Error(CONFLICT))
          : Promise.resolve();
      },
    });
    const client = {
      beginTransaction: () => Promise.resolve(transaction()),
    } as unknown as Surreal;
    const taken = waits();
    const driver = new SurrealDriver({ client });
    await driver._transaction(async () => undefined);
    expect(commits).toHaveLength(5);
    expect(taken).toEqual([20, 40, 80, 160]);
  });
});

describe("SurrealDB Round 2 adversarial regressions", () => {
  it("offsets $pN placeholders only outside quoted literals and uses a collision-safe batch sentinel", async () => {
    const sent: { text: string; values: Record<string, unknown> }[] = [];
    const client = {
      query(text: string, values: Record<string, unknown>) {
        sent.push({ text, values });
        const marker = BATCH_MARKER.exec(text)?.[1] ?? "viborm:|";
        return Promise.resolve([
          null,
          [{ a: 1 }],
          marker,
          "viborm:|",
          marker,
          null,
        ]);
      },
    } as unknown as Surreal;
    const driver = new SurrealDriver({ client });
    const results = await driver._executeBatch([
      { sql: "SELECT $p1 AS a", params: [1] },
      { sql: 'SELECT "$p1" AS literal, $p1 AS bound', params: [2] },
    ]);
    expect(results).toHaveLength(2);
    expect(sent[0]!.text).toContain('SELECT "$p1" AS literal, $p2 AS bound');
    expect(sent[0]!.values).toEqual({ p1: 1, p2: 2 });
  });

  it("ReplayedTransaction does not replay a previously failed statement on savepoint rollback", async () => {
    const executed: string[] = [];
    let failFirst = true;
    const makeTx = () => ({
      query(text: string) {
        executed.push(text);
        if (text === "INSERT FAIL" && failFirst) {
          failFirst = false;
          return Promise.reject(new Error("unique violation"));
        }
        return Promise.resolve([[{ ok: 1 }]]);
      },
      commit: () => Promise.resolve(),
      cancel: () => Promise.resolve(),
    });
    const client = {
      beginTransaction: () => Promise.resolve(makeTx()),
    } as unknown as Surreal;
    const tx = await ReplayedTransaction.begin(client);
    await expect(tx.query("INSERT FAIL", {})).rejects.toThrow(
      "unique violation"
    );
    await tx.query("INSERT OK", {});
    const mark = tx.mark;
    await tx.query("INSERT ROLLBACK", {});
    await tx.rollbackTo(mark);
    expect(executed).toEqual([
      "INSERT FAIL",
      "INSERT OK",
      "INSERT ROLLBACK",
      "INSERT OK",
    ]);
    await tx.commit();
  });

  it("SurrealDriver.transaction notifies readyToCommit and committed phases", async () => {
    const events: string[] = [];
    const client = {
      beginTransaction: () =>
        Promise.resolve({
          query: () => Promise.resolve([]),
          commit: () => {
            events.push("commit");
            return Promise.resolve();
          },
          cancel: () => Promise.resolve(),
        }),
    } as unknown as Surreal;
    const driver = new SurrealDriver({ client });
    const context = bindExecutionTransactionPhases(
      { operation: "transaction" },
      {
        readyToCommit: () => events.push("readyToCommit"),
        committed: () => events.push("committed"),
      }
    );
    await driver._transaction(async () => "done", undefined, context);
    expect(events).toEqual(["commit", "readyToCommit", "committed"]);
  });

  it("ReplayedTransaction rollbackTo restarts the native transaction after a failed partial write", async () => {
    let begins = 0;
    let cancels = 0;
    const replayed: string[] = [];
    const makeTx = () => {
      const id = ++begins;
      return {
        query(text: string) {
          replayed.push(`${id}:${text}`);
          if (text.startsWith("INSERT IGNORE")) {
            return Promise.reject(new Error("partial row failure"));
          }
          return Promise.resolve([[{ ok: 1 }]]);
        },
        commit: () => Promise.resolve(),
        cancel: () => {
          cancels += 1;
          return Promise.resolve();
        },
      };
    };
    const client = {
      beginTransaction: () => Promise.resolve(makeTx()),
    } as unknown as Surreal;
    const tx = await ReplayedTransaction.begin(client);
    await tx.query("INSERT OUTER", {});
    const mark = tx.mark;
    await expect(
      tx.query("INSERT IGNORE INTO item [$p1, $p2]", {})
    ).rejects.toThrow("partial row failure");
    await tx.rollbackTo(mark);
    expect(cancels).toBe(1);
    expect(begins).toBe(2);
    expect(replayed).toEqual([
      "1:INSERT OUTER",
      "1:INSERT IGNORE INTO item [$p1, $p2]",
      "2:INSERT OUTER",
    ]);
    await tx.commit();
  });

  it("SurrealDriver.transaction withholds readyToCommit when commit conflict cancels replay, but reports it on transport error", async () => {
    const events: string[] = [];
    let attempt = 0;
    const conflictClient = {
      beginTransaction: () => {
        const txAttempt = ++attempt;
        return Promise.resolve({
          query: () =>
            Promise.resolve(
              txAttempt === 1 ? [[{ value: "v1" }]] : [[{ value: "v2" }]]
            ),
          commit: () => Promise.reject(new Error(CONFLICT)),
          cancel: () => Promise.resolve(),
        });
      },
    } as unknown as Surreal;
    waits();
    const conflictDriver = new SurrealDriver({ client: conflictClient });
    const conflictCtx = bindExecutionTransactionPhases(
      { operation: "transaction" },
      {
        readyToCommit: () => events.push("readyToCommit"),
        committed: () => events.push("committed"),
      }
    );
    await expect(
      conflictDriver._transaction(
        async (tx) => {
          await tx.query("SELECT * FROM item", {});
        },
        undefined,
        conflictCtx
      )
    ).rejects.toBeInstanceOf(TransactionError);
    expect(events).toEqual([]);

    // Transport failure on commit leaves durability uncertain -> readyToCommit fires.
    const transportEvents: string[] = [];
    const transportClient = {
      beginTransaction: () =>
        Promise.resolve({
          query: () => Promise.resolve([]),
          commit: () => Promise.reject(new Error("ECONNRESET")),
          cancel: () => Promise.resolve(),
        }),
    } as unknown as Surreal;
    const transportDriver = new SurrealDriver({ client: transportClient });
    const transportCtx = bindExecutionTransactionPhases(
      { operation: "transaction" },
      {
        readyToCommit: () => transportEvents.push("readyToCommit"),
        committed: () => transportEvents.push("committed"),
      }
    );
    await expect(
      transportDriver._transaction(
        async () => undefined,
        undefined,
        transportCtx
      )
    ).rejects.toThrow();
    expect(transportEvents).toEqual(["readyToCommit"]);
  });

  it("surrealName quotes hyphenated mapped identifiers and leaves plain identifiers unquoted", () => {
    expect(surrealName("order-items").toStatement()).toBe("`order-items`");
    expect(surrealName("first-name").toStatement()).toBe("`first-name`");
    expect(surrealName("users").toStatement()).toBe("users");
  });

  it("deeply nested JSON path filters stay linear in SQL size and bound parameters", async () => {
    const sent: { text: string; values: Record<string, unknown> }[] = [];
    const client = {
      query(text: string, values: Record<string, unknown>) {
        sent.push({ text, values });
        return Promise.resolve([[]]);
      },
    } as unknown as Surreal;
    const item = s.model({
      id: s.string().id(),
      meta: s.json(),
    });
    const db = createClient({
      schema: { item },
      driver: new SurrealDriver({ client }),
    });
    const path = Array.from({ length: 16 }, (_, i) => `k${i}`);
    await db.item.findMany({
      where: { meta: { path, equals: "leaf" } },
    });
    expect(sent).toHaveLength(1);
    // 16 path keys + 1 comparison value = 17 parameters (linear, never 2^16 - 1).
    expect(Object.keys(sent[0]!.values)).toHaveLength(17);
    expect(sent[0]!.text.length).toBeLessThan(2048);
    // Parenthesized final comparison prevents SurrealDB 4 from parsing `$j16 = $p`
    // at block-statement position as a deprecated `$var = val` assignment.
    expect(sent[0]!.text).toContain("($j16 = $p");
  });
});
