/**
 * Marker and ledger control tables: one reserved pair.
 * Read-only commands never bootstrap. Parsers in v1-parse own row truth.
 * Dialect-specific control SQL and authentication live on each dialect's
 * `RuntimeMigrationDriver.controlDialect`.
 */

import type { AnyDriver } from "../drivers/driver";
import { MigrationError, VibORMErrorCode } from "../errors";
import { isRecord } from "../validation/value-guards";
import { canonicalizeJsonText } from "./canonical-json";
import { qualifiedName, tableExistsProbe } from "./catalog-runtime";
import {
  CONTROL_TABLES,
  type ControlDialect,
  type ControlPresenceRead,
  invalidControlState,
  type MarkerIdentity,
  unreadableControl,
} from "./control-types";
import type { BoundMigrationDriver } from "./drivers";
import { isSha256, type Sha256 } from "./identity";
import { withoutControlTables } from "./introspect-managed";
import { selectManagedSnapshot } from "./target";
import type { SchemaSnapshot } from "./types";
import { encodePathHash, eventIdFor, parseLedgerEvent } from "./v1-parse";
import { parseMarkerPayload } from "./v1-parse-control";
import { readFlag } from "./v1-parse-shared";
import type {
  LedgerEventV1,
  MarkerIndexPredicateV1,
  MigrationMarkerV1,
} from "./v1-types";

export {
  CONTROL_TABLES,
  isProgramStoreTable,
  type MarkerIdentity,
  PROGRAM_STORE_TABLE,
} from "./control-types";

export type ControlPresence =
  | { readonly kind: "missing-table"; readonly table: "state" | "log" | "both" }
  | { readonly kind: "recoverable-state-only" }
  | { readonly kind: "present" };

function requireControlDialect(driver: BoundMigrationDriver): ControlDialect {
  if (!driver.controlDialect) {
    throw invalidControlState(
      `Migration driver "${driver.dialect}" does not support control tables`
    );
  }
  return driver.controlDialect;
}

export function createControlTableSQL(driver: BoundMigrationDriver): {
  state: string;
  log: string;
} {
  const dialect = requireControlDialect(driver);
  return {
    state: dialect.createTableSql(driver, "state"),
    log: dialect.createTableSql(driver, "log"),
  };
}

export function refusePartialControl(presence: ControlPresence): void {
  if (presence.kind === "recoverable-state-only") {
    throw invalidControlState(
      "Control tables inconsistent: log missing after interrupted bootstrap"
    );
  }
  if (presence.kind === "missing-table" && presence.table !== "both") {
    throw invalidControlState(
      `Control tables inconsistent: ${presence.table} missing`
    );
  }
}

/** The events of attempts that never reached a state. */
const CLOSED_WITHOUT_STATE: ReadonlySet<string> = new Set(
  "started step-confirmed failed rolled-back resolved".split(" ")
);

/**
 * Without a marker, history may only hold attempts closed by `failed`,
 * `rolled-back` or `resolved`, so `apply` can start again (plan S4). An
 * unfinished attempt is its caller's refusal.
 */
export function refuseIncompatibleHistory(
  marker: MigrationMarkerV1 | null,
  ledger: readonly LedgerEventV1[]
): void {
  if (marker !== null) return;
  if (unfinishedAttempts(ledger).length > 0) return;
  if (ledger.every((event) => CLOSED_WITHOUT_STATE.has(event.kind))) return;
  throw invalidControlState(
    "Migration ledger history exists without a current marker"
  );
}

/**
 * Which control tables exist. On PostgreSQL, `catalog` is the one statement
 * that also authenticates them (plan D5).
 */
export async function inspectControlPresence(
  producer: AnyDriver,
  driver: BoundMigrationDriver,
  catalog?: ControlPresenceRead
): Promise<ControlPresence> {
  const dialect = requireControlDialect(driver);
  const read = catalog ?? (await dialect.inspectPresence(producer, driver));
  if (!(read.statePresent || read.logPresent))
    return { kind: "missing-table", table: "both" };
  if (!read.statePresent) return { kind: "missing-table", table: "state" };
  if (!read.logPresent) {
    await dialect.assertAuthentic(producer, driver, "state", read.catalog);
    if (await isStateControlEmpty(producer, driver)) {
      return { kind: "recoverable-state-only" };
    }
    return { kind: "missing-table", table: "log" };
  }
  return { kind: "present" };
}

/**
 * Proves that both reserved control tables — or, with `scope` "state", the
 * state table bootstrap left without its log — still have VibORM's exact shape.
 */
