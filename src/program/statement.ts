/** A statement being compiled: what it binds, what it decides, and its text as plan fragments. */
import { arrayLiteralText } from "@adapters/shared/array-literal";
import { GuardRef } from "@adapters/shared/program-batch";
import type { WireDialect, WireScalarSpec } from "@adapters/shared/wire-encode";
import { Sql, sql } from "@sql";
import { bytesToHex } from "@validation/primitives/binary-shapes";
import type { DecimalDescriptor } from "@validation/primitives/decimal-codec";
import { isUint8Array } from "@validation/value-guards";
import { JsonParameter } from "../sql/json-parameter";
import { planSpec } from "./compact";
import { Hole, type InputFacts } from "./input";
import { literalsOf } from "./run";
import type { Column } from "./samples";
import {
  type GenToken,
  Given,
  Made,
  mapValues,
  NO_VALUE,
  RowFieldToken,
  refuse,
  Token,
} from "./token";
import type {
  Fragment,
  PlanBind,
  PlanChoice,
  PlanConst,
  ProgramTarget,
  Slot,
} from "./types";

/** Where a statement binds what the plan decides. */
export class Bound {
  readonly fragment: Fragment;
  constructor(fragment: Fragment) {
    this.fragment = fragment;
  }
}

/** Where a statement takes the form a choice answers. */
export class Branch {
  readonly choice: number;
  readonly arms: Readonly<Record<string, Sql>>;
  constructor(choice: number, arms: Readonly<Record<string, Sql>>) {
    this.choice = choice;
    this.arms = arms;
  }
}

const marked = (marker: Bound | Branch): Sql => new Sql(["", ""], [marker]);
const placed = (fragment: Fragment): Sql => marked(new Bound(fragment));
/** The arm `choice` answers, as SQL. */
export const branch = (
  choice: number,
  arms: Readonly<Record<string, Sql>>
): Sql => marked(new Branch(choice, arms));

/** What JSON has no value for, as a plan holds it. */
export const tagged = (value: bigint | Uint8Array): PlanConst =>
  typeof value === "bigint"
    ? { $t: "bigint", v: String(value) }
    : { $t: "bytes", v: bytesToHex(value) };

/** The inputs a program declares, as they are numbered: its server's last. */
export type Declared = readonly (readonly [name: string, facts: InputFacts])[];

const CLOCKS: ReadonlySet<string> = new Set(["now", "date", "time"]);
const GUARD_REF_PREFIX = "'__viborm_assert__";

/** The binds, choices and slots of one plan, each stated once. */
export class PlanState {
  /** Its inputs, what its server gives among them last, then what its rules read. */
  readonly slots: Slot[];
  /** How many of them its caller gives: the first. */
  readonly inputCount: number;
  /** Each scope the server may give with those it allows, where a rule reads them. */
  scopes?: Readonly<Record<string, readonly string[]>>;
  readonly binds: PlanBind[] = [];
  readonly choices: PlanChoice[] = [];
  /** The tables its statements read, as the database names them. */
  readTables = new Set<string>();
  /** The tables its statements write. */
  readonly writeTables = new Set<string>();
  readonly target: ProgramTarget;
  readonly dialect: WireDialect;
  readonly #noLimit: Sql;
  /** What each input's columns said of it, where two may not differ. */
  readonly #facts = new Map<string, string>();
  readonly #indexes = new Map<string, number>();
  /** The places a value, a choice or a window was written for. */
  readonly #placed = new Set<string>();

  constructor(
    inputs: Declared,
    dialect: WireDialect,
    target: ProgramTarget,
    noLimit = sql.raw("NULL")
  ) {
    const slotOf = (
      name: string,
      { bound: _, default: _default, fields, ...facts }: InputFacts
    ): Slot => ({
      name,
      ...facts,
      ...(fields && {
        fields: fields.map(([fieldName, fieldFacts]) =>
          slotOf(fieldName, fieldFacts)
        ),
      }),
    });
    // A default is judged once its column has said what it takes.
    this.slots = inputs.map(([name, facts]) => slotOf(name, facts));
    this.inputCount = inputs.filter(([, facts]) => !facts.bound).length;
    this.#noLimit = noLimit;
    this.dialect = dialect;
    this.target = target;
  }

