/**
 * Deep structural validation and deep-frozen detached cloning of `PlanBody`
 * before caching or executing stored plans.
 *
 * Pure leaf module: imports zero ORM, schema, driver, or adapter code.
 */
import type { WireDialect } from "@adapters/shared/wire-encode";
import { isRecord } from "@validation/value-guards";
import { ProgramError } from "./error";
import type {
  GenKind,
  GuardFailureKind,
  InputKind,
  PlanBody,
  ProgramTarget,
} from "./types";

const TARGET_DIALECT: Readonly<Record<ProgramTarget, WireDialect>> = {
  pg: "postgresql",
  mysql: "mysql",
  sqlite: "sqlite",
  d1: "sqlite",
};

const VALID_KINDS: ReadonlySet<string> = new Set<InputKind>([
  "string",
  "int",
  "number",
  "boolean",
  "bigint",
  "decimal",
  "datetime",
  "date",
  "time",
  "blob",
  "json",
  "point",
  "vector",
  "enum",
  "order",
  "object",
  "rows",
]);

const VALID_GENS: ReadonlySet<string> = new Set<GenKind>([
  "now",
  "date",
  "time",
  "uuid",
  "uuidv7",
  "ulid",
  "ksuid",
  "nanoid",
]);

const VALID_GUARD_KINDS: ReadonlySet<string> = new Set<GuardFailureKind>([
  "notFound",
  "forbidden",
  "nestedWrite",
  "query",
]);

const VALID_CONST_TAGS: ReadonlySet<string> = new Set([
  "bigint",
  "bytes",
  "date",
  "json",
  "point",
]);

const VALID_CHOICE_KINDS: ReadonlySet<string> = new Set([
  "p",
  "n",
  "e",
  "o",
  "s",
  "m",
  "v",
  "c",
  "a",
  "t",
]);

const MAX_VECTOR_DIM = 16_000;
const MAX_TREE_DEPTH = 64;
const SLOT_MARKS = /\W/;

const fail = (hash: string | undefined, reason: string): never => {
  throw new ProgramError(
    "INVALID_PAYLOAD",
    `${hash ? `Stored program '${hash}'` : "Plan"} is structurally invalid: ${reason}`
  );
};

const ensure = (
  ok: boolean,
  hash: string | undefined,
  reason: string
): void => {
  if (!ok) fail(hash, reason);
};

const isNonNegInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

const inRange = (v: unknown, limit: number): v is number =>
  isNonNegInt(v) && v < limit;

function checkConst(v: unknown, hash: string | undefined, depth = 0): void {
  ensure(depth <= MAX_TREE_DEPTH, hash, "constant nesting too deep.");
  if (
    v === null ||
    typeof v === "string" ||
    typeof v === "boolean" ||
    (typeof v === "number" && Number.isFinite(v))
  )
    return;
  if (Array.isArray(v)) {
    for (const item of v) checkConst(item, hash, depth + 1);
    return;
  }
  ensure(
    isRecord(v) && typeof v.$t === "string" && VALID_CONST_TAGS.has(v.$t),
    hash,
    "invalid constant value."
  );
  const rec = v as { readonly $t: string; readonly v: unknown };
  if (rec.$t === "point") {
    ensure(
      Array.isArray(rec.v) &&
        rec.v.length === 2 &&
        typeof rec.v[0] === "number" &&
        typeof rec.v[1] === "number" &&
        Number.isFinite(rec.v[0]) &&
        Number.isFinite(rec.v[1]),
      hash,
      "invalid point constant."
    );
    return;
  }
  ensure(typeof rec.v === "string", hash, `invalid ${rec.$t} constant.`);
}