export async function assertControlTablesAuthentic(
  producer: AnyDriver,
  driver: BoundMigrationDriver,
  scope: "pair" | "state" = "pair",
  catalog?: ControlPresenceRead
): Promise<void> {
  await requireControlDialect(driver).assertAuthentic(
    producer,
    driver,
    scope,
    catalog?.catalog
  );
}

async function isStateControlEmpty(
  producer: AnyDriver,
  driver: BoundMigrationDriver
): Promise<boolean> {
  const table = qualifiedName(driver, CONTROL_TABLES.state);
  try {
    const result = await producer._executeRaw(
      `SELECT payload FROM ${table} WHERE singleton = 1`
    );
    return result.rows.length === 0;
  } catch (failure) {
    throw unreadableControl(
      "Partial state control table cannot be proven empty",
      failure
    );
  }
}

export async function isTableMissing(
  producer: AnyDriver,
  driver: BoundMigrationDriver,
  tableName: string
): Promise<boolean> {
  const probe = tableExistsProbe(driver, tableName, true);
  const result = await producer._executeRaw<Record<string, unknown>>(
    probe.sql,
    probe.parameters.map((parameter) => {
      if (parameter.kind !== "string") {
        throw new MigrationError(
          "Control catalog probe parameters must be strings",
          VibORMErrorCode.INTERNAL_ERROR
        );
      }
      return parameter.value;
    })
  );
  if (result.rows.length !== 1) {
    throw invalidControlState("Control catalog probe must return 1 row");
  }
  return readFlag(Object.values(result.rows[0]!)[0]) !== true;
}

export interface MigrationControlRead {
  readonly presence: ControlPresence;
  readonly marker: MigrationMarkerV1 | null;
  readonly ledger: readonly LedgerEventV1[];
}

/** The event kinds that open an attempt, and those that close one. */
const OPENING_KINDS: ReadonlySet<string> = new Set(
  "started reset-started".split(" ")
);
const CLOSING_KINDS: ReadonlySet<string> = new Set(
  "applied rolled-back failed baselined reanchored resolved reset-applied".split(
    " "
  )
);

/**
 * Reads the control-plane view. A present pair is authenticated once before
 * either table is trusted; callers decide whether total absence or the
 * recoverable bootstrap arm is valid for their command.
 */
export async function readControlState(
  producer: AnyDriver,
  driver: BoundMigrationDriver,
  { ledger: scope = "all" }: { readonly ledger?: "open" | "all" } = {}
): Promise<MigrationControlRead> {
  const dialect = requireControlDialect(driver);
  const catalog = await dialect.inspectPresence(producer, driver);
  const presence = await inspectControlPresence(producer, driver, catalog);
  if (presence.kind !== "present") {
    return { presence, marker: null, ledger: [] };
  }
  await dialect.assertAuthentic(producer, driver, "pair", catalog.catalog);
  const markerResult = await producer._executeRaw<{ payload: unknown }>(
    `SELECT payload FROM ${qualifiedName(driver, CONTROL_TABLES.state)} WHERE singleton = 1`
  );
  const all = scope === "all" || markerResult.rows.length === 0;
  const ledgerResult = await producer._executeRaw<{ payload: unknown }>(
    ledgerSql(driver, all)
  );
  const { marker, ledger } = decodeControlRows(
    markerResult.rows,
    ledgerResult.rows
  );
  return { presence, marker, ledger };
}

function ledgerSql(driver: BoundMigrationDriver, all: boolean): string {
  const log = qualifiedName(driver, CONTROL_TABLES.log);
  const dialect = requireControlDialect(driver);
  if (all || dialect.readsAllLedger) return `SELECT payload FROM ${log}`;
  return `SELECT payload FROM ${log} WHERE ${openAttempt(log)}
  OR event_id = (SELECT event_id FROM ${log} WHERE kind = 'failed' ORDER BY ${dialect.jsonField("startedAt")} DESC, event_id DESC LIMIT 1)`;
}

/** The ledger rows of an unfinished attempt, as `unfinishedAttempts` reads them. */
function openAttempt(log: string): string {
  const list = (kinds: ReadonlySet<string>) =>
    [...kinds].map((kind) => `'${kind}'`).join(", ");
  return `(attempt_id IN (SELECT attempt_id FROM ${log} WHERE kind IN (${list(OPENING_KINDS)}))
    AND attempt_id NOT IN (SELECT attempt_id FROM ${log} WHERE kind IN (${list(CLOSING_KINDS)})))`;
}