  #index<T>(list: T[], entry: T, tag: string): number {
    const key = tag + JSON.stringify(entry);
    let index = this.#indexes.get(key);
    if (index === undefined) {
      index = list.push(entry) - 1;
      this.#indexes.set(key, index);
    }
    return index;
  }
  /** What the server gives at `path`, `facts` of it. */
  given(
    path: readonly string[],
    facts: Omit<Slot, "name" | "path" | "fields">
  ): Given {
    const name = path.join(".");
    const index = this.slots.push({
      name,
      ...facts,
      ...(path.length > 1 && { path }),
    });
    return new Given(index - 1, name, facts, `server.${name}`);
  }
  /** What `write` answers, a statement no one sends: it reads no table. */
  unsent<T>(write: () => T): T {
    const { readTables } = this;
    this.readTables = new Set();
    const written = write();
    this.readTables = readTables;
    return written;
  }
  bind(entry: PlanBind): number {
    return this.#index(this.binds, entry, "b");
  }
  /**
   * What `token` generates, one value however many places bind it: every
   * column an identifier may go to stores it alike, so it has one bind, and
   * those of an instant all read the call's.
   */
  generated(token: GenToken, spec: WireScalarSpec | undefined): number {
    const { binds, gen } = token;
    const entry: PlanBind = {
      ...gen,
      ...(token.perRow && !CLOCKS.has(gen.g) && { row: 1 as const }),
      ...(spec && { spec: planSpec(spec) }),
    };
    // Every clock of a call reads its one instant.
    if (CLOCKS.has(gen.g)) return this.bind(entry);
    const way = JSON.stringify(spec) ?? "";
    let index = binds.get(way);
    if (index === undefined) {
      index = this.binds.push(entry) - 1;
      binds.set(way, index);
    }
    return index;
  }
  /** An identifier of the call's own, together with its bind index. */
  freshWithBind(): { readonly sql: Sql; readonly bind: number } {
    const bind = this.binds.push({ g: "uuid" }) - 1;
    return { sql: placed({ p: bind }), bind };
  }
  choice(entry: PlanChoice): number {
    return this.#index(this.choices, entry, "c");
  }
  place(token: Token): void {
    this.#placed.add(token.path);
  }
  /** No place of a step may be left unwritten: the plan would drop what it says. */
  requirePlaced(tokens: readonly Token[]): void {
    for (const token of tokens)
      if (!this.#placed.has(token.path)) token.refuse(NO_VALUE);
    this.#placed.clear();
  }
  /** The type and facts of what `token` stands for, held to the column it meets. */
  admit(token: Token, column: Column): void {
    if (token instanceof Made) {
      token.meets(column);
      return;
    }
    const { type, enumValues } = token.facts;
    const { spec } = column;
    token.fits(column, type, enumValues);
    if (type === "string") this.state(token, "id", spec.id);
    if (type === "decimal") this.state(token, "decimal", spec.decimal!);
    if (type === "vector") {
      const slot =
        token instanceof RowFieldToken
          ? this.slots[token.input]!.fields![token.field]!
          : this.slots[token.input]!;
      if (
        slot.dimension !== undefined &&
        spec.dimension !== undefined &&
        slot.dimension !== spec.dimension
      )
        token.refuse(
          `declares dimension ${slot.dimension}, which does not match column dimension ${spec.dimension}`
        );
      if (spec.dimension !== undefined)
        this.state(token, "dimension", spec.dimension);
      this.state(token, "vectorStorage", spec.vectorStorage);
    }
  }
  /** `fact` of `token`'s input, one for the whole plan. */
  state(
    token: Token,
    fact:
      | "id"
      | "decimal"
      | "nonNegative"
      | "nonZero"
      | "dimension"
      | "vectorStorage",
    value:
      | Slot["id"]
      | DecimalDescriptor
      | number
      | "vector"
      | "halfvec"
      | true
      | undefined
  ): void {
    const key =
      token instanceof RowFieldToken
        ? `${token.input}.${token.field}.${fact}`
        : `${token.input}.${fact}`;
    const said = JSON.stringify(value) ?? "";
    const before = this.#facts.get(key);
    if (before !== undefined && before !== said)
      token.refuse(
        `is compared with columns of different domains (${fact}): declare one input for each`
      );
    this.#facts.set(key, said);
    if (value === undefined) return;
    if (token instanceof RowFieldToken) {
      const parent = this.slots[token.input]!;
      const fields = [...parent.fields!];
      fields[token.field] = { ...fields[token.field]!, [fact]: value };
      this.slots[token.input] = { ...parent, fields };
    } else {
      this.slots[token.input] = { ...this.slots[token.input]!, [fact]: value };
    }
  }

  /** A parameter as JSON data, and as the raw client is given it. */
  constant(value: unknown): PlanConst {
    if (value === null || typeof value === "string") return value;
    if (typeof value === "boolean") {
      if (this.dialect !== "sqlite") return value;
      return value ? 1 : 0;
    }
    if (typeof value === "number" && Number.isFinite(value)) return value;
    // D1 binds no bigint, and its driver sends the digits.
    if (typeof value === "bigint")
      return this.target === "d1" ? String(value) : tagged(value);
    if (value instanceof JsonParameter) return { $t: "json", v: value.json };
    if (value instanceof Date) return { $t: "date", v: value.toISOString() };
    if (isUint8Array(value)) return tagged(value);
    if (Array.isArray(value))
      return value.map((member) => this.constant(member));
    if (value instanceof Hole)
      refuse(
        `Input '${value.name}' cannot stand inside an SQL fragment of a program.`
      );
    return refuse("A program cannot carry a parameter that JSON cannot hold.");
  }

  /** Whether the raw client is given the same thing for both. */
  same(left: unknown, right: unknown): boolean {
    // What a rule put in a column's own expression, whatever is compared to it.
    if (left instanceof Bound || left instanceof Branch) return true;
    const text = (value: unknown) => {
      if (value instanceof JsonParameter) return JSON.stringify(value.json);
      // PostgreSQL alone is sent an array, which its client writes as this text.
      return JSON.stringify(
        this.constant(Array.isArray(value) ? arrayLiteralText(value) : value)
      );
    };
    return text(left) === text(right);
  }

  /** A `LIMIT` or an `OFFSET`, and what says there is none. */
  window(token: Token, signed = false): Sql {
    const { type, list, nullable, optional } = token.facts;
    if (token instanceof Made) token.refuse(NO_VALUE);
    if (type !== "int" || list || nullable)
      token.refuse('must be declared "int"');
    const skip = token.key === "skip";
    if (skip) this.state(token, "nonNegative", true);
    this.place(token);
    const { input } = token;
    const bind = this.bind(signed ? { i: input, abs: true } : input);
    const given = placed(this.dialect === "mysql" ? { i: bind } : { p: bind });
    if (!optional) return given;
    return branch(this.choice(["p", input]), {
      absent: skip ? sql.raw("0") : this.#noLimit,
      present: given,
    });
  }

  fragments(fragment: Sql): Fragment[] {
    const { runs, values } = Sql.peekRuns(
      fragment,
      (node) => node instanceof GuardRef
    );
    const parts: Fragment[] = [];
    const write = (part: Fragment): void => {
      if (part !== "") parts.push(part);
    };
    let valueIndex = 0;
    for (let i = 0; i < runs.length; i++) {
      const run = runs[i]!;
      if (run.opaque) {
        write({
          g: Number.parseInt(run.text.slice(GUARD_REF_PREFIX.length, -1), 10),
        });
        continue;
      }
      write(run.text);
      if (i + 1 < runs.length && !runs[i + 1]!.opaque) {
        const value = values[valueIndex++];
        if (value instanceof Bound) write(value.fragment);
        else if (value instanceof Branch) write(this.#branch(value));
        else if (
          value instanceof Token &&
          (value.key === "take" || value.key === "skip")
        )
          // The engine writes a group's window as the values it was given.
          for (const part of this.fragments(this.window(value))) write(part);
        else write({ p: this.bind({ v: this.constant(value) }) });
      }
    }
    return parts;
  }

  /** The two forms most branches take have fragments of their own. */
  #branch({ choice, arms }: Branch): Fragment {
    const b = mapValues(arms, (arm) => this.fragments(arm));
    const { t, f, present, absent } = b;
    const [yes, no] = literalsOf(this.dialect);
    const writes = (arm: readonly Fragment[], text: string) =>
      arm.length === 1 && arm[0] === text;
    if (t && f && writes(t, yes) && writes(f, no)) return { t: choice };
    const [none = "", ...more] = absent ?? [];
    if (!(present && absent) || typeof none !== "string" || more.length > 0)
      return { c: choice, b };
    return { o: choice, y: present, ...(none !== yes && { n: none }) };
  }
}

const bytesOf = (text: string): number => new TextEncoder().encode(text).length;
/** The longest a dialect writes for true or for false. */
const LITERAL_BYTES = 5;

/** The most bytes `parts` may write; a parameter counts as its placeholder. */
export function widest(parts: readonly Fragment[]): number {
  let bytes = 0;
  for (const part of parts) {
    if (typeof part === "string") bytes += bytesOf(part);
    else if ("b" in part)
      bytes += Math.max(...Object.values(part.b).map(widest));
    else if ("t" in part) bytes += LITERAL_BYTES;
    else if ("y" in part)
      bytes += Math.max(
        widest(part.y),
        part.n === undefined ? LITERAL_BYTES : bytesOf(part.n)
      );
    else if ("g" in part) bytes += 23;
    else bytes += 4;
  }
  return bytes;
}