function checkDomain(
  obj: Record<string, unknown>,
  hash: string | undefined,
  allowFields: boolean
): void {
  ensure(
    typeof obj.type === "string" && VALID_KINDS.has(obj.type),
    hash,
    `unknown domain type '${String(obj.type)}'.`
  );
  ensure(
    obj.decimal === undefined ||
      (Array.isArray(obj.decimal) &&
        obj.decimal.length === 2 &&
        isNonNegInt(obj.decimal[0]) &&
        isNonNegInt(obj.decimal[1])),
    hash,
    "invalid decimal descriptor."
  );
  ensure(
    obj.id === undefined ||
      (Array.isArray(obj.id) && obj.id.length >= 2 && obj.id.length <= 4),
    hash,
    "invalid id descriptor."
  );
  ensure(
    obj.dimension === undefined ||
      (typeof obj.dimension === "number" &&
        Number.isSafeInteger(obj.dimension) &&
        obj.dimension >= 1 &&
        obj.dimension <= MAX_VECTOR_DIM),
    hash,
    "invalid vector dimension."
  );
  ensure(
    obj.vectorStorage === undefined ||
      obj.vectorStorage === "vector" ||
      obj.vectorStorage === "halfvec",
    hash,
    "invalid vectorStorage."
  );
  ensure(
    obj.enumValues === undefined ||
      (Array.isArray(obj.enumValues) &&
        obj.enumValues.every((e) => typeof e === "string")),
    hash,
    "invalid enumValues."
  );
  if (obj.default !== undefined) checkConst(obj.default, hash);
  if (obj.fields !== undefined) {
    ensure(
      allowFields && Array.isArray(obj.fields),
      hash,
      "invalid row fields."
    );
    const seen = new Set<string>();
    for (const f of obj.fields as unknown[]) checkSlot(f, seen, hash, false);
  }
}

function checkSlot(
  slot: unknown,
  seen: Set<string>,
  hash: string | undefined,
  allowFields: boolean
): void {
  let name: unknown;
  if (Array.isArray(slot)) {
    ensure(
      slot.length === 2 && typeof slot[1] === "string",
      hash,
      "invalid compact slot tuple."
    );
    name = slot[0];
    const base = (slot[1] as string).split(SLOT_MARKS, 1)[0]!;
    ensure(
      VALID_KINDS.has(base),
      hash,
      `unknown compact slot type '${slot[1]}'.`
    );
  } else {
    ensure(isRecord(slot), hash, "slot must be a tuple or object.");
    const rec = slot as Record<string, unknown>;
    name = rec.name;
    checkDomain(rec, hash, allowFields);
  }
  ensure(
    typeof name === "string" && name.length > 0 && !seen.has(name),
    hash,
    `invalid or duplicate slot name '${String(name)}'.`
  );
  seen.add(name as string);
}

function checkFragmentList(
  parts: unknown,
  bindCount: number,
  choiceCount: number,
  hash: string | undefined,
  depth = 0
): void {
  ensure(Array.isArray(parts), hash, "expected fragment array.");
  for (const frag of parts as unknown[])
    checkFragment(frag, bindCount, choiceCount, hash, depth);
}

function checkFragment(
  frag: unknown,
  bindCount: number,
  choiceCount: number,
  hash: string | undefined,
  depth = 0
): void {
  ensure(depth <= MAX_TREE_DEPTH, hash, "fragment nesting too deep.");
  if (typeof frag === "string") return;
  ensure(isRecord(frag), hash, "fragment must be a string or object.");
  const rec = frag as Record<string, unknown>;
  if ("p" in rec || "i" in rec || "e" in rec) {
    const idx = "p" in rec ? rec.p : "i" in rec ? rec.i : rec.e;
    ensure(inRange(idx, bindCount), hash, "fragment bind index out of range.");
    ensure(
      !("e" in rec) ||
        rec.w === undefined ||
        (Array.isArray(rec.w) &&
          rec.w.length === 2 &&
          typeof rec.w[0] === "string" &&
          typeof rec.w[1] === "string"),
      hash,
      "invalid list wrapper 'w'."
    );
    return;
  }
  if ("g" in rec) {
    ensure(
      isNonNegInt(rec.g),
      hash,
      "guard ref 'g' must be a non-negative integer."
    );
    return;
  }
  if ("t" in rec) {
    ensure(inRange(rec.t, choiceCount), hash, "choice ref 't' out of range.");
    return;
  }
  if ("o" in rec) {
    ensure(inRange(rec.o, choiceCount), hash, "choice ref 'o' out of range.");
    checkFragmentList(rec.y, bindCount, choiceCount, hash, depth + 1);
    ensure(
      rec.n === undefined || typeof rec.n === "string",
      hash,
      "fragment 'n' must be a string."
    );
    return;
  }
  if ("c" in rec) {
    ensure(
      inRange(rec.c, choiceCount) && isRecord(rec.b),
      hash,
      "invalid choice branch fragment."
    );
    for (const arm of Object.values(rec.b as Record<string, unknown>))
      checkFragmentList(arm, bindCount, choiceCount, hash, depth + 1);
    return;
  }
  fail(hash, "unrecognized fragment shape.");
}