/**
 * `assertLockedSinceDecision` as a condition one request asserts under its
 * own lock (plan D7): the marker is still `expected`, or there is none when
 * that is null, and no attempt is open.
 */
export function markerUnmovedCondition(
  driver: BoundMigrationDriver,
  expected: MarkerIdentity | null
): { readonly sql: string; readonly params: unknown[] } {
  const log = qualifiedName(driver, CONTROL_TABLES.log);
  const at = expected && requireControlDialect(driver).markerMatch(1, expected);
  const marker = `EXISTS (SELECT 1 FROM ${qualifiedName(driver, CONTROL_TABLES.state)}${at ? ` WHERE singleton = 1 AND ${at.sql}` : ""})`;
  return {
    sql: `(${at ? "" : "NOT "}${marker} AND NOT EXISTS (SELECT 1 FROM ${log} WHERE ${openAttempt(log)}))`,
    params: at ? at.params : [],
  };
}

function decodeControlRows(
  markerRows: readonly { readonly payload: unknown }[],
  ledgerRows: readonly { readonly payload: unknown }[]
): {
  readonly marker: MigrationMarkerV1 | null;
  readonly predicates: readonly MarkerIndexPredicateV1[];
  readonly ledger: readonly LedgerEventV1[];
} {
  const markerRow = markerRows[0];
  const stored =
    markerRow && parseMarkerPayload(parsePayload(markerRow.payload));
  return {
    marker: stored ? stored.marker : null,
    predicates: stored ? stored.predicates : [],
    ledger: inCausalOrder(
      ledgerRows.map((row) => parseLedgerEvent(parsePayload(row.payload)))
    ),
  };
}

/**
 * Plan D5: what a PostgreSQL no-op decides on, in two statements: the control
 * tables' definition, then the marker, the open attempts and the catalog
 * digest (or live snapshot bundle on the runtime driver), read together in one
 * snapshot provided `lockFree` holds.
 */
export async function readPostgresDecision(
  producer: AnyDriver,
  driver: BoundMigrationDriver,
  lockFree: string,
  targetStateId?: Sha256
): Promise<
  | {
      readonly marker: MigrationMarkerV1 | null;
      readonly predicates: readonly MarkerIndexPredicateV1[];
      readonly ledger: readonly LedgerEventV1[];
      readonly digest: Sha256 | undefined;
      readonly liveSnapshot?: SchemaSnapshot | undefined;
    }
  | undefined
> {
  const dialect = requireControlDialect(driver);
  const catalog = await dialect.readCatalog?.(producer, driver);
  if (!(catalog?.statePresent && catalog.logPresent)) return;
  await dialect.assertAuthentic(producer, driver, "pair", catalog.catalog);
  const stateTable = qualifiedName(driver, CONTROL_TABLES.state);
  const logTable = qualifiedName(driver, CONTROL_TABLES.log);
  const digest = driver.catalogDigestQuery?.(CONTROL_TABLES, true);
  const snap = digest ? undefined : driver.decisionSnapshotQuery?.();
  const payloadQuery = digest ?? snap;
  if (!payloadQuery) return;
  const rawExpr = `(${payloadQuery.sql})`;
  const payloadExpr =
    targetStateId === undefined
      ? rawExpr
      : `(CASE WHEN (SELECT payload::json->>'stateId' FROM ${stateTable} WHERE singleton = 1) = $${payloadQuery.parameters.length + 1}::text AND NOT EXISTS (SELECT 1 FROM ${logTable} WHERE ${openAttempt(logTable)}) THEN ${rawExpr} END)`;
  const params =
    targetStateId === undefined
      ? payloadQuery.parameters
      : [...payloadQuery.parameters, targetStateId];
  const { rows } = await producer._executeRaw<{
    marker: unknown;
    ledger: unknown;
    digest: unknown;
  }>(
    `SELECT (SELECT json_agg(json_build_object('payload', marker.payload)) FROM (SELECT payload FROM ${stateTable} WHERE singleton = 1) marker)::text AS marker,
  (SELECT json_agg(json_build_object('payload', ledger.payload)) FROM (${ledgerSql(driver, false)}) ledger)::text AS ledger,
  ${payloadExpr} AS digest WHERE ${lockFree}`,
    params
  );
  if (rows.length === 0) return;
  const decoded = decodeControlRows(
    readPayloadRows(rows[0]?.marker),
    readPayloadRows(rows[0]?.ledger)
  );
  if (digest) {
    return {
      ...decoded,
      digest: isSha256(rows[0]?.digest) ? rows[0].digest : undefined,
    };
  }
  const rawSnap = snap?.parse(rows[0]?.digest);
  let liveSnapshot: SchemaSnapshot | undefined;
  if (rawSnap !== undefined) {
    try {
      liveSnapshot = withoutControlTables(
        selectManagedSnapshot(rawSnap, driver.target),
        driver.dialect
      );
    } catch {
      liveSnapshot = undefined;
    }
  }
  return { ...decoded, digest: undefined, liveSnapshot };
}

