/**
 * Structural validation and deep-frozen detached cloning of `PlanBody`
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

const VALID_KINDS: Readonly<Record<InputKind, true>> = {
  string: true,
  int: true,
  number: true,
  boolean: true,
  bigint: true,
  decimal: true,
  datetime: true,
  date: true,
  time: true,
  blob: true,
  json: true,
  point: true,
  vector: true,
  enum: true,
  order: true,
  object: true,
  rows: true,
};

const VALID_GENS: Readonly<Record<GenKind, true>> = {
  now: true,
  date: true,
  time: true,
  uuid: true,
  uuidv7: true,
  ulid: true,
  ksuid: true,
  nanoid: true,
};

const VALID_GUARD_KINDS: Readonly<Record<GuardFailureKind, true>> = {
  notFound: true,
  forbidden: true,
  nestedWrite: true,
  query: true,
  foreignKey: true,
};

const VALID_CONST_TAGS: ReadonlySet<string> = new Set([
  "bigint",
  "bytes",
  "date",
  "json",
  "point",
]);

const UNARY_CHOICE_KINDS: ReadonlySet<string> = new Set([
  "p",
  "n",
  "e",
  "o",
  "s",
  "m",
]);

const MAX_VECTOR_DIM = 16_000;
const MAX_TREE_DEPTH = 64;
const SLOT_MARKS = /\W/;

const isNonNegInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

const inRange = (v: unknown, limit: number): v is number =>
  isNonNegInt(v) && v < limit;

function isConditionTest(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 1) return false;
  const key = keys[0]!;
  if (key === "exists") return typeof value.exists === "boolean";
  if (key === "in") return Array.isArray(value.in);
  if (key === "hasSome") return Array.isArray(value.hasSome);
  return key === "equals" || key === "has";
}

const FRAG_KEYS: Readonly<Record<string, readonly string[]>> = {
  p: ["p"],
  i: ["i"],
  e: ["e", "w"],
  g: ["g"],
  t: ["t"],
  o: ["o", "y", "n"],
  c: ["c", "b"],
};

export function deepFreezeClone<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value))
    return Object.freeze(value.map(deepFreezeClone)) as unknown as T;
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    const cloned = deepFreezeClone((value as Record<string, unknown>)[key]);
    if (key === "__proto__")
      Object.defineProperty(copy, key, {
        value: cloned,
        enumerable: true,
        writable: false,
        configurable: false,
      });
    else copy[key] = cloned;
  }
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
  const fail = (reason: string): never => {
    throw new ProgramError(
      "INVALID_PAYLOAD",
      `${hash ? `Stored program '${hash}'` : "Plan"} is structurally invalid: ${reason}`
    );
  };
  const ok = (cond: boolean, reason: string): void => {
    if (!cond) fail(reason);
  };

  ok(isRecord(raw), "plan body must be an object.");
  const rec = raw as Record<string, unknown>;
  ok(
    rec.v === 1 || rec.v === 2 || rec.v === 3,
    `unsupported plan version '${String(rec.v)}'.`
  );
  ok(
    typeof rec.target === "string" && Object.hasOwn(TARGET_DIALECT, rec.target),
    `unknown target '${String(rec.target)}'.`
  );
  const target = rec.target as ProgramTarget;
  const planDialect = TARGET_DIALECT[target];
  ok(
    expectedDialect === undefined || planDialect === expectedDialect,
    `target '${target}' (${planDialect}) does not match store dialect '${expectedDialect}'.`
  );
  ok(
    expectedTarget !== "d1" || target === "d1",
    "D1 store requires plans compiled for target 'd1'."
  );
  ok(
    rec.numbered === undefined || rec.numbered === true,
    "'numbered' must be true when present."
  );
  ok(
    rec.profile === undefined || isRecord(rec.profile),
    "'profile' must be an object when present."
  );

  const checkConst = (v: unknown, depth = 0): void => {
    ok(depth <= MAX_TREE_DEPTH, "constant nesting too deep.");
    if (
      v === null ||
      typeof v === "string" ||
      typeof v === "boolean" ||
      (typeof v === "number" && Number.isFinite(v))
    )
      return;
    if (Array.isArray(v)) {
      for (const item of v) checkConst(item, depth + 1);
      return;
    }
    ok(
      isRecord(v) && typeof v.$t === "string" && VALID_CONST_TAGS.has(v.$t),
      "invalid constant value."
    );
    const tagged = v as { readonly $t: string; readonly v: unknown };
    if (tagged.$t === "point") {
      ok(
        Array.isArray(tagged.v) &&
          tagged.v.length === 2 &&
          typeof tagged.v[0] === "number" &&
          typeof tagged.v[1] === "number" &&
          Number.isFinite(tagged.v[0]) &&
          Number.isFinite(tagged.v[1]),
        "invalid point constant."
      );
      return;
    }
    ok(typeof tagged.v === "string", `invalid ${tagged.$t} constant.`);
  };

  const checkDomain = (
    obj: Record<string, unknown>,
    allowFields: boolean
  ): void => {
    ok(
      typeof obj.type === "string" && Object.hasOwn(VALID_KINDS, obj.type),
      `unknown domain type '${String(obj.type)}'.`
    );
    ok(
      obj.decimal === undefined ||
        (Array.isArray(obj.decimal) &&
          obj.decimal.length === 2 &&
          isNonNegInt(obj.decimal[0]) &&
          isNonNegInt(obj.decimal[1])),
      "invalid decimal descriptor."
    );
    ok(
      obj.id === undefined ||
        (Array.isArray(obj.id) && obj.id.length >= 2 && obj.id.length <= 4),
      "invalid id descriptor."
    );
    ok(
      obj.dimension === undefined ||
        (typeof obj.dimension === "number" &&
          Number.isSafeInteger(obj.dimension) &&
          obj.dimension >= 1 &&
          obj.dimension <= MAX_VECTOR_DIM),
      "invalid vector dimension."
    );
    ok(
      obj.vectorStorage === undefined ||
        obj.vectorStorage === "vector" ||
        obj.vectorStorage === "halfvec",
      "invalid vectorStorage."
    );
    ok(
      obj.enumValues === undefined ||
        (Array.isArray(obj.enumValues) &&
          obj.enumValues.every((e) => typeof e === "string")),
      "invalid enumValues."
    );
    if (obj.default !== undefined) checkConst(obj.default);
    if (obj.fields !== undefined) {
      ok(allowFields && Array.isArray(obj.fields), "invalid row fields.");
      const seen = new Set<string>();
      for (const f of obj.fields as unknown[]) checkSlot(f, seen, false);
    }
  };

  const checkSlot = (
    slot: unknown,
    seen: Set<string>,
    allowFields: boolean
  ): void => {
    let name: unknown;
    if (Array.isArray(slot)) {
      ok(
        slot.length === 2 && typeof slot[1] === "string",
        "invalid compact slot tuple."
      );
      name = slot[0];
      const base = (slot[1] as string).split(SLOT_MARKS, 1)[0]!;
      ok(
        Object.hasOwn(VALID_KINDS, base),
        `unknown compact slot type '${slot[1]}'.`
      );
    } else {
      ok(isRecord(slot), "slot must be a tuple or object.");
      const s = slot as Record<string, unknown>;
      name = s.name;
      checkDomain(s, allowFields);
    }
    ok(
      typeof name === "string" && name.length > 0 && !seen.has(name),
      `invalid or duplicate slot name '${String(name)}'.`
    );
    seen.add(name as string);
  };

  const inputs = rec.inputs ?? [];
  const bound = rec.bound ?? [];
  ok(
    Array.isArray(inputs) && Array.isArray(bound),
    "'inputs' and 'bound' must be arrays."
  );

  const rowFieldCounts = new Map<number, number>();
  const registerSlots = (list: readonly unknown[], offset: number): void => {
    const names = new Set<string>();
    for (let i = 0; i < list.length; i++) {
      const slot = list[i];
      checkSlot(slot, names, true);
      if (isRecord(slot) && slot.type === "rows" && Array.isArray(slot.fields))
        rowFieldCounts.set(offset + i, slot.fields.length);
    }
  };
  registerSlots(inputs as unknown[], 0);
  registerSlots(bound as unknown[], (inputs as unknown[]).length);
  const slotCount = (inputs as unknown[]).length + (bound as unknown[]).length;

  ok(
    rec.scopes === undefined ||
      (Array.isArray(rec.scopes) &&
        (rec.scopes.length === 1 || rec.scopes.length === 2) &&
        Array.isArray(rec.scopes[0]) &&
        rec.scopes[0].every((s) => typeof s === "string")),
    "invalid 'scopes' metadata."
  );

  const binds = rec.binds ?? [];
  ok(Array.isArray(binds), "'binds' must be an array.");
  for (const bind of binds as unknown[]) {
    if (typeof bind === "number") {
      ok(inRange(bind, slotCount), "bind slot index out of range.");
      continue;
    }
    ok(isRecord(bind), "invalid bind entry.");
    const b = bind as Record<string, unknown>;
    if ("v" in b) checkConst(b.v);
    else if ("g" in b)
      ok(
        typeof b.g === "string" && Object.hasOwn(VALID_GENS, b.g),
        `unknown generator '${String(b.g)}'.`
      );
    else if ("r" in b) {
      const fieldCount = isNonNegInt(b.r) ? rowFieldCounts.get(b.r) : undefined;
      ok(
        fieldCount !== undefined && inRange(b.f, fieldCount),
        "invalid row bind."
      );
    } else if ("i" in b) ok(inRange(b.i, slotCount), "bind 'i' out of range.");
    else fail("unrecognized bind shape.");
  }

  const choices = rec.choices ?? [];
  ok(Array.isArray(choices), "'choices' must be an array.");
  for (let idx = 0; idx < (choices as unknown[]).length; idx++) {
    const choice = (choices as unknown[])[idx];
    ok(
      Array.isArray(choice) &&
        choice.length >= 2 &&
        typeof choice[0] === "string",
      `invalid choice at index ${idx}.`
    );
    const [kind, ...rest] = choice as [string, ...unknown[]];
    if (kind === "t")
      ok(
        rest.every((ref) => inRange(ref, idx)),
        `choice 't' at index ${idx} references invalid or cyclic choice.`
      );
    else if (kind === "a")
      ok(
        rest.every((ref) => inRange(ref, slotCount)),
        "choice 'a' slot index out of range."
      );
    else if (kind === "c")
      ok(
        rest.length === 2 &&
          inRange(rest[0], slotCount) &&
          isConditionTest(rest[1]),
        `invalid condition choice 'c' at index ${idx}.`
      );
    else if (UNARY_CHOICE_KINDS.has(kind))
      ok(
        rest.length === 1 && inRange(rest[0], slotCount),
        `choice '${kind}' slot index out of range.`
      );
    else fail(`invalid choice kind '${kind}' at index ${idx}.`);
  }

  ok(Array.isArray(rec.statements), "'statements' must be an array.");
  const stmts = rec.statements as unknown[];
  const guardOwners: number[] = [];
  if (rec.guards !== undefined) {
    ok(Array.isArray(rec.guards), "invalid plan guard metadata.");
    for (const g of rec.guards as unknown[]) {
      ok(
        isRecord(g) &&
          inRange(g.statement, stmts.length) &&
          typeof g.model === "string" &&
          typeof g.operation === "string" &&
          typeof g.kind === "string" &&
          Object.hasOwn(VALID_GUARD_KINDS, g.kind) &&
          typeof g.message === "string" &&
          (g.relation === undefined || typeof g.relation === "string") &&
          (g.reason === undefined || typeof g.reason === "string"),
        "invalid plan guard metadata."
      );
      guardOwners.push((g as { readonly statement: number }).statement);
    }
  }

  const bindCount = (binds as unknown[]).length;
  const choiceCount = (choices as unknown[]).length;

  const checkConds = (conds: unknown): void => {
    ok(
      Array.isArray(conds) &&
        conds.every(
          (c) =>
            Array.isArray(c) &&
            c.length === 2 &&
            inRange(c[0], choiceCount) &&
            typeof c[1] === "string"
        ),
      "invalid statement guard condition."
    );
  };

  const checkFragments = (
    parts: unknown,
    stmtIndex: number | undefined,
    depth = 0
  ): void => {
    ok(Array.isArray(parts), "expected fragment array.");
    for (const frag of parts as unknown[]) {
      ok(depth <= MAX_TREE_DEPTH, "fragment nesting too deep.");
      if (typeof frag === "string") continue;
      ok(isRecord(frag), "fragment must be a string or object.");
      const f = frag as Record<string, unknown>;
      const keys = Object.keys(f);
      const kind = keys.find((k) => Object.hasOwn(FRAG_KEYS, k));
      ok(
        kind !== undefined && keys.every((k) => FRAG_KEYS[kind]!.includes(k)),
        "unrecognized or ambiguous fragment shape."
      );
      if (kind === "p" || kind === "i" || kind === "e") {
        ok(inRange(f[kind], bindCount), "fragment bind index out of range.");
        ok(
          kind !== "e" ||
            f.w === undefined ||
            (Array.isArray(f.w) &&
              f.w.length === 2 &&
              typeof f.w[0] === "string" &&
              typeof f.w[1] === "string"),
          "invalid list wrapper 'w'."
        );
      } else if (kind === "g") {
        ok(
          stmtIndex !== undefined &&
            inRange(f.g, guardOwners.length) &&
            guardOwners[f.g] === stmtIndex,
          "guard ref 'g' out of range or mismatched statement."
        );
      } else if (kind === "t") {
        ok(inRange(f.t, choiceCount), "choice ref 't' out of range.");
      } else if (kind === "o") {
        ok(inRange(f.o, choiceCount), "choice ref 'o' out of range.");
        checkFragments(f.y, stmtIndex, depth + 1);
        ok(
          f.n === undefined || typeof f.n === "string",
          "fragment 'n' must be a string."
        );
      } else {
        ok(
          inRange(f.c, choiceCount) && isRecord(f.b),
          "invalid choice branch fragment."
        );
        for (const arm of Object.values(f.b as Record<string, unknown>))
          checkFragments(arm, stmtIndex, depth + 1);
      }
    }
  };

  for (let stmtIndex = 0; stmtIndex < stmts.length; stmtIndex++) {
    const stmt = stmts[stmtIndex];
    if (Array.isArray(stmt)) {
      checkFragments(stmt, stmtIndex);
    } else if (isRecord(stmt) && "r" in stmt) {
      ok(
        isNonNegInt(stmt.r) &&
          rowFieldCounts.has(stmt.r) &&
          typeof stmt.d === "string",
        "malformed repeated statement."
      );
      if (stmt.w !== undefined) checkConds(stmt.w);
      checkFragments(stmt.p, stmtIndex);
      if (stmt.f !== undefined) checkFragments(stmt.f, stmtIndex);
      checkFragments(stmt.t, stmtIndex);
      checkFragments(stmt.x, stmtIndex);
    } else if (isRecord(stmt) && "s" in stmt) {
      if (stmt.w !== undefined) checkConds(stmt.w);
      checkFragments(stmt.s, stmtIndex);
    } else fail("unrecognized statement shape.");
  }

  if (rec.restore !== undefined) {
    ok(Array.isArray(rec.restore), "'restore' must be an array.");
    for (const entry of rec.restore as unknown[]) {
      ok(isRecord(entry), "invalid restore statement.");
      const e = entry as Record<string, unknown>;
      if (e.w !== undefined) checkConds(e.w);
      checkFragments(e.s, undefined);
    }
  }

  ok(
    (rec.writes === undefined || rec.writes === true) &&
      (rec.deferredRefusal === undefined || rec.deferredRefusal === true),
    "'writes' and 'deferredRefusal' must be true when present."
  );

  const checkShape = (shape: unknown, depth = 0): void => {
    ok(depth <= MAX_TREE_DEPTH, "shape nesting too deep.");
    if (typeof shape === "string") return;
    ok(isRecord(shape), "shape must be a string or object.");
    const s = shape as Record<string, unknown>;
    if ("type" in s) {
      checkDomain(s, false);
      return;
    }
    if ("fields" in s || "arms" in s) {
      const map = "fields" in s ? s.fields : s.arms;
      ok(isRecord(map), "shape map must be an object.");
      for (const child of Object.values(map as Record<string, unknown>))
        checkShape(child, depth + 1);
      return;
    }
    if ("row" in s) {
      checkShape(s.row, depth + 1);
      ok(
        typeof s.reversed !== "number" || inRange(s.reversed, choiceCount),
        "collection shape 'reversed' choice out of range."
      );
      if ("identity" in s) {
        ok(Array.isArray(s.identity), "recursive shape missing 'identity'.");
        for (const idShape of s.identity as unknown[])
          checkShape(idShape, depth + 1);
      }
      return;
    }
    fail("unrecognized answer shape.");
  };

  const checkAnswer = (node: unknown, depth = 0): void => {
    ok(depth <= MAX_TREE_DEPTH, "answer tree too deep.");
    ok(
      isRecord(node) && typeof node.as === "string",
      "answer node must be an object with 'as'."
    );
    const a = node as Record<string, unknown>;
    switch (a.as) {
      case "void":
        return;
      case "count":
        ok(
          (a.step === undefined || inRange(a.step, stmts.length)) &&
            (a.count === "rows" || a.count === "rowCount"),
          "invalid count answer."
        );
        return;
      case "many":
      case "first":
      case "field":
        ok(
          (a.step === undefined || inRange(a.step, stmts.length)) &&
            (a.as !== "field" || typeof a.field === "string") &&
            (typeof a.reversed !== "number" ||
              inRange(a.reversed, choiceCount)),
          "invalid row answer."
        );
        checkShape(a.shape, depth + 1);
        return;
      case "record":
        ok(Array.isArray(a.entries), "record answer missing 'entries'.");
        for (const entry of a.entries as unknown[]) {
          ok(
            Array.isArray(entry) &&
              entry.length === 2 &&
              typeof entry[0] === "string",
            "invalid record answer entry."
          );
          checkAnswer((entry as unknown[])[1], depth + 1);
        }
        return;
      case "tuple":
        ok(Array.isArray(a.items), "tuple answer missing 'items'.");
        for (const item of a.items as unknown[]) checkAnswer(item, depth + 1);
        return;
      case "cases":
        ok(Array.isArray(a.arms), "cases answer missing 'arms'.");
        for (const arm of a.arms as unknown[]) {
          ok(Array.isArray(arm) && arm.length === 2, "invalid cases arm.");
          checkConds((arm as unknown[])[0]);
          checkAnswer((arm as unknown[])[1], depth + 1);
        }
        return;
      default:
        fail(`unknown answer kind '${a.as}'.`);
    }
  };

  checkAnswer(rec.answer);
  return deepFreezeClone(rec as unknown as PlanBody);
}