function checkGuardConds(
  conds: unknown,
  choiceCount: number,
  hash: string | undefined
): void {
  ensure(
    Array.isArray(conds) &&
      conds.every(
        (cond) =>
          Array.isArray(cond) &&
          cond.length === 2 &&
          inRange(cond[0], choiceCount) &&
          typeof cond[1] === "string"
      ),
    hash,
    "invalid statement guard condition."
  );
}

function checkShape(
  shape: unknown,
  choiceCount: number,
  hash: string | undefined,
  depth = 0
): void {
  ensure(depth <= MAX_TREE_DEPTH, hash, "shape nesting too deep.");
  if (typeof shape === "string") return;
  ensure(isRecord(shape), hash, "shape must be a string or object.");
  const rec = shape as Record<string, unknown>;
  if ("type" in rec) {
    checkDomain(rec, hash, false);
    return;
  }
  if ("fields" in rec || "arms" in rec) {
    const map = "fields" in rec ? rec.fields : rec.arms;
    ensure(isRecord(map), hash, "shape map must be an object.");
    for (const child of Object.values(map as Record<string, unknown>))
      checkShape(child, choiceCount, hash, depth + 1);
    return;
  }
  if ("row" in rec) {
    checkShape(rec.row, choiceCount, hash, depth + 1);
    ensure(
      typeof rec.reversed !== "number" || inRange(rec.reversed, choiceCount),
      hash,
      "collection shape 'reversed' choice out of range."
    );
    if ("identity" in rec) {
      ensure(
        Array.isArray(rec.identity),
        hash,
        "recursive shape missing 'identity'."
      );
      for (const idShape of rec.identity as unknown[])
        checkShape(idShape, choiceCount, hash, depth + 1);
    }
    return;
  }
  fail(hash, "unrecognized answer shape.");
}

function checkAnswer(
  node: unknown,
  stmtCount: number,
  choiceCount: number,
  hash: string | undefined,
  depth = 0
): void {
  ensure(depth <= MAX_TREE_DEPTH, hash, "answer tree too deep.");
  ensure(
    isRecord(node) && typeof node.as === "string",
    hash,
    "answer node must be an object with 'as'."
  );
  const rec = node as Record<string, unknown>;
  switch (rec.as) {
    case "void":
      return;
    case "count":
      ensure(
        (rec.step === undefined || inRange(rec.step, stmtCount)) &&
          (rec.count === "rows" || rec.count === "rowCount"),
        hash,
        "invalid count answer."
      );
      return;
    case "many":
    case "first":
    case "field":
      ensure(
        (rec.step === undefined || inRange(rec.step, stmtCount)) &&
          (rec.as !== "field" || typeof rec.field === "string") &&
          (typeof rec.reversed !== "number" ||
            inRange(rec.reversed, choiceCount)),
        hash,
        "invalid row answer."
      );
      checkShape(rec.shape, choiceCount, hash, depth + 1);
      return;
    case "record":
      ensure(
        Array.isArray(rec.entries),
        hash,
        "record answer missing 'entries'."
      );
      for (const entry of rec.entries as unknown[]) {
        ensure(
          Array.isArray(entry) &&
            entry.length === 2 &&
            typeof entry[0] === "string",
          hash,
          "invalid record answer entry."
        );
        checkAnswer(
          (entry as unknown[])[1],
          stmtCount,
          choiceCount,
          hash,
          depth + 1
        );
      }
      return;
    case "tuple":
      ensure(Array.isArray(rec.items), hash, "tuple answer missing 'items'.");
      for (const item of rec.items as unknown[])
        checkAnswer(item, stmtCount, choiceCount, hash, depth + 1);
      return;
    case "cases":
      ensure(Array.isArray(rec.arms), hash, "cases answer missing 'arms'.");
      for (const arm of rec.arms as unknown[]) {
        ensure(
          Array.isArray(arm) && arm.length === 2,
          hash,
          "invalid cases arm."
        );
        checkGuardConds((arm as unknown[])[0], choiceCount, hash);
        checkAnswer(
          (arm as unknown[])[1],
          stmtCount,
          choiceCount,
          hash,
          depth + 1
        );
      }
      return;
    default:
      fail(hash, `unknown answer kind '${rec.as}'.`);
  }
}