function readJsonOrNull(value: unknown): unknown {
  if (typeof value !== "string") return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/** The `{ payload }` rows a JSON aggregate carries; none for SQL NULL. */
function readPayloadRows(value: unknown): { readonly payload: unknown }[] {
  const rows: unknown = readJsonOrNull(value);
  return Array.isArray(rows)
    ? rows.flatMap((row: unknown) =>
        isRecord(row) ? [{ payload: row.payload }] : []
      )
    : [];
}

/** The ledger in causal order (new defect 6). */
function inCausalOrder(events: readonly LedgerEventV1[]): LedgerEventV1[] {
  const opened = new Map<Sha256, string>();
  for (const { attemptId, startedAt } of events) {
    const first = opened.get(attemptId);
    if (first === undefined || startedAt < first) {
      opened.set(attemptId, startedAt);
    }
  }
  const byTime = [...events].sort((left, right) =>
    compareText(left.startedAt, right.startedAt)
  );
  const ordered: LedgerEventV1[] = [];
  for (let start = 0; start < byTime.length; ) {
    const instant = byTime[start]!.startedAt;
    let end = start;
    while (byTime[end]?.startedAt === instant) end += 1;
    ordered.push(...instantInOrder(byTime.slice(start, end), opened));
    start = end;
  }
  return ordered;
}

function instantInOrder(
  events: readonly LedgerEventV1[],
  opened: ReadonlyMap<Sha256, string>
): LedgerEventV1[] {
  const pending = new Map<Sha256, LedgerEventV1[]>();
  for (const event of events) {
    const attempt = pending.get(event.attemptId);
    if (attempt) attempt.push(event);
    else pending.set(event.attemptId, [event]);
  }
  const follows = ({ attemptId, fromState }: LedgerEventV1) =>
    fromState !== null &&
    [...pending.values()].some(
      ([other]) =>
        other!.attemptId !== attemptId && other!.toState === fromState
    );
  const ordered: LedgerEventV1[] = [];
  while (pending.size > 0) {
    const [next] = [...pending.values()]
      .map(([first]) => first!)
      .sort(
        (left, right) =>
          compareText(
            opened.get(left.attemptId)!,
            opened.get(right.attemptId)!
          ) ||
          Number(follows(left)) - Number(follows(right)) ||
          compareText(left.attemptId, right.attemptId)
      );
    ordered.push(
      ...pending
        .get(next!.attemptId)!
        .sort(
          (left, right) =>
            causalRank(left) - causalRank(right) ||
            compareText(left.eventId, right.eventId)
        )
    );
    pending.delete(next!.attemptId);
  }
  return ordered;
}

function compareText(left: string, right: string): number {
  return Number(left > right) - Number(left < right);
}

function causalRank(event: LedgerEventV1): number {
  if (OPENING_KINDS.has(event.kind)) return 0;
  return CLOSING_KINDS.has(event.kind) ? 2 : 1;
}

/**
 * Creates the pair, or completes the one a failed bootstrap left, under the
 * migration lock: no other command bootstraps between the presence read and
 * the CREATE, so presence is read once.
 */
export async function ensureControlTables(
  producer: AnyDriver,
  driver: BoundMigrationDriver
): Promise<void> {
  const dialect = requireControlDialect(driver);
  const catalog = await dialect.inspectPresence(producer, driver);
  const presence = await inspectControlPresence(producer, driver, catalog);
  if (presence.kind === "present") {
    await dialect.assertAuthentic(producer, driver, "pair", catalog.catalog);
    return;
  }
  if (presence.kind === "missing-table") refusePartialControl(presence);
  else {
    await producer._executeRaw(
      `${dialect.dropTableVerb ?? "DROP TABLE"} ${qualifiedName(driver, CONTROL_TABLES.state)}`
    );
  }
  const sql = createControlTableSQL(driver);
  await producer._executeRaw(sql.state);
  await producer._executeRaw(sql.log);
  await dialect.assertAuthentic(producer, driver, "pair");
}

/**
 * Moves the marker. `predicates`, recorded beside it, are the partial-index
 * predicates of `next`'s snapshot as PostgreSQL deparsed them.
 */
export async function casMarker(
  producer: AnyDriver,
  driver: BoundMigrationDriver,
  expected: MarkerIdentity | null,
  next: MigrationMarkerV1,
  predicates: readonly MarkerIndexPredicateV1[] = []
): Promise<void> {
  const { sql, params } = markerWrite(driver, expected, next, predicates);
  if (expected === null) {
    let result: { readonly rowCount: number };
    try {
      result = await producer._executeRaw(sql, params);
    } catch (error) {
      if (error instanceof MigrationError) throw error;
      throw new MigrationError(
        "Marker CAS failed",
        VibORMErrorCode.MIGRATION_MARKER_CONFLICT,
        { cause: error instanceof Error ? error : undefined }
      );
    }
    if (result.rowCount !== 1) {
      throw new MigrationError(
        "Marker insert did not create singleton row",
        VibORMErrorCode.MIGRATION_MARKER_CONFLICT
      );
    }
    return;
  }
  const result = await producer._executeRaw(sql, params);
  if (result.rowCount !== 1) {
    throw new MigrationError(
      "Marker CAS failed",
      VibORMErrorCode.MIGRATION_MARKER_CONFLICT
    );
  }
}

/**
 * The statement {@link casMarker} sends: the first marker's INSERT, or the
 * UPDATE that matches only the `expected` marker.
 */
export function markerWrite(
  driver: BoundMigrationDriver,
  expected: MarkerIdentity | null,
  next: MigrationMarkerV1,
  predicates: readonly MarkerIndexPredicateV1[] = []
): { readonly sql: string; readonly params: unknown[] } {
  const table = qualifiedName(driver, CONTROL_TABLES.state);
  const payload = canonicalizeJsonText(
    predicates.length > 0 ? { ...next, predicates } : next
  );
  const dialect = requireControlDialect(driver);
  const at = expected && dialect.markerMatch(2, expected);
  return at
    ? {
        sql: `UPDATE ${table} SET payload = ${dialect.placeholder(1)} WHERE singleton = 1 AND ${at.sql}`,
        params: [payload, ...at.params],
      }
    : {
        sql: `INSERT INTO ${table} (singleton, payload) VALUES (1, ${dialect.placeholder(1)})`,
        params: [payload],
      };
}

/** Appends events in one statement, in their order. */
export async function appendLedger(
  producer: AnyDriver,
  driver: BoundMigrationDriver,
  ...events: readonly LedgerEventV1[]
): Promise<void> {
  const table = qualifiedName(driver, CONTROL_TABLES.log);
  const dialect = requireControlDialect(driver);
  const rows = events.map((_, index) =>
    [1, 2, 3, 4].map((column) => dialect.placeholder(index * 4 + column))
  );
  await runLedgerInsert(
    producer,
    `INSERT INTO ${table} (event_id, attempt_id, kind, payload) VALUES ${rows.map((row) => `(${row.join(", ")})`).join(", ")}`,
    events.flatMap((event) => [
      event.eventId,
      event.attemptId,
      event.kind,
      canonicalizeJsonText(event),
    ])
  );
}

/**
 * Atomically verifies a PostgreSQL boolean check and appends a single ledger
 * event in one round-trip. Returns `true` if the check held and the row was
 * inserted, `false` otherwise.
 */
export async function appendLedgerIfCheckHolds(
  producer: AnyDriver,
  driver: BoundMigrationDriver,
  event: LedgerEventV1,
  checkSql: string,
  checkParams: readonly unknown[]
): Promise<boolean> {
  const table = qualifiedName(driver, CONTROL_TABLES.log);
  const base = checkParams.length;
  const result = await runLedgerInsert(
    producer,
    `INSERT INTO ${table} (event_id, attempt_id, kind, payload) SELECT $${base + 1}::text, $${base + 2}::text, $${base + 3}::text, $${base + 4}::text WHERE ${checkSql}`,
    [
      ...checkParams,
      event.eventId,
      event.attemptId,
      event.kind,
      canonicalizeJsonText(event),
    ]
  );
  return result.rowCount === 1;
}

function runLedgerInsert(
  producer: AnyDriver,
  sql: string,
  params: unknown[]
): Promise<{ readonly rowCount: number }> {
  return producer._executeRaw(sql, params);
}

export function markerFromPath(
  estateHash: Sha256,
  snapshotHash: Sha256,
  path: MigrationMarkerV1["path"],
  revision: number
): MigrationMarkerV1 {
  const stateId = path.length === 0 ? null : path.at(-1)!.stateId;
  return {
    format: "1",
    estateHash,
    stateId,
    snapshotHash,
    path,
    pathHash: encodePathHash(path),
    revision,
    updatedAt: new Date().toISOString(),
  };
}

/** Every ledger event's sealed fields: format, times, tool version and id. */
export function ledgerEvent({
  open = false,
  failure = null,
  operationId = null,
  dispatchId = null,
  effectState = "none",
  ...fields
}: Omit<
  LedgerEventV1,
  | "format"
  | "eventId"
  | "toolVersion"
  | "startedAt"
  | "finishedAt"
  | "failure"
  | "operationId"
  | "dispatchId"
  | "effectState"
> & {
  failure?: string | null;
  operationId?: string | null;
  dispatchId?: Sha256 | null;
  effectState?: LedgerEventV1["effectState"];
  open?: boolean;
}): LedgerEventV1 {
  const startedAt = new Date().toISOString();
  const event = {
    format: "1" as const,
    ...fields,
    operationId,
    dispatchId,
    effectState,
    startedAt,
    finishedAt: open ? null : startedAt,
    toolVersion: "v1",
    failure,
  };
  return { ...event, eventId: eventIdFor(event) };
}

type AttemptSeed = Pick<
  LedgerEventV1,
  | "estateHash"
  | "snapshotHash"
  | "sqlHash"
  | "fromState"
  | "toState"
  | "transitionHash"
  | "direction"
>;

/** An attempt's id: the id of its `started` event under the zero attempt. */
export function attemptIdFor(seed: AttemptSeed): Sha256 {
  return ledgerEvent({
    ...seed,
    attemptId: "0".repeat(64),
    kind: "started",
    open: true,
  }).eventId;
}

export interface AttemptEvents {
  readonly attemptId: Sha256;
  event(
    kind: LedgerEventV1["kind"],
    effectState: LedgerEventV1["effectState"],
    step?: {
      readonly operationId: string | null;
      readonly dispatchId: Sha256 | null;
    },
    failure?: string
  ): LedgerEventV1;
}

export function attemptEvents(
  seed: AttemptSeed & Pick<LedgerEventV1, "resetPlan">,
  attemptId: Sha256 = attemptIdFor(seed)
): AttemptEvents {
  return {
    attemptId,
    event: (kind, effectState, step, failure) =>
      ledgerEvent({
        ...seed,
        attemptId,
        kind,
        effectState,
        operationId: step?.operationId ?? null,
        dispatchId: step?.dispatchId ?? null,
        failure,
        open: OPENING_KINDS.has(kind),
      }),
  };
}

/** Whether a read marker is the one expected; two absent markers are. */
export function sameMarker(
  marker: MarkerIdentity | null,
  expected: MarkerIdentity | null
): boolean {
  return (
    marker?.revision === expected?.revision &&
    marker?.pathHash === expected?.pathHash
  );
}

/** Compare-and-swaps the marker from `current` to the one `path` ends at. */
export async function advanceMarker(
  producer: AnyDriver,
  driver: BoundMigrationDriver,
  estateHash: Sha256,
  current: MigrationMarkerV1 | null,
  path: MigrationMarkerV1["path"],
  snapshotHash: Sha256,
  revisionStep = 1,
  predicates?: readonly MarkerIndexPredicateV1[]
): Promise<MigrationMarkerV1> {
  const next = markerFromPath(
    estateHash,
    snapshotHash,
    path,
    (current?.revision ?? 0) + revisionStep
  );
  await casMarker(producer, driver, current, next, predicates);
  return next;
}

function parsePayload(value: unknown): unknown {
  if (typeof value === "string") return JSON.parse(value);
  return value;
}

export function unfinishedAttempts(
  events: readonly LedgerEventV1[]
): readonly LedgerEventV1[] {
  const started = new Map<string, LedgerEventV1>();
  const closed = new Set<string>();
  for (const event of events) {
    if (OPENING_KINDS.has(event.kind)) started.set(event.attemptId, event);
    if (CLOSING_KINDS.has(event.kind)) closed.add(event.attemptId);
  }
  return [...started.values()].filter((event) => !closed.has(event.attemptId));
}
