/**
 * SurrealQL control-plane presence, authentication, and statement syntax.
 */

import type { AnyDriver } from "../../../drivers/driver";
import { qualifiedName } from "../../catalog-runtime";
import {
  CONTROL_TABLES,
  type ControlDialect,
  type ControlTable,
  invalidControlState,
  unauthControlMessage,
  unreadableControl,
} from "../../control-types";
import { readFlag } from "../../v1-parse-shared";
import type { BoundMigrationDriver } from "..";

function surrealControlDefinition(
  driver: BoundMigrationDriver,
  table: ControlTable
): string {
  const name = qualifiedName(driver, CONTROL_TABLES[table]);
  const key = table === "state" ? "singleton" : "event_id";
  const fields =
    table === "state"
      ? ["singleton TYPE int ASSERT $value = 1", "payload TYPE string"]
      : [
          "event_id TYPE string",
          "attempt_id TYPE string",
          "kind TYPE string",
          "payload TYPE string",
        ];
  return [
    `DEFINE TABLE ${name} SCHEMAFULL;`,
    ...fields.map((field) => {
      const [column, ...rest] = field.split(" ");
      return `DEFINE FIELD ${column} ON ${name} ${rest.join(" ")};`;
    }),
    `DEFINE INDEX ${CONTROL_TABLES[table]}_key ON ${name} FIELDS ${key} UNIQUE;`,
  ].join(" ");
}

async function surrealTablePresent(
  producer: AnyDriver,
  tableName: string
): Promise<boolean> {
  const result = await producer._executeRaw<Record<string, unknown>>(
    "RETURN [{ present: (INFO FOR DB STRUCTURE).tables.name CONTAINS $p1 }]",
    [tableName]
  );
  if (result.rows.length !== 1) {
    throw invalidControlState("Control catalog probe must return 1 row");
  }
  return readFlag(Object.values(result.rows[0]!)[0]) === true;
}

export const surrealControlDialect: ControlDialect = {
  placeholder: (index) => `$p${index}`,
  jsonField: (field) => `encoding::json::decode(payload).${field}`,
  markerMatch: (first, { revision, pathHash }) => ({
    sql: `encoding::json::decode(payload).revision = $p${first} AND encoding::json::decode(payload).pathHash = $p${first + 1}`,
    params: [revision, pathHash],
  }),
  createTableSql: surrealControlDefinition,
  dropTableVerb: "REMOVE TABLE",
  readsAllLedger: true,
  async inspectPresence(producer) {
    const statePresent = await surrealTablePresent(
      producer,
      CONTROL_TABLES.state
    );
    const logPresent = await surrealTablePresent(producer, CONTROL_TABLES.log);
    return { statePresent, logPresent };
  },
  async assertAuthentic(producer, driver, scope) {
    for (const table of scope === "pair"
      ? (["state", "log"] as const)
      : (["state"] as const)) {
      const name = qualifiedName(driver, CONTROL_TABLES[table]);
      let info: {
        readonly fields: readonly { readonly name: string }[];
        readonly indexes: readonly { readonly name: string }[];
        readonly events: readonly unknown[];
      };
      try {
        const { rows } = await producer._executeRaw<typeof info>(
          `RETURN [(INFO FOR TABLE ${name} STRUCTURE).{ fields, indexes, events }]`
        );
        info = rows[0]!;
      } catch (failure) {
        throw unreadableControl(
          unauthControlMessage(scope, "unreadable"),
          failure
        );
      }
      const expected =
        table === "state"
          ? ["payload", "singleton"]
          : ["attempt_id", "event_id", "kind", "payload"];
      const fields = info.fields.map((field) => field.name).sort();
      if (
        fields.join() !== expected.join() ||
        info.indexes.length !== 1 ||
        info.indexes[0]?.name !== `${CONTROL_TABLES[table]}_key`
      )
        throw invalidControlState(unauthControlMessage(scope, "unexpected"));
      if (info.events.length > 0)
        throw invalidControlState(unauthControlMessage(scope, "attached"));
    }
  },
};