function deepFreezeClone<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value))
    return Object.freeze(
      value.map((item) => deepFreezeClone(item))
    ) as unknown as T;
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(value))
    copy[key] = deepFreezeClone((value as Record<string, unknown>)[key]);
  return Object.freeze(copy) as T;
}

export interface ValidatePlanOptions {
  readonly hash?: string;
  readonly expectedDialect?: WireDialect;
  readonly expectedTarget?: ProgramTarget;
}

/**
 * Deeply validates `raw` as a `PlanBody` and returns a detached, deeply frozen
 * copy safe to cache and pass to `run()` / `runMany()`.
 */
export function validatePlanBody(
  raw: unknown,
  options: ValidatePlanOptions = {}
): PlanBody {
  const { hash, expectedDialect, expectedTarget } = options;
  ensure(isRecord(raw), hash, "plan body must be an object.");
  const rec = raw as Record<string, unknown>;

  ensure(
    rec.v === 1 || rec.v === 2 || rec.v === 3,
    hash,
    `unsupported plan version '${String(rec.v)}'.`
  );
  ensure(
    typeof rec.target === "string" && Object.hasOwn(TARGET_DIALECT, rec.target),
    hash,
    `unknown target '${String(rec.target)}'.`
  );
  const target = rec.target as ProgramTarget;
  const planDialect = TARGET_DIALECT[target];
  ensure(
    expectedDialect === undefined || planDialect === expectedDialect,
    hash,
    `target '${target}' (${planDialect}) does not match store dialect '${expectedDialect}'.`
  );
  ensure(
    expectedTarget !== "d1" || target === "d1",
    hash,
    "D1 store requires plans compiled for target 'd1'."
  );
  ensure(
    rec.numbered === undefined || rec.numbered === true,
    hash,
    "'numbered' must be true when present."
  );
  ensure(
    rec.profile === undefined || isRecord(rec.profile),
    hash,
    "'profile' must be an object when present."
  );

  const inputs = rec.inputs ?? [];
  const bound = rec.bound ?? [];
  ensure(
    Array.isArray(inputs) && Array.isArray(bound),
    hash,
    "'inputs' and 'bound' must be arrays."
  );

  const rowFieldCounts = new Map<number, number>();
  const registerSlots = (list: readonly unknown[], offset: number): void => {
    const names = new Set<string>();
    for (let i = 0; i < list.length; i++) {
      const slot = list[i];
      checkSlot(slot, names, hash, true);
      if (isRecord(slot) && slot.type === "rows" && Array.isArray(slot.fields))
        rowFieldCounts.set(offset + i, slot.fields.length);
    }
  };
  registerSlots(inputs as unknown[], 0);
  registerSlots(bound as unknown[], (inputs as unknown[]).length);
  const slotCount = (inputs as unknown[]).length + (bound as unknown[]).length;

  ensure(
    rec.scopes === undefined ||
      (Array.isArray(rec.scopes) &&
        (rec.scopes.length === 1 || rec.scopes.length === 2) &&
        Array.isArray(rec.scopes[0]) &&
        rec.scopes[0].every((s) => typeof s === "string")),
    hash,
    "invalid 'scopes' metadata."
  );

  const binds = rec.binds ?? [];
  ensure(Array.isArray(binds), hash, "'binds' must be an array.");
  for (const bind of binds as unknown[]) {
    if (typeof bind === "number") {
      ensure(inRange(bind, slotCount), hash, "bind slot index out of range.");
      continue;
    }
    ensure(isRecord(bind), hash, "invalid bind entry.");
    const b = bind as Record<string, unknown>;
    if ("v" in b) checkConst(b.v, hash);
    else if ("g" in b)
      ensure(
        typeof b.g === "string" && VALID_GENS.has(b.g),
        hash,
        `unknown generator '${String(b.g)}'.`
      );
    else if ("r" in b) {
      const fieldCount = isNonNegInt(b.r) ? rowFieldCounts.get(b.r) : undefined;
      ensure(
        fieldCount !== undefined && inRange(b.f, fieldCount),
        hash,
        "invalid row bind."
      );
    } else if ("i" in b) {
      ensure(inRange(b.i, slotCount), hash, "bind 'i' out of range.");
    } else fail(hash, "unrecognized bind shape.");
  }

  const choices = rec.choices ?? [];
  ensure(Array.isArray(choices), hash, "'choices' must be an array.");
  for (let idx = 0; idx < (choices as unknown[]).length; idx++) {
    const choice = (choices as unknown[])[idx];
    ensure(
      Array.isArray(choice) &&
        choice.length >= 2 &&
        typeof choice[0] === "string" &&
        VALID_CHOICE_KINDS.has(choice[0]),
      hash,
      `invalid choice at index ${idx}.`
    );
    const [kind, ...rest] = choice as [string, ...unknown[]];
    if (kind === "t")
      ensure(
        rest.every((ref) => inRange(ref, idx)),
        hash,
        `choice 't' at index ${idx} references invalid or cyclic choice.`
      );
    else if (kind === "a")
      ensure(
        rest.every((ref) => inRange(ref, slotCount)),
        hash,
        "choice 'a' slot index out of range."
      );
    else
      ensure(
        inRange(rest[0], slotCount),
        hash,
        `choice '${kind}' slot index out of range.`
      );
  }

  ensure(Array.isArray(rec.statements), hash, "'statements' must be an array.");
  const stmts = rec.statements as unknown[];
  const bindCount = (binds as unknown[]).length;
  const choiceCount = (choices as unknown[]).length;
  for (const stmt of stmts) {
    if (Array.isArray(stmt)) {
      checkFragmentList(stmt, bindCount, choiceCount, hash);
    } else if (isRecord(stmt) && "r" in stmt) {
      ensure(
        isNonNegInt(stmt.r) &&
          rowFieldCounts.has(stmt.r) &&
          typeof stmt.d === "string",
        hash,
        "malformed repeated statement."
      );
      if (stmt.w !== undefined) checkGuardConds(stmt.w, choiceCount, hash);
      checkFragmentList(stmt.p, bindCount, choiceCount, hash);
      if (stmt.f !== undefined)
        checkFragmentList(stmt.f, bindCount, choiceCount, hash);
      checkFragmentList(stmt.t, bindCount, choiceCount, hash);
      checkFragmentList(stmt.x, bindCount, choiceCount, hash);
    } else if (isRecord(stmt) && "s" in stmt) {
      if (stmt.w !== undefined) checkGuardConds(stmt.w, choiceCount, hash);
      checkFragmentList(stmt.s, bindCount, choiceCount, hash);
    } else fail(hash, "unrecognized statement shape.");
  }

  if (rec.guards !== undefined) {
    ensure(
      Array.isArray(rec.guards) &&
        rec.guards.every(
          (g) =>
            isRecord(g) &&
            inRange(g.statement, stmts.length) &&
            typeof g.model === "string" &&
            typeof g.operation === "string" &&
            typeof g.kind === "string" &&
            VALID_GUARD_KINDS.has(g.kind)
        ),
      hash,
      "invalid plan guard metadata."
    );
  }

  if (rec.restore !== undefined) {
    ensure(Array.isArray(rec.restore), hash, "'restore' must be an array.");
    for (const entry of rec.restore as unknown[]) {
      ensure(isRecord(entry), hash, "invalid restore statement.");
      const e = entry as Record<string, unknown>;
      if (e.w !== undefined) checkGuardConds(e.w, choiceCount, hash);
      checkFragmentList(e.s, bindCount, choiceCount, hash);
    }
  }

  ensure(
    (rec.writes === undefined || rec.writes === true) &&
      (rec.deferredRefusal === undefined || rec.deferredRefusal === true),
    hash,
    "'writes' and 'deferredRefusal' must be true when present."
  );

  checkAnswer(rec.answer, stmts.length, choiceCount, hash);
  return deepFreezeClone(rec as unknown as PlanBody);
}
