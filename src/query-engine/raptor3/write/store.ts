/**
 * The image: what one call believes of the rows it touches.
 */
import {
  NestedWriteError,
  NotFoundError,
  TransactionError,
  UniqueConstraintError,
  UnsupportedOperationError,
} from "@errors";
import { type AnyModel, getModelKeyCatalog } from "@schema/model";
import type { Sql } from "@sql";
import { createFailureError } from "../../batch-error-attribution";
import type { PreparedGuardFailure } from "../../types";
import { type WriteKind, type WriteWatch, writeSinks } from "../../write-sinks";
import { InsertValue, JoinedValue } from "../shared/insert-value";
import {
  type PreparedProjection,
  type Query,
  readUpdate,
  refusesWhileDecoding,
  returningSafeProjection,
} from "../shared/query";
import type { EngineSchema, Input } from "../shared/schema";
import type { SqlOperationContext } from "../shared/sql-operation-context";
import { hopFieldsOf, type Membership } from "../shared/storage";
import {
  fromEntries,
  hasOwn,
  isArr,
  nameOf,
  objKeys,
  pushTo,
  same,
  scalarsOf,
} from "../shared/terms";
import {
  refusedBy,
  type Sent,
  type Statement,
  Stopped,
  type Transport,
} from "./send";
import { after, type Junction, type Question, Writer } from "./statements";

/** A row the call knows: what it holds, as far as the call knows it. */
export type Row = Input;

/** What the call read without holding is no longer so. */
export class Lost {
  readonly f: unknown;
  constructor(failure: unknown) {
    this.f = failure;
  }
}

interface Meta {
  readonly m: AnyModel;
  readonly q?: Question;
  /** made */
  c?: true;
  /** at */
  a?: number;
  /** partial */
  p?: true;
  /** named */
  readonly n?: string;
  /** gone */
  g?: true;
  /** moved */
  v?: true;
  /** stood */
  s?: Input;
  /** passed */
  x?: true;
  /** wrote */
  w?: Set<string>;
  /** born */
  b?: Input;
  /** inserted count */
  i?: number;
}

/** What a set write says once it is sent. */
export interface Later {
  s?: Sent;
  c?: boolean;
}

class Pending {
  readonly r: Row;
  readonly f: string;
  readonly a: number;
  readonly s?: () => unknown;
  readonly n: boolean;
  readonly #n: string;
  constructor(
    r: Row,
    f: string,
    name: string,
    a: number,
    s?: () => unknown,
    n = false
  ) {
    this.r = r;
    this.f = f;
    this.#n = name;
    this.a = a;
    this.s = s;
    this.n = n;
  }
  toString(): string {
    return this.#n;
  }
}

const UNHEARD = Symbol("unheard");
const PASSED = Symbol("passed");
export const SEVERAL = Symbol("several");

export const text = (value: unknown): string =>
  JSON.stringify(value, (_, each) =>
    typeof each === "bigint" ? `${each}n` : each
  );

const pick = (row: Input, fields: Iterable<string>): Input => {
  const out: Input = {};
  for (const field of fields) out[field] = row[field];
  return out;
};

const endOf = (side: Junction["sourceSide"], row: Row): Input =>
  pick(
    row,
    side.members.map((pair) => pair.referencedField)
  );

const linksReady = ({ edge, of }: NonNullable<Question["member"]>): boolean =>
  edge.kind !== "junction" ||
  edge.sourceSide.members.every(
    (pair) => of[pair.referencedField] !== undefined
  );

const hasWritten = (sent: readonly Sent[]): boolean =>
  sent.some((each) => each.rowCount > 0 || each.rows.length > 0);

const oneStatement = (p: Statement | Promise<Statement>) =>
  after(p, (s) => [s]);

type InsertEntry = {
  readonly k: "i";
  readonly r: Row;
  readonly l?: string;
  readonly d: readonly string[];
};
type UpdateEntry = {
  readonly k: "u";
  readonly r: Row;
  readonly y: Input;
  readonly s: Input;
  readonly h: readonly string[];
  readonly q: Question;
};
type DeleteEntry = {
  readonly k: "d";
  readonly r: Row;
  readonly y: Input;
  readonly q: Question;
};
type AllEntry = {
  readonly k: "a";
  readonly q: Question;
  readonly s?: Input;
  readonly p?: PreparedProjection;
};
type SkippingEntry = {
  readonly k: "s";
  readonly m: AnyModel;
  readonly rs: readonly Input[];
  readonly p?: PreparedProjection;
  readonly ps: boolean;
};
type EitherEntry = {
  readonly k: "e";
  readonly q: Question;
  readonly r: Input;
  readonly s: Input;
  readonly p: PreparedProjection;
  readonly mk?: Sql;
};
type LinkEntry = {
  readonly k: "l";
  readonly e: Junction;
  readonly f: Row;
  readonly t: Row;
  readonly ks: readonly [Input, Input];
  readonly th?: Input;
};
type UnlinkEntry = {
  readonly k: "x";
  readonly e: Junction;
  readonly f: Row;
  readonly t?: Row;
  readonly kp: readonly Row[];
  readonly ks: readonly [Input, Input | undefined, Input[]];
};
type NoneEntry = {
  readonly k: "n";
  readonly q: Question;
  readonly st?: PreparedGuardFailure;
  readonly b?: true;
};
type ReadEntry = {
  readonly k: "r";
  readonly m: AnyModel;
  readonly rs: readonly Row[];
  readonly p?: PreparedProjection;
  readonly qs: () => Query[];
};

type Entry = (
  | InsertEntry
  | UpdateEntry
  | DeleteEntry
  | AllEntry
  | SkippingEntry
  | EitherEntry
  | LinkEntry
  | UnlinkEntry
  | NoneEntry
  | ReadEntry
) & {
  tk?(sent: Sent[], queries?: Query[]): void;
  at?: number;
  rt?: boolean;
};

interface Step {
  w(): Statement[] | Promise<Statement[]>;
  t?(sent: Sent[]): void;
  a?: number;
  r?: boolean;
  wr?: boolean;
  c?: boolean;
}

interface Answer {
  readonly q: Question;
  readonly r: Input[];
}

const holders = (schema: EngineSchema, model: AnyModel) =>
  model["~"].relationNames.flatMap((name) => {
    if ("members" in schema.index.get(model)!.get(name)!.edge) return [];
    const edge = schema.membership(model, name);
    return edge.kind === "reference" && edge.owner === "target" ? [edge] : [];
  });

const dependents = new WeakMap<AnyModel, Set<AnyModel>>();
function dependentsOf(schema: EngineSchema, model: AnyModel): Set<AnyModel> {
  let found = dependents.get(model);
  if (!found) {
    found = new Set();
    dependents.set(model, found);
    for (const edge of holders(schema, model)) {
      found.add(edge.target);
      for (const further of dependentsOf(schema, edge.target))
        found.add(further);
    }
  }
  return found;
}

const NONE: string[] = [];
const STILL: Step = { w: () => [] };
const decidables = new WeakMap<AnyModel, readonly string[]>();
function decidable(schema: EngineSchema, model: AnyModel): readonly string[] {
  let fields = decidables.get(model);
  if (!fields) {
    const scalars = scalarsOf(model);
    fields = [
      ...new Set([
        ...schema.keys(model),
        ...schema
          .storedFields(model)
          .filter(
            (field) =>
              scalars[field]?.["~"].state.autoGenerate?.kind === "increment"
          ),
      ]),
    ];
    decidables.set(model, fields);
  }
  return fields;
}

export class Store {
  readonly op: SqlOperationContext;
  readonly w: Writer;
  readonly wt: WriteWatch | undefined;
  readonly #schema: EngineSchema;
  readonly #transport: Transport;
  #answers: Map<string, Answer> | undefined;
  #concrete: Set<string> | undefined;
  #copies: Map<string, unknown> | undefined;
  #sent = 0;
  #delivered = 0;
  #heard: Map<number, Sent[]> | undefined;
  #asserted: Set<string> | undefined;
  sg = 0;
  sd = false;
  #members!: number[];
  #raw: WeakMap<Input, Input> | undefined;
  #meta: WeakMap<Row, Meta> | undefined;
  #known: Map<string, Row> | undefined;
  #log!: Entry[];
  #missed: Map<string, [Question | undefined, number]> | undefined;
  #outcomes: Map<number, boolean> | undefined;
  #attempting: number | undefined;
  #presumed: Map<string, [Question, Row | undefined, number]> | undefined;
  #used: Map<Answer, number> | undefined;
  #stale!: Map<AnyModel, Set<string> | true>;
  #touched!: Set<AnyModel | string>;
  #again!: boolean;
  #waited: Pending | undefined;
  #made!: number;
  #handed = false;
  #left: Set<string> | undefined;
  #says!: ((failure: unknown) => unknown)[];
  #absences!: [
    AnyModel,
    NonNullable<ReturnType<Writer["selector"]>["uniqueKey"]>,
  ][];

  constructor(operation: SqlOperationContext, transport: Transport) {
    this.op = operation;
    this.#schema = operation.schema;
    this.#transport = transport;
    this.w = new (operation.backend?.writer ?? Writer)(
      operation,
      transport.holds ? (sql, model) => this.#hear({ sql, model }) : undefined
    );
    this.wt = writeSinks.get(operation.attribution)?.attempt();
  }

  #hear = async (statement: Statement): Promise<Input[]> =>
    (await this.#transport.send([statement], false))[0]!.rows;

  #pend(row: Row, field: string, spell?: () => unknown, named = false) {
    return new Pending(
      row,
      field,
      `@${++this.#made}`,
      this.#log.length,
      spell,
      named
    );
  }

  #putKnown(name: string, row: Row) {
    (this.#known ??= new Map()).set(name, row);
  }

  #putMeta(row: Row, meta: Meta) {
    (this.#meta ??= new WeakMap()).set(row, meta);
  }

  #markConcrete(id: string) {
    (this.#concrete ??= new Set()).add(id);
  }

  #fail(stops: PreparedGuardFailure, model: AnyModel) {
    return createFailureError(stops, nameOf(model), this.op.operation);
  }

  #reset() {
    this.#meta =
      this.#known =
      this.#missed =
      this.#presumed =
      this.#used =
      this.#left =
        undefined;
    this.#log = [];
    this.#stale = new Map();
    this.#touched = new Set();
    this.#again = false;
    this.#made = 0;
    this.#members = [];
    this.#says = [];
    this.#absences = [];
  }

  #settle<T>(work: () => () => T): (() => T) | undefined {
    for (;;) {
      this.#reset();
      let answer: (() => T) | undefined;
      let refused: { e: unknown } | undefined;
      try {
        answer = work();
      } catch (e) {
        refused = { e };
      }
      if (this.#again) continue;
      if (this.#missed?.size) return;
      if (refused) throw refused.e;
      return answer!;
    }
  }

  async #learnt<T>(work: () => () => T): Promise<() => T> {
    for (;;) {
      await this.#learn();
      const answer = this.#settle(work);
      if (answer) return answer;
    }
  }

  async run<T>(work: () => () => T): Promise<T> {
    for (let races = 0; ; ) {
      try {
        const answer = this.#settle(work) ?? (await this.#learnt(work));
        const [only] = this.#log;
        if (
          only &&
          this.#log.length === 1 &&
          (only.k === "a" || only.k === "s" || only.k === "e") &&
          only.at === undefined &&
          !(this.#presumed?.size || this.#used?.size || this.#sent)
        ) {
          const whole = this.#whole(only);
          const sent = await this.#transport.send(
            whole instanceof Promise ? await whole : whole,
            true
          );
          this.sd = true;
          this.#sent = 1;
          if (this.#transport.loose && hasWritten(sent)) this.sg++;
          only.tk?.(sent);
          return answer();
        }
        await this.#deliver(this.#steps(this.#log.length), true);
        return answer();
      } catch (error) {
        if (error instanceof Lost) throw error;
        if (!(error instanceof Stopped))
          throw this.#says.reduce((failure, say) => say(failure), error);
        const { stops, believed, model } = error.statement;
        if (!believed || this.#delivered > 0) throw this.#fail(stops!, model);
        if (believed === "presumed")
          for (const id of this.#presumed?.keys() ?? []) this.#markConcrete(id);
        else if (++races > 3)
          throw new NotFoundError(nameOf(model), this.op.operation);
        else this.#answers = undefined;
        this.#asserted = this.#outcomes = undefined;
        this.#sent = 0;
      }
    }
  }

  async pr<T>(work: () => () => T) {
    this.#handed = true;
    const answer = this.#settle(work) ?? (await this.#learnt(work));
    const written: [Statement[], Step][] = [];
    try {
      for (const step of this.#steps(this.#log.length))
        written.push([await step.w(), step]);
    } catch (error) {
      throw error === UNHEARD ? SEVERAL : error;
    }
    return {
      statements: written.flatMap(([s]) => s),
      answer: (sent: readonly Sent[]) => {
        let at = 0;
        for (const [statements, step] of written) {
          step.t?.(sent.slice(at, at + statements.length));
          at += statements.length;
        }
        return answer();
      },
    };
  }

  async #learn(): Promise<void> {
    const missed = [...(this.#missed?.values() ?? [])];
    const afterAt = Math.min(...missed.map(([, a]) => a));
    if (
      this.#handed &&
      missed.some(
        ([q, a]) => a > 0 || !q?.unique || q.must || q.through || q.member
      )
    )
      throw SEVERAL;
    const steps = afterAt > this.#sent ? this.#steps(afterAt) : [];
    const groups = new Map<string, [string, Question][]>();
    const pins = (q: Question) =>
      q.unique && !(q.member || q.limit)
        ? this.w.selector(q).uniqueValues
        : undefined;
    const group = (q: Question) =>
      pins(q) &&
      text([nameOf(q.model), q.through?.name, q.intent, q.writes, q.makes]);
    for (const [id, [q, a]] of this.#missed ?? []) {
      if (a !== afterAt || !q) continue;
      pushTo(groups, group(q) || id, [id, q]);
    }
    for (const [id, [q, row]] of this.#presumed ?? []) {
      const together = row && groups.get(group(q) || "");
      if (together) together.push([id, q]);
    }
    for (const asked of groups.values()) {
      const [[, first]] = asked as [[string, Question]];
      const { model } = first;
      let query: Query;
      let found: [string, Question, Input[]][] | undefined;
      const take = ([sent]: Sent[]) => {
        const rows = this.op.queries.decodeQuery(query, sent!.rows);
        const raw = (this.#raw ??= new WeakMap());
        for (const [at, row] of rows.entries()) raw.set(row, sent!.rows[at]!);
        const before = found;
        found = asked.map(([id, q]) => [
          id,
          q,
          asked.length === 1
            ? rows
            : rows.filter((row) =>
                [...pins(q)!].every(([field, value]) => same(row[field], value))
              ),
        ]);
        const answers = (this.#answers ??= new Map());
        for (const [id, q, r] of found) answers.set(id, { q, r });
        return before;
      };
      const loose =
        this.#transport.holds &&
        first.makes === true &&
        this.w.adapter.capabilities.locksMissingKeys === true;
      steps.push({
        w: () => {
          query = this.w.read(
            asked.map(([, q]) => this.#asked(q)),
            this.#transport.holds && !loose
          );
          return [{ sql: query.sql, model }];
        },
        t: take,
      });
      if (loose)
        steps.push({
          w: () => {
            if (!found) throw UNHEARD;
            const again = found
              .filter(([, , rows]) => rows.length > 0)
              .map(([, q, rows]) => ({
                ...this.#asked(q),
                only: rows.map((row) => this.#schema.identity(model, row)),
                again: true,
              }));
            if (again.length === 0) return [];
            query = this.w.read(again, true);
            return [{ sql: query.sql, model }];
          },
          t: (sent) => {
            if (sent.length === 0) return;
            const before = take(sent)!;
            if (
              found!.some(
                ([, , rows], at) => rows.length < before[at]![2].length
              )
            )
              throw new Lost(this.#absent(first, true));
          },
        });
    }
    await this.#deliver(steps, false);
    this.#delivered = this.#sent;
  }

  #name(model: AnyModel, values: Input): string {
    const keys = this.#schema.keys(model);
    if (keys.length === 0) return `${nameOf(model)}#${++this.#made}`;
    return `${nameOf(model)}:${keys
      .map((field) => {
        const value = values[field];
        return value instanceof Date ? value.toISOString() : String(value);
      })
      .join("|")}`;
  }

  #of({ edge, of }: NonNullable<Question["member"]>): Input {
    return pick(
      of,
      new Set([
        ...(edge.kind === "reference" ? [] : this.#schema.keys(edge.source)),
        ...hopFieldsOf(edge),
      ])
    );
  }

  #about(row: Row) {
    return this.#meta?.get(row) as Meta;
  }

  #absent(question: Question, lost?: boolean) {
    return this.#fail(this.w.abs(question, lost), question.model);
  }

  #asked<Q extends Question>(question: Q): Q {
    const { member } = question;
    return member
      ? {
          ...question,
          member: { ...member, of: this.#said(this.#of(member)) },
        }
      : question;
  }

  #key(row: Row): Input {
    return this.#schema.identity(this.#about(row).m, row);
  }

  #said(values: Input): Input {
    const heard: Input = {};
    for (const field in values) {
      const value = values[field];
      const said = value instanceof Pending ? value.r[value.f] : value;
      if (said instanceof Pending) {
        if (!said.n && (this.#transport.holds || !said.s)) {
          this.#waited = said;
          throw UNHEARD;
        }
        heard[field] = said.s!();
      } else if (said !== undefined) heard[field] = said;
    }
    return heard;
  }

  #holds(
    row: Row,
    question: Question,
    was: boolean | undefined
  ): boolean | undefined {
    const meta = this.#about(row);
    if (meta.g) return false;
    const { member } = question;
    const selector = this.w.selector(question);
    const { facts } = selector;
    const name = this.#name(meta.m, row);
    if (question.except?.some((key) => this.#name(meta.m, key) === name))
      return false;
    const rewritten =
      meta.w !== undefined &&
      [...meta.w].some((field) => facts.fields.has(field));
    let unsure = false;
    for (const [field, value] of facts.equals) {
      if (!hasOwn(row, field) || row[field] instanceof Pending) continue;
      const holds = this.op.queries.tld(meta.m, field, row[field], value);
      if (holds === false) return false;
      unsure ||= holds === undefined;
    }
    if (member?.edge.kind === "reference") {
      const { discriminator, pairs } = member.edge;
      if (discriminator) {
        const holder = discriminator.side === "target" ? row : member.of;
        if (!(discriminator.field in holder)) return undefined;
        if (holder[discriminator.field] !== discriminator.value) return false;
      }
      for (const pair of pairs) {
        if (!(pair.target in row && pair.source in member.of)) return undefined;
        const [holds, held] = [row[pair.target], member.of[pair.source]];
        if (
          holds !== held &&
          (holds instanceof Pending || held instanceof Pending)
        )
          return undefined;
        if (!same(holds, held)) return false;
      }
    } else if (member) {
      const linked = this.#linked(member.edge as Junction, member.of, row);
      if (linked === false) return false;
      if (linked === undefined && !was)
        return was === false && !rewritten ? false : undefined;
    }
    for (const field of facts.equals.keys())
      if (row[field] instanceof Pending) return undefined;
    if (
      facts.exact &&
      !(selector.scoped || unsure) &&
      [...facts.equals.keys()].every((field) => field in row)
    )
      return true;
    if (was && !meta.c && facts.reads.size === 0 && !rewritten) return true;
    return undefined;
  }

  #linked(edge: Junction, from: Row, to: Row): boolean | undefined {
    let linked: boolean | undefined;
    for (const entry of this.#log) {
      if ((entry.k !== "l" && entry.k !== "x") || entry.e.table !== edge.table)
        continue;
      const [a, b] = entry.e.source === edge.source ? [from, to] : [to, from];
      const side = entry.e.uniqueSide;
      if (entry.k === "l") {
        if (entry.f === a && entry.t === b) linked = true;
        else if (side === "source" ? entry.f === a : side && entry.t === b)
          linked = false;
      } else if (
        entry.f === a &&
        (entry.t === b || !(entry.t || entry.kp.includes(b)))
      )
        linked = false;
    }
    return linked;
  }

  #presume(id: string, question: Question): Row[] | undefined {
    const schema = this.#schema;
    const { model } = question;
    const pins = this.w.selector(question).uniqueValues;
    const keys = schema.keys(model);
    if (!(question.must && question.unique && pins) || this.#concrete?.has(id))
      return undefined;
    const named = !keys.every((field) => pins.has(field));
    if (
      named &&
      (question.member ||
        question.through ||
        !this.w.adapter.capabilities.supportsMutationTargetInSubquery)
    )
      return undefined;
    const key = fromEntries(pins);
    const name = named ? `${id}` : this.#name(model, key);
    let row = this.#known?.get(name);
    if (!row) {
      const fields = schema.storedFields(model);
      const held: Row = { ...key };
      const partial: Row = new Proxy(held, {
        get: (target, field) => {
          if (
            typeof field === "string" &&
            fields.includes(field) &&
            !(field in target) &&
            this.#meta?.get(partial)?.p
          ) {
            this.#markConcrete(id);
            this.#again = true;
          }
          return target[field as string];
        },
      });
      row = partial;
      if (named)
        for (const field of keys)
          if (!(field in held))
            held[field] = this.#pend(
              partial,
              field,
              () => this.w.loc(question, field),
              true
            );
      this.#putKnown(name, row);
      this.#putMeta(row, {
        m: model,
        q: question,
        p: true,
        n: named ? id : undefined,
      });
    }
    (this.#presumed ??= new Map()).set(id, [question, row, this.#log.length]);
    return [row];
  }

  #recalled(question: Question): Row[] | boolean {
    const { uniqueValues, facts } = this.w.selector(question);
    const pins =
      uniqueValues ??
      (this.#schema.keys(question.model).every((field) => facts.keys.has(field))
        ? facts.keys
        : undefined);
    if (!(question.unique && pins)) return false;
    for (const row of this.#known?.values() ?? []) {
      if (
        this.#about(row).m !== question.model ||
        ![...pins].every(
          ([field, value]) => field in row && same(row[field], value)
        )
      )
        continue;
      const answers = this.#holds(row, question, undefined);
      if (answers === undefined) return this.#changed(row);
      return answers ? [row] : [];
    }
    return false;
  }

  #changed(row: Row): boolean {
    const meta = this.#about(row);
    return Boolean(meta.c || meta.g || meta.w);
  }

  #spoiled(question: Question): boolean {
    const { model, member } = question;
    if (member && this.#meta?.get(member.of)?.v) return true;
    const stale = this.#stale.get(model);
    if (stale === true) return true;
    const { facts } = this.w.selector(question);
    return (
      (stale !== undefined &&
        (facts.reads.size > 0 ||
          [...stale].some((field) => facts.fields.has(field)) ||
          (member?.edge.kind === "reference" &&
            member.edge.pairs.some((pair) => stale.has(pair.target))))) ||
      [...facts.reads].some(
        (read) => this.#touched.has(read) || this.#stale.has(read as AnyModel)
      )
    );
  }

  #spoil(model: AnyModel, fields?: Iterable<string>): void {
    const stale = this.#stale.get(model);
    if (stale === true) return;
    if (!fields) this.#stale.set(model, true);
    else if (stale) for (const field of fields) stale.add(field);
    else this.#stale.set(model, new Set(fields));
  }

  rd(question: Question, fields: readonly string[]): boolean {
    const { facts } = this.w.selector(question);
    return fields.some((field) => facts.fields.has(field));
  }

  rs(question: Question): Row[] {
    this.wr(question);
    const { member } = question;
    const stood = member && this.#meta?.get(member.of)?.s;
    if (
      stood &&
      member.edge.kind === "reference" &&
      member.edge.owner === "target" &&
      member.edge.reference &&
      member.edge.reference.onUpdate !== "cascade"
    )
      return this.#rows(
        { ...question, member: { ...member, of: stood } },
        false
      );
    return this.#rows(question, this.#spoiled(question));
  }

  #rows(question: Question, late: boolean): Row[] {
    const { model, member } = question;
    if (this.#left?.size && question.unique) {
      const pins = this.w.selector(question).uniqueValues;
      const name =
        pins &&
        this.#schema.keys(model).every((field) => pins.has(field)) &&
        this.#name(model, fromEntries(pins));
      const there = name ? this.#known?.get(name) : undefined;
      if (
        name &&
        this.#left.has(name) &&
        !(there && this.#name(model, there) === name)
      )
        return [];
    }
    const fresh = member && this.#meta?.get(member.of)?.c;
    if (member?.edge.kind === "reference" && !fresh)
      for (const pair of member.edge.pairs)
        if (member.of[pair.source] === undefined) return [];
    if (member && !linksReady(member)) return [];
    const afterAt = late ? this.#log.length : 0;
    const id = text([
      nameOf(model),
      question.where,
      question.unique,
      member && [
        member.edge.name,
        this.#name(member.edge.source, member.of),
        member.edge.kind === "reference" && [
          ...member.edge.pairs.map((pair) => String(member.of[pair.source])),
          member.edge.discriminator?.side === "source" &&
            member.of[member.edge.discriminator.field],
        ],
      ],
      question.intent,
      question.writes,
      question.through?.name,
      question.limit,
      question.except?.map((key) => this.#name(model, key)),
      afterAt,
      question.joined && 1,
    ]);
    const use = (ans: Answer) =>
      (this.#used ??= new Map()).set(ans, this.#log.length);
    const answer =
      fresh && !late ? { q: question, r: [] } : this.#answers?.get(id);
    if (!answer) {
      const recalled = !late && this.#recalled(question);
      if (recalled === true) return this.#rows(question, true);
      const read = isArr(recalled)
        ? recalled.filter((row) => !this.#changed(row))
        : [];
      if (read.length > 0) use({ q: question, r: read });
      const known = recalled || (!late && this.#presume(id, question));
      if (known) return known;
      (this.#missed ??= new Map()).set(id, [
        member
          ? { ...question, member: { ...member, of: this.#of(member) } }
          : question,
        afterAt,
      ]);
      return [];
    }
    if (!(fresh || this.#used?.has(answer))) use(answer);
    const raw = (this.#raw ??= new WeakMap());
    const read = new Set(
      answer.r.map((values) => {
        const key = this.#name(model, values);
        let row = this.#known?.get(key);
        if (!row) {
          row = { ...values };
          this.#putKnown(key, row);
          this.#putMeta(row, { m: model, q: question });
        }
        const meta = this.#about(row);
        raw.set(row, raw.get(values)!);
        if (meta.p) {
          Object.assign(row, { ...values, ...row });
          meta.p = undefined;
        }
        if (late) Object.assign(row, values);
        return row;
      })
    );
    const rows = [...read];
    if (late) return rows;
    for (const row of this.#known?.values() ?? []) {
      if (this.#about(row).m !== model) continue;
      const linked =
        member?.edge.kind === "junction" &&
        this.#linked(member.edge, member.of, row) !== undefined;
      if (!(this.#changed(row) || linked)) continue;
      const answers = this.#holds(row, question, read.has(row));
      if (answers === undefined) return this.#rows(question, true);
      if (answers && !read.has(row)) rows.push(row);
      if (!answers && read.has(row)) rows.splice(rows.indexOf(row), 1);
    }
    return rows;
  }

  kp(model: AnyModel): boolean {
    return this.w.mks(model) !== undefined;
  }

  o(question: Question): Row {
    const missed = this.#missed?.size ?? 0;
    const [row] = this.rs({ ...question, must: true });
    if (!row && (this.#missed?.size ?? 0) > missed) {
      const unknown: Row = {};
      this.#putMeta(unknown, { m: question.model, q: question });
      return unknown;
    }
    if (!row) throw this.#absent(question);
    return row;
  }

  vl(
    model: AnyModel,
    kind: "create" | "update",
    admitted: Input,
    raw: Input = {}
  ): Input {
    return this.w.values(model, kind, admitted, raw);
  }

  #note(entry: Entry): void {
    entry.at = this.#attempting;
    if (entry.k === "i" || entry.k === "u" || entry.k === "d")
      this.#touched.add(this.#about(entry.r).m);
    else if (entry.k === "s") this.#touched.add(entry.m);
    else if (entry.k === "l" || entry.k === "x")
      this.#touched.add(entry.e.table);
    const place = this.#log.push(entry) - 1;
    const heard = this.#heard?.get(place);
    if (heard) entry.tk?.(heard);
  }

  ins(
    model: AnyModel,
    admitted: Input,
    raw?: Input,
    relation?: string,
    takes?: Input
  ): Row {
    const row: Row = this.w.values(model, "create", admitted, raw, takes);
    if (takes) Object.assign(row, takes);
    let computed: Input | undefined;
    for (const field in row)
      if (row[field] instanceof InsertValue)
        (computed ??= {})[field] = row[field];
    let decided = NONE;
    for (const field of decidable(this.#schema, model))
      if (row[field] === undefined)
        (decided === NONE ? (decided = []) : decided).push(field);
    if (computed)
      for (const field in computed)
        (decided === NONE ? (decided = []) : decided).push(field);
    for (const field of decided) row[field] = this.#pend(row, field);
    const name = this.#name(model, row);
    if (!this.#known?.has(name)) this.#putKnown(name, row);
    const meta: Meta = { m: model, c: true, a: this.#log.length, b: computed };
    this.#putMeta(row, meta);
    this.#note({
      k: "i",
      r: row,
      l: relation,
      d: decided,
      tk: ([sent]) => {
        meta.i = sent!.rowCount;
        const [rawRow] = sent!.rows;
        const [said] =
          rawRow && decided.every((field) => field in rawRow)
            ? this.w.tld(model, decided, sent!.rows)
            : [];
        for (const field of decided)
          if (row[field] instanceof Pending && (said || sent!.insertId))
            row[field] = said?.[field] ?? sent!.insertId;
      },
    });
    if (relation !== undefined) this.#seen(row, "create");
    return row;
  }

  #seen(row: Row, kind: WriteKind): void {
    const { m } = this.#about(row);
    const name = nameOf(m);
    const { wt } = this;
    if (!wt?.wants(name, kind)) return;
    const q = this.op.queries;
    const projection = q.prepareProjection(m, {});
    this.r(row, projection, (rows) =>
      wt.shows(name, kind, q.decodeProjection(projection.shape, rows))
    );
  }

  #writing(row: Row, write: Partial<Question>): Question {
    const { m, q } = this.#about(row);
    return {
      model: m,
      where: q?.where,
      member: q?.member,
      through: q?.through,
      verb: q?.verb,
      ...write,
    };
  }

  #cascades(model: AnyModel): void {
    for (const other of dependentsOf(this.#schema, model)) this.#spoil(other);
  }

  #follow(row: Row, before: Row): void {
    const schema = this.#schema;
    const { m } = this.#about(row);
    for (const edge of holders(schema, m)) {
      if (
        edge.reference?.onUpdate !== "cascade" ||
        edge.pairs.every(
          (pair) =>
            !hasOwn(row, pair.source) ||
            before[pair.source] === row[pair.source]
        )
      )
        continue;
      for (const child of [...(this.#known?.values() ?? [])]) {
        const meta = this.#about(child);
        if (
          meta.m !== edge.target ||
          !edge.pairs.every(
            (pair) =>
              hasOwn(child, pair.target) &&
              same(child[pair.target], before[pair.source])
          )
        )
          continue;
        const was = { ...child };
        for (const pair of edge.pairs) {
          child[pair.target] = row[pair.source];
          (meta.w ??= new Set()).add(pair.target);
        }
        if (schema.keys(meta.m).some((key) => was[key] !== child[key])) {
          this.#putKnown(this.#name(meta.m, child), child);
          meta.v = true;
        }
        this.#follow(child, was);
      }
    }
  }

  u(
    row: Row,
    set: Input,
    writes?: readonly string[],
    joined?: Membership,
    removes = false,
    of?: Row
  ): void {
    const setKeys = objKeys(set);
    if (setKeys.length === 0) return;
    const meta = this.#about(row);
    const model = meta.m;
    const key = this.#key(row);
    const keys = this.#schema.keys(model);
    if (
      meta.n !== undefined &&
      setKeys.some(
        (field) =>
          keys.includes(field) ||
          this.w.selector(meta.q!).uniqueValues?.has(field)
      )
    ) {
      this.#markConcrete(meta.n);
      this.#again = true;
    }
    const hears: string[] = [];
    const before = { ...row };
    let computed = false;
    const q = this.op.queries;
    for (const field of setKeys) {
      const value = set[field];
      const update =
        value instanceof Pending
          ? { kind: "value" as const, value }
          : readUpdate(value);
      (meta.w ??= new Set()).add(field);
      const made = meta.a ?? Number.POSITIVE_INFINITY;
      const later =
        (update.kind === "value" &&
          update.value instanceof Pending &&
          update.value.a > made) ||
        (of !== undefined && (this.#meta?.get(of)?.a ?? -1) > made);
      if (update.kind !== "value" || later) {
        const stood = row[field];
        if (
          meta.c &&
          !(
            (meta.b && field in meta.b) ||
            (stood instanceof Pending && stood.r === row)
          )
        )
          (meta.b ??= {})[field] = stood;
        computed = true;
      }
      if (update.kind === "value") row[field] = update.value;
      else {
        const stood = row[field];
        row[field] = this.#pend(
          row,
          field,
          stood === undefined || stood instanceof Pending
            ? undefined
            : () =>
                q.updateValue(
                  model,
                  field,
                  value,
                  q.fieldValue(model, field, stood)
                )
        );
        if (keys.includes(field)) hears.push(field);
      }
    }
    let keyMoved = false;
    let keyChanged = false;
    for (const field of keys)
      if (field in set) {
        keyMoved = true;
        if (row[field] instanceof Pending || !same(row[field], before[field]))
          keyChanged = true;
      }
    if (keyChanged) meta.s ??= before;
    if (keyMoved) {
      (this.#left ??= new Set()).add(this.#name(model, before));
      this.#putKnown(this.#name(model, row), row);
      meta.v = true;
      this.#cascades(model);
    }
    this.#follow(row, before);
    if (meta.c && !computed) return;
    this.#note({
      k: "u",
      r: row,
      y: key,
      s: set,
      h: hears,
      q: this.#writing(
        row,
        joined
          ? { intent: "join", through: joined }
          : removes
            ? { intent: "delete" }
            : { intent: "update", writes }
      ),
      tk: ([sent]) => {
        if (hears.length === 0) return;
        const [said] = this.w.keys(model, sent!.rows);
        if (!said) throw this.#absent(meta.q ?? { model });
        for (const field of hears) row[field] = said[field];
      },
    });
    if (meta.q?.verb) this.#seen(row, "update");
  }

  #markDeleted(row: Row, marks: Input): void {
    this.u(row, marks, undefined, undefined, true);
    this.#about(row).g = true;
  }

  d(row: Row): void {
    const meta = this.#about(row);
    const { m: model, q: question } = meta;
    const marks = this.w.mks(model);
    if (question?.verb && !marks) this.#seen(row, "delete");
    if (marks) {
      const stops = this.w.restr(model);
      const through = question?.member;
      if (stops)
        this.n(
          {
            model,
            where: this.#key(row),
            unique: true,
            intent: "delete",
            referenced: this.w.refd(through, through && this.#key(through.of)),
          },
          stops
        );
      this.#markDeleted(row, marks);
      return;
    }
    meta.g = true;
    const made = this.#log.findIndex(
      (entry) => entry.k === "i" && entry.r === row
    );
    if (made >= this.#sent) {
      this.#log.splice(made, 1);
      return;
    }
    this.#note({
      k: "d",
      r: row,
      y: this.#key(row),
      q: this.#writing(row, { intent: "delete" }),
    });
    this.#cascades(model);
  }

  a(question: Question, set?: Input, projection?: PreparedProjection): Later {
    const { model, member } = question;
    if (member) linksReady(member);
    const q = this.op.queries;
    const name = nameOf(model);
    const kind = set ? "update" : "delete";
    const watched =
      question.verb && this.wt?.wants(name, kind)
        ? q.prepareProjection(model, {})
        : undefined;
    const returns = projection ?? watched;
    const marks = set ? undefined : this.w.mks(model);
    const stops = marks && this.w.restr(model);
    const later: Later = {};
    const referenced =
      stops && this.w.refd(member, member && this.#key(member.of));
    const held =
      stops && !(this.#handed || member || question.limit !== undefined);
    const noStmt = (k: "update" | "delete", s?: Input) =>
      Boolean(returns && !this.op.answersInStatement(model, returns, k, s));
    if (
      marks ? watched || (stops && !(this.#handed || held)) : noStmt(kind, set)
    ) {
      const joined =
        set &&
        Object.values(set).find(
          (value): value is JoinedValue => value instanceof JoinedValue
        );
      const rows = this.rs(joined ? { ...question, joined } : question);
      const take = (read: Input[]) => {
        later.s = { rows: read, rowCount: read.length };
      };
      const answer = () =>
        projection
          ? this.sr(model, rows, projection, "updateMany", take)
          : take(rows);
      if (!(set || marks)) answer();
      if (stops && rows.length > 0)
        this.n(
          {
            model,
            only: rows.map((row) => this.#key(row)),
            intent: "delete",
            referenced,
          },
          stops
        );
      for (const row of rows)
        if (marks) this.#markDeleted(row, marks);
        else if (set)
          this.u(
            row,
            set,
            question.writes,
            undefined,
            question.intent === "delete"
          );
        else this.d(row);
      if (set || marks) answer();
      return later;
    }
    if (marks) {
      if (
        held &&
        this.#transport.holds &&
        this.w.adapter.capabilities.supportsRowLocks &&
        !noStmt("update", marks)
      )
        this.#note({
          k: "r",
          m: model,
          rs: [],
          qs: () => [
            this.op.scope!.rows.tombstones!.lock(
              q,
              this.w.selector({ ...question, intent: "delete" })
            ),
          ],
        });
      if (stops)
        this.n(
          { ...question, must: undefined, intent: "delete", referenced },
          stops
        );
      return this.a(question, marks, projection);
    }
    this.wr(question);
    if (question.must && this.#handed)
      (this.#presumed ??= new Map()).set(`a:${this.#log.length}`, [
        question,
        undefined,
        this.#log.length,
      ]);
    this.#note({
      k: "a",
      q: question,
      s: set,
      p: returns,
      tk: ([sent]) => {
        later.s = sent;
        if (watched)
          this.wt!.shows(
            name,
            kind,
            q.decodeProjection(watched.shape, sent!.rows)
          );
      },
    });
    this.#spoil(model, set && objKeys(set));
    if (!set) this.#cascades(model);
    return later;
  }

  e(
    question: Question,
    admitted: Input,
    raw: Input,
    set: Input,
    projection: PreparedProjection
  ): Later | undefined {
    const { model } = question;
    const q = this.op.queries;
    const { capabilities } = this.w.adapter;
    const selector = this.w.selector(question);
    const pins = selector.uniqueValues;
    const row = this.vl(model, "create", admitted, raw);
    const fields = objKeys(set);
    if (
      !(
        capabilities.supportsTargetedUpsert &&
        capabilities.supportsReturning &&
        selector.uniqueKey &&
        pins
      ) ||
      selector.scoped ||
      q.domain?.judge?.produced(model) ||
      fields.length === 0 ||
      this.#schema.keys(model).some((key) => key in set) ||
      !selector.uniqueKey.fields.every(
        (field) =>
          (row[field] === null || typeof row[field] !== "object") &&
          Object.is(row[field], pins.get(field))
      ) ||
      !fields.every((field) => q.namesUpdate(model, field, set[field])) ||
      !this.op.answersInStatement(model, projection, "update", set)
    )
      return undefined;
    const later: Later = {};
    const name = nameOf(model);
    const asked =
      this.wt?.wants(name, "create") || this.wt?.wants(name, "update");
    const marker =
      asked && returningSafeProjection(projection)
        ? this.w.adapter.mutations.upserted
        : undefined;
    let created: boolean | undefined;
    if (asked && !marker)
      this.#note({
        k: "r",
        m: model,
        rs: [],
        qs: () => [this.w.read([question], false)],
        tk: ([sent]) => {
          created = sent!.rows.length === 0;
        },
      });
    this.#note({
      k: "e",
      q: question,
      r: row,
      s: set,
      p: projection,
      mk: marker,
      tk: ([sent]) => {
        later.s = sent;
        for (const said of marker ? sent!.rows : []) {
          created = said.__viborm_inserted === true;
          said.__viborm_inserted = undefined;
        }
        later.c = created;
      },
    });
    this.#spoil(model);
    return later;
  }

  l(edge: Junction, from: Row, to: Row, through?: Input): void {
    const source = endOf(edge.sourceSide, from);
    const target = endOf(edge.targetSide, to);
    for (const pair of edge.sourceSide.members) {
      const other = edge.targetSide.members.find(
        (each) => each.junctionField === pair.junctionField
      );
      if (!other) continue;
      const a = source[pair.referencedField];
      const b = target[other.referencedField];
      if (
        a !== undefined &&
        b !== undefined &&
        !(a instanceof Pending || b instanceof Pending) &&
        !same(a, b)
      )
        throw new NestedWriteError(
          `Cannot link '${edge.name}': rows disagree on '${pair.junctionField}'.`,
          edge.name,
          { meta: { field: pair.junctionField, relation: edge.name } }
        );
    }
    this.#note({
      k: "l",
      e: edge,
      f: from,
      t: to,
      ks: [source, target],
      th: through,
    });
  }

  ul(edge: Junction, from: Row, to?: Row, kept: readonly Row[] = []): void {
    this.#note({
      k: "x",
      e: edge,
      f: from,
      t: to,
      kp: kept,
      ks: [
        endOf(edge.sourceSide, from),
        to && endOf(edge.targetSide, to),
        kept.map((row) => endOf(edge.targetSide, row)),
      ],
    });
  }

  wr(question: Question): void {
    if (question.strict && this.w.jdg(question))
      this.#note({ k: "n", q: question });
  }

  n(question: Question, stops: PreparedGuardFailure): void {
    if (question.member) linksReady(question.member);
    this.#note({ k: "n", q: question, st: stops });
  }

  ab(question: Question): void {
    if (!this.#transport.holds) this.#note({ k: "n", q: question, b: true });
  }

  r(
    row: Row,
    projection: PreparedProjection,
    take: (rows: Input[]) => void
  ): void {
    const { m } = this.#about(row);
    const said = this.#told([row], projection);
    if (said) {
      take(said);
      return;
    }
    this.#note({
      k: "r",
      m,
      rs: [row],
      p: projection,
      qs: () => [this.w.one(m, this.#said(this.#key(row)), projection)],
      tk: ([sent]) => take(sent!.rows),
    });
  }

  #told(rows: readonly Row[], projection: PreparedProjection) {
    const said = rows.map((row) => this.#raw?.get(row));
    return said.every(Boolean) &&
      this.#log.every((entry) => entry.k === "r" || entry.k === "n") &&
      projection.fields.every((field) => field.kind === "scalar")
      ? (said as Input[])
      : undefined;
  }

  sr(
    model: AnyModel,
    rows: readonly Row[],
    projection: PreparedProjection,
    kind: "createMany" | "updateMany",
    take: (rows: Input[]) => void
  ): void {
    const there = rows.filter((row) => !this.#about(row).x);
    const said = this.#told(there, projection);
    if (said) {
      take(said);
      return;
    }
    this.#note({
      k: "r",
      m: model,
      rs: there,
      p: projection,
      qs: () =>
        this.op.seriesQueries(
          projection,
          there.map((row) => this.#said(this.#key(row))),
          kind
        ),
      tk: (sent, queries) => {
        for (const [at, query] of (queries ?? []).entries()) {
          const expected = query.expectedRows;
          if (!expected || sent[at]!.rows.length >= expected.count) continue;
          for (const [question, row] of this.#presumed?.values() ?? [])
            if (row && there.includes(row))
              throw new Stopped({
                sql: query.sql,
                model,
                stops: this.w.abs(question),
                believed: "presumed",
              });
          throw expected.missing;
        }
        take(sent.flatMap((each) => each.rows));
      },
    });
  }

  sy(say: (failure: unknown) => unknown): void {
    this.#says.push(say);
  }

  cr(question: Question): void {
    const key = this.w.selector(question).uniqueKey;
    if (key) this.#absences.push([question.model, key]);
  }

  rc(failure: unknown): boolean {
    return (
      failure instanceof UniqueConstraintError &&
      this.#absences.some(([model, key]) =>
        this.w.refusedFor(model, key, failure)
      )
    );
  }

  mb(): void {
    this.#members.push(this.#log.length);
  }

  mbs(series = false): number {
    if (series && this.#members.length === 0) return 0;
    return [...this.#members.slice(1), this.#log.length].filter(
      (end) => end <= this.#sent
    ).length;
  }

  ats(rows: string): void {
    if (this.#handed) throw SEVERAL;
    if (!this.#transport.attempt)
      throw new UnsupportedOperationError(
        `skipDuplicates on ${rows} requires a savepoint on '${this.op.driver.driverName}'.`,
        { meta: { operation: this.op.operation } }
      );
  }

  at(work: () => Row, rows: string): boolean {
    this.ats(rows);
    const from = this.#log.length;
    this.#attempting = from;
    let made: Row;
    try {
      made = work();
    } finally {
      this.#attempting = undefined;
    }
    const part = this.#log.slice(from);
    const root = part.find((entry) => entry.k === "i" && entry.r === made);
    if (root) root.rt = true;
    const written = this.#outcomes?.get(from);
    if (written === undefined) {
      (this.#missed ??= new Map()).set(`at:${from}`, [
        undefined,
        this.#log.length,
      ]);
      return true;
    }
    if (!written)
      for (const entry of part) {
        if (entry.k !== "i") continue;
        const meta = this.#about(entry.r);
        meta.g = true;
        meta.x = true;
        const name = this.#name(meta.m, entry.r);
        if (this.#known?.get(name) === entry.r) this.#known?.delete(name);
      }
    return written;
  }

  wn(rows: readonly Row[]): number {
    let count = 0;
    for (const row of rows) count += this.#meta?.get(row)?.i ?? 0;
    return count;
  }

  get hd(): boolean {
    return this.#handed;
  }

  sk(
    model: AnyModel,
    rows: readonly (readonly [Input, Input, Input?])[],
    projection?: PreparedProjection,
    passes = true
  ): Later | undefined {
    if (
      (passes && this.w.adapter.mutations.skipDuplicatesStrategy !== "sql") ||
      (projection && !this.op.answersInStatement(model, projection, "insert"))
    )
      return undefined;
    const later: Later = {};
    this.#note({
      k: "s",
      m: model,
      rs: rows.map(([admitted, raw, takes]) =>
        Object.assign(
          this.w.values(model, "create", admitted, raw, takes),
          takes
        )
      ),
      p: projection,
      ps: passes,
      tk: (sent) => {
        const said = sent.flatMap((each) => each.rows);
        later.s = {
          rows: said,
          rowCount: projection
            ? said.length
            : sent.reduce((count, each) => count + each.rowCount, 0),
        };
      },
    });
    this.#spoil(model);
    return later;
  }

  cp<T>(name: string, make: () => T): T {
    const copies = (this.#copies ??= new Map());
    if (!copies.has(name)) copies.set(name, make());
    return copies.get(name) as T;
  }

  #steps(to: number): Step[] {
    const { w, op } = this;
    const schema = this.#schema;
    const { holds } = this.#transport;
    const sentFrom = this.#sent;
    const said = (values: Input) => this.#said(values);
    const about = (row: Row) => this.#about(row);
    const steps: Step[] = [];
    let current: Entry | undefined;
    const push = (step: Step) => {
      if (current) {
        step.a = current.at;
        step.r = current.rt;
        step.wr = current.k !== "r";
      }
      steps.push(step);
    };
    const log = this.#log;
    const last = to === log.length;
    let scratch: [string, AnyModel] | undefined;
    const span = log.slice(sentFrom, to);
    const needed = new Map<Row, number>();
    const needs = (values: readonly (Input | undefined)[], ownRow?: Row) => {
      const rows = new Set<Row>();
      for (const each of values)
        if (each)
          for (const field in each) {
            const value = each[field];
            if (value instanceof Pending && value.r !== ownRow)
              rows.add(value.r);
          }
      for (const row of rows) needed.set(row, (needed.get(row) ?? 0) + 1);
    };
    const wanted = (row: Row) =>
      (needed.get(row) ?? 0) >
      +Object.values(this.#key(row)).some((value) => value instanceof Pending);
    let writes = 0;
    for (let at = sentFrom; at < log.length; at++) {
      const e = log[at]!;
      const { k } = e;
      if (at < to && k !== "n" && k !== "r") writes++;
      if (k === "i") needs([e.r], e.r);
      else if (k === "u") needs([e.y, e.s]);
      else if (k === "d") needs([e.y]);
      else if (k === "l" || k === "x") needs(e.ks.flat());
      else if (k === "r") needs(e.rs.map((row) => this.#key(row)));
    }
    if (
      sentFrom === 0 &&
      last &&
      needed.size === 0 &&
      (this.#presumed?.size ?? 0) === 0 &&
      (this.#used?.size ?? 0) === 0
    ) {
      const cteStep = this.#cteInsertStep(to);
      if (cteStep !== undefined) {
        this.#sent = to;
        return [cteStep];
      }
    }
    const passed = (row: Row | undefined) =>
      sentFrom > 0 && row && this.#changed(row);
    const confirms = new Map<Entry, Question>();
    const asked = new Map<string, [Question, (Input | Input[])?][]>();
    const ask = (
      q: Question,
      ownId: string,
      believed: "presumed" | "read",
      key?: Input | Input[],
      place?: number,
      held = holds || q.intent === "join"
    ) => {
      const group = text([
        believed,
        nameOf(q.model),
        q.member ? ownId : q.through?.name,
        q.verb,
        q.intent,
        q.writes,
        place,
        held,
      ]);
      let together = asked.get(group);
      if (!together) {
        together = [];
        asked.set(group, together);
        push({
          w: () => [
            w.asks(
              together!.map(([each, k]) => [this.#asked(each), k]),
              believed,
              holds,
              held
            ),
          ],
        });
      }
      together.push([q, key]);
    };
    const firsts = new Map<Row, Entry>();
    for (const e of log) if ("r" in e && !firsts.has(e.r)) firsts.set(e.r, e);
    const later: [number, () => void][] = [];
    const made = (q: Question, at: number) => {
      const m = q.member;
      return (
        m !== undefined &&
        log
          .slice(sentFrom, at)
          .some((e) =>
            "r" in e
              ? e.r === m.of
              : e.k === "l" &&
                m.edge.kind === "junction" &&
                e.e.table === m.edge.table
          )
      );
    };
    const taken = [...(this.#presumed ?? [])].filter(
      ([id, [, row, at]]) =>
        !(at > to || (holds ? this.#asserted?.has(id) : passed(row)))
    );
    const mayConfirm = holds || !(this.#handed || writes > 1);
    const says = taken.map(([, [, row]]) => {
      if (!mayConfirm) return undefined;
      const first = span.find(
        (e) =>
          ((e.k === "u" || e.k === "d") && e.r === row) ||
          (e.k === "x" && e.t === row)
      );
      return first &&
        first.k !== "x" &&
        w.cnts(first.k === "u" ? "update" : "delete")
        ? first
        : undefined;
    });
    for (
      let place = says.length, wasAsked = false, held = false;
      place-- > 0;
    ) {
      if (wasAsked && (held || says[place] !== log[sentFrom]))
        says[place] = undefined;
      const { through } = taken[place]![1][0];
      wasAsked ||= !says[place];
      held ||=
        !says[place] &&
        through?.kind === "reference" &&
        through.owner === "source";
    }
    let behind = 0;
    for (const [place, [id, [q, , at]]] of taken.entries()) {
      (this.#asserted ??= new Set()).add(id);
      const first = says[place];
      if (first) {
        confirms.set(first, q);
        behind = sentFrom + 1;
        continue;
      }
      const from = Math.max(made(q, at) ? at : 0, behind);
      if (from > 0)
        later.push([from, () => ask(q, id, "presumed", undefined, from)]);
      else ask(q, id, "presumed");
    }
    const under = (
      e: UpdateEntry | DeleteEntry,
      run: readonly (UpdateEntry | DeleteEntry)[] = [e]
    ) => ({
      ...this.#asked({ ...e.q, member: confirms.get(e)?.member }),
      through: e.q.member?.edge ?? e.q.through,
      again:
        !holds &&
        run.every(
          (each) =>
            each.q.where === e.q.where &&
            firsts.get(each.r) === each &&
            !this.#meta?.get(each.r)?.c
        ),
    });
    const consumed = (q: Question, rows: number, sent: Sent | undefined) => {
      if (q.again && sent && w.cnt(sent) < rows)
        throw new TransactionError(
          `${q.verb ?? op.operation} row count changed.`,
          {
            meta: { model: op.modelName, operation: op.operation },
          }
        );
    };
    const unkeyed = (e: Entry) =>
      "r" in e && this.#meta?.get(e.r)?.n !== undefined;
    const keyed = (run: readonly (UpdateEntry | DeleteEntry)[]) =>
      unkeyed(run[0]!) ? undefined : run.map((next) => said(next.y));
    const own = new Map<Entry, [ReadEntry, number]>();
    const told = new Set<Entry>();
    const spare = new Map<Entry, ReadEntry>();
    const spared = new Map<Entry, Sent>();
    const sizes = new Map<Entry, number>();
    const mates = (e: Entry, next: Entry) => {
      const a = confirms.get(e);
      const b = confirms.get(next);
      return (
        Boolean(a) === Boolean(b) &&
        a?.member?.of === b?.member?.of &&
        a?.member?.edge === b?.member?.edge &&
        !(own.has(next) || spare.has(next) || spare.has(e)) &&
        !(unkeyed(e) || unkeyed(next))
      );
    };
    const confirmed = (e: Entry, sent: Sent) => {
      const q = confirms.get(e);
      if (q && w.cnt(sent) < (sizes.get(e) ?? 1)) throw this.#absent(q);
    };
    for (let place = sentFrom; place < to; place++) {
      const read = log[place]!;
      if (!(read.k === "r" && read.p && read.rs.length === 1)) continue;
      const [row] = read.rs;
      const model = read.m;
      let changed = false;
      for (let at = place - 1; at >= sentFrom; at--) {
        const e = log[at]!;
        if ((e.k === "i" || e.k === "u") && e.r === row) {
          if (
            !(own.has(e) || spare.has(e)) &&
            (at === place - 1 || returningSafeProjection(read.p)) &&
            (e.k === "i" || e.h.length === 0) &&
            op.answersInStatement(
              model,
              read.p,
              e.k === "i" ? "insert" : "update",
              e.k === "u" ? e.s : undefined
            )
          ) {
            if (changed) {
              if (e.k === "u") spare.set(e, read);
            } else {
              own.set(e, [read, place]);
              told.add(read);
            }
          }
          break;
        }
        const touched =
          e.k === "a" || e.k === "e"
            ? e.q.model
            : e.k === "d" || e.k === "u"
              ? about(e.r).m
              : undefined;
        if (
          touched === model ||
          (touched && dependentsOf(schema, touched).has(model))
        )
          changed = true;
      }
    }
    const answered = (
      at: number,
      rows: readonly Row[],
      effect: "insert" | "delete"
    ) => {
      const next = log[at];
      return at < to &&
        next?.k === "r" &&
        next.p &&
        next.rs.length === rows.length &&
        next.rs.every((row, place) => row === rows[place]) &&
        op.answersInStatement(next.m, next.p, effect)
        ? next
        : undefined;
    };
    for (const [answer, at] of this.#used ?? []) {
      if (holds) continue;
      const { model, where } = answer.q;
      const rowOf = (values: Input) =>
        this.#known?.get(this.#name(model, values));
      const keys = (at > to ? [] : answer.r)
        .filter((values) => !passed(rowOf(values)))
        .map((values) =>
          pick(
            values,
            new Set([
              ...schema.keys(model),
              ...getModelKeyCatalog(model)
                .referenceableKeys.flat()
                .filter((field) => (values[field] ?? null) !== null),
            ])
          )
        );
      if (keys.length === 0) continue;
      const key = keys.length === 1 ? keys[0] : keys;
      const held = !(
        writes === answer.r.length &&
        answer.r.every((values) => {
          const first = firsts.get(rowOf(values) as Row);
          return (first?.k === "u" || first?.k === "d") && span.includes(first);
        })
      );
      if (made(answer.q, at))
        later.push([
          at,
          () => ask(answer.q, text(where), "read", key, at, held),
        ]);
      else ask(answer.q, text(where), "read", key, undefined, held);
    }
    const settled = (row: Row): Input => {
      const computes = about(row).b;
      const values: Input = {};
      for (const field in row) {
        const value = computes?.[field] ?? row[field];
        if (
          value !== undefined &&
          !(value instanceof Pending && value.r === row)
        )
          values[field] = value;
      }
      return values;
    };
    later.sort(([a], [b]) => a - b);
    for (let at = sentFrom; at < to; at++) {
      const entry = log[at]!;
      const place = at;
      while (later.length > 0 && later[0]![0] <= at) later.shift()![1]();
      current = entry;
      const beside = <T extends Entry>(
        sameEntry: (next: T) => boolean
      ): T[] => {
        const run = [entry as T];
        while (
          at + 1 < to &&
          log[at + 1]!.at === entry.at &&
          !(later.length > 0 && later[0]![0] <= at + 1) &&
          sameEntry(log[at + 1] as T)
        )
          run.push(log[++at] as T);
        return run;
      };
      const hearAt = (from: number, sent: Sent[]) => {
        (this.#heard ??= new Map()).set(from, sent);
        confirmed(entry, sent[0]!);
      };
      const take = (sent: Sent[], queries?: Query[]) => {
        hearAt(place, sent);
        entry.tk?.(sent, queries);
      };
      const tells =
        (read: Entry | undefined, from: number) => (sent: Sent[]) => {
          hearAt(from, sent);
          read?.tk?.(sent);
        };
      if (entry.k === "i") {
        const model = about(entry.r).m;
        const decided = entry.d;
        const columns = objKeys(settled(entry.r));
        const fits = (rows: Row[], next: Entry | undefined) =>
          next?.k === "i" &&
          about(next.r).m === model &&
          next.l === entry.l &&
          w.bsd(model, columns, rows.length, settled(next.r));
        let rows = [entry.r];
        const mine = own.get(entry);
        let end = at + 1;
        while (!mine && end < to && fits(rows, log[end]))
          rows.push((log[end++] as InsertEntry).r);
        let read = mine?.[0] ?? answered(end, rows, "insert");
        const both = Boolean(mine) && wanted(entry.r);
        if (mine && both && !(holds && returningSafeProjection(mine[0].p!))) {
          told.delete(mine[0]);
          read = undefined;
        } else if (mine) rows = [entry.r];
        else if (read && !rows.some(wanted)) at = end;
        else {
          read = undefined;
          rows = [entry.r];
          beside<InsertEntry>((next) => {
            const joins =
              fits(rows, next) &&
              !(needed.has(entry.r) || needed.has(next.r) || own.has(next));
            if (joins) rows.push(next.r);
            return joins;
          });
        }
        const hears = (both || !read) && needed.has(entry.r);
        if (hears && decided.length > 1 && !w.sy)
          throw new Error("Generated values need RETURNING or one increment.");
        if (hears && last && !holds) scratch ??= [crypto.randomUUID(), model];
        push({
          w: async () => {
            const insert = (returns?: PreparedProjection) =>
              w.insert(
                model,
                rows.map((row) => said(settled(row))),
                entry.l,
                returns,
                read && hears ? decided : undefined,
                entry.rt && w.passes
              );
            const kept =
              scratch &&
              hears &&
              !read &&
              w.kpt(scratch[0], `${place}`, decided, await insert());
            if (!kept)
              return [
                await insert(
                  read?.p ?? (hears ? w.fields(model, decided) : undefined)
                ),
              ];
            entry.r[decided[0]!] = kept.value;
            return kept.statements;
          },
          t: (sent) => {
            if (entry.rt && w.passes && sent[0]!.rows.length === 0)
              throw PASSED;
            take(sent);
            if (read) tells(read, mine?.[1] ?? at)(sent);
          },
        });
      } else if (entry.k === "u") {
        const { model } = entry.q;
        const hears = entry.h;
        const fields = objKeys(entry.s);
        const run = hears.length
          ? [entry]
          : beside<UpdateEntry>(
              (next) =>
                next.k === "u" &&
                next.q.model === model &&
                objKeys(next.s).length === fields.length &&
                fields.every((field) =>
                  Object.is(next.s[field], entry.s[field])
                ) &&
                next.q.intent === entry.q.intent &&
                next.q.through === entry.q.through &&
                next.q.verb === entry.q.verb &&
                mates(entry, next)
            );
        if (run.length > 1) sizes.set(entry, run.length);
        const mine = run.length === 1 ? own.get(entry) : undefined;
        if (!mine && own.has(entry)) told.delete(own.get(entry)![0]);
        const read = mine?.[0];
        const kept = hears.length === 0 ? spare.get(entry) : undefined;
        let askedComp = false;
        let named: Question | undefined;
        push({
          c: confirms.has(entry),
          w: async () => {
            const set = said(entry.s);
            const first =
              hears.length > 0 && w.cmp(under(entry), said(entry.y), set);
            askedComp = Boolean(first);
            named = under(entry, run);
            const stmt = await w.update(
              named,
              set,
              keyed(run),
              read?.p ??
                kept?.p ??
                (hears.length > 0 && !first ? w.key(model) : undefined),
              confirms.has(entry) || named.again
            );
            return first ? [first, stmt] : [stmt];
          },
          t: read
            ? tells(read, mine![1])
            : (sent) => {
                if (kept) spared.set(kept, sent.at(-1)!);
                take(askedComp ? sent.slice(0, 1) : sent);
                if (w.cnts("update")) consumed(named!, run.length, sent.at(-1));
              },
        });
      } else if (entry.k === "d") {
        const { model } = entry.q;
        const run = beside<DeleteEntry>(
          (next) =>
            next.k === "d" && next.q.model === model && mates(entry, next)
        );
        if (run.length > 1) sizes.set(entry, run.length);
        const named = under(entry, run);
        push({
          c: confirms.has(entry),
          w: () => [
            w.remove(
              named,
              keyed(run),
              undefined,
              confirms.has(entry) || named.again
            ),
          ],
          t: (sent) => {
            take(sent);
            consumed(named, run.length, sent[0]);
          },
        });
      } else if (entry.k === "a" || entry.k === "s" || entry.k === "e")
        push({ w: () => this.#whole(entry), t: take });
      else if (entry.k === "l") {
        const plain = (l: LinkEntry) =>
          !(l.th || l.e.declared || l.e.uniqueSide);
        const run = beside<LinkEntry>(
          (next) =>
            next.k === "l" && next.e === entry.e && plain(entry) && plain(next)
        );
        push({
          w: () =>
            w.link(
              entry.e,
              run.map((next) => [said(next.ks[0]), said(next.ks[1])] as const),
              entry.th
            ),
        });
      } else if (entry.k === "x")
        push({
          w: () => [
            w.unlink(
              entry.e,
              said(entry.ks[0]),
              entry.ks[1] && said(entry.ks[1]),
              entry.ks[2].map(said)
            ),
          ],
        });
      else if (entry.k === "n")
        push({
          w: () => [
            {
              ...w.none(this.#asked(entry.q), entry.st),
              ...(entry.b && { believed: "read" as const }),
            },
          ],
        });
      else if (!told.has(entry)) {
        const removal = log[at + 1];
        if (
          at + 1 < to &&
          removal?.k === "d" &&
          answered(at, [removal.r], "delete")
        ) {
          at++;
          push({
            w: () => [w.remove(under(removal), [said(removal.y)], entry.p)],
            t: (sent) => {
              confirmed(removal, sent[0]!);
              take(sent);
            },
          });
          continue;
        }
        let queries: Query[];
        push({
          w: () => {
            queries = entry.qs();
            return queries.map((query) => ({ sql: query.sql, model: entry.m }));
          },
          t: (sent) =>
            take(
              spared.has(entry) && sent.every((each) => each.rows.length === 0)
                ? [spared.get(entry)!]
                : sent,
              queries
            ),
        });
      }
    }
    for (const [, run] of later) run();
    if (scratch) {
      const { open, close } = w.scr(scratch[0], scratch[1]);
      steps.unshift({ w: () => open });
      steps.push({ w: () => [close] });
    }
    this.#sent = Math.max(sentFrom, to);
    return steps;
  }

  /**
   * Folds a standalone multi-table pure-insert call (e.g. nested `create` with
   * optional `select`/`include`) into one atomic PostgreSQL data-modifying CTE
   * statement so it runs in a single roundtrip without `BEGIN`/`COMMIT`.
   */
  #cteInsertStep(to: number): Step | undefined {
    const { w, op } = this;
    const caps = op.driver.adapter.capabilities;
    if (
      !(
        op.operation === "create" &&
        caps.supportsCteWithMutations &&
        caps.supportsReturning &&
        op.driver.supportsTransactions
      )
    )
      return undefined;
    if (op.scope?.domain !== undefined || this.wt !== undefined)
      return undefined;
    if (
      (this.#presumed?.size ?? 0) > 0 ||
      (this.#used?.size ?? 0) > 0 ||
      to < 2
    )
      return undefined;

    const log = this.#log;
    const lastEntry = log[to - 1];
    const read = lastEntry?.k === "r" ? lastEntry : undefined;
    const insertEnd = read ? to - 1 : to;
    if (insertEnd < 2) return undefined;
    if (
      read &&
      !(
        read.p !== undefined &&
        read.rs.length === 1 &&
        read.at === undefined &&
        !refusesWhileDecoding(read.p)
      )
    )
      return undefined;

    const settledOf = (row: Row): Input => {
      const values: Input = {};
      for (const field in row) {
        const value = row[field];
        if (
          value !== undefined &&
          !(value instanceof Pending && value.r === row)
        )
          values[field] = value;
      }
      return values;
    };

    const bindsPerRow = (
      model: AnyModel,
      columns: readonly string[]
    ): number => {
      const scalars = scalarsOf(model);
      let count = 0;
      for (const column of columns) {
        count += scalars[column]?.["~"].state.type === "point" ? 2 : 1;
      }
      return count;
    };

    interface CteGroup {
      readonly model: AnyModel;
      readonly relation?: string;
      readonly columns: readonly string[];
      readonly rowBinds: number;
      readonly rows: Row[];
      readonly settled: Input[];
      readonly cte: string;
    }

    const groups: CteGroup[] = [];
    const byModel = new Map<AnyModel, CteGroup>();
    let totalBinds = 0;

    for (let at = 0; at < insertEnd; at++) {
      const entry = log[at]!;
      if (entry.k !== "i" || entry.rt || entry.at !== undefined)
        return undefined;
      const meta = this.#about(entry.r);
      if (meta.b !== undefined) return undefined;
      const model = meta.m;
      const values = settledOf(entry.r);
      const existing = byModel.get(model);
      if (existing === undefined) {
        const columns = objKeys(values);
        const rowBinds = bindsPerRow(model, columns);
        const group: CteGroup = {
          model,
          relation: entry.l,
          columns,
          rowBinds,
          rows: [entry.r],
          settled: [values],
          cte: `__viborm_i${groups.length}`,
        };
        groups.push(group);
        byModel.set(model, group);
        totalBinds += rowBinds;
      } else {
        if (
          groups.at(-1) !== existing ||
          entry.l !== existing.relation ||
          !w.bsd(model, existing.columns, existing.rows.length, values)
        )
          return undefined;
        existing.rows.push(entry.r);
        existing.settled.push(values);
        totalBinds += existing.rowBinds;
      }
    }

    if (groups.length < 2) return undefined;

    const readModels = new Set<AnyModel>();
    let rootCte: string | undefined;
    const projectionBinds = { count: 0 };
    if (read) {
      const rootGroup = byModel.get(read.m);
      if (
        rootGroup === undefined ||
        rootGroup.rows.length !== 1 ||
        rootGroup.rows[0] !== read.rs[0]
      )
        return undefined;
      rootCte = rootGroup.cte;
      readModels.add(read.m);
      if (
        !cteSafeProjection(
          read.m,
          read.p!,
          byModel,
          readModels,
          new Set([read.m]),
          true,
          projectionBinds
        )
      )
        return undefined;
    }
    const maxBinds = op.driver.maxBindParametersPerStatement;
    if (
      maxBinds !== undefined &&
      totalBinds + projectionBinds.count + 16 > maxBinds
    )
      return undefined;

    const step: Step = {
      wr: true,
      w: async () => {
        const built = await Promise.all(
          groups.map(async (group) => {
            const stmt = await w.insert(
              group.model,
              group.settled.map((values) => this.#said(values)),
              group.relation
            );
            return {
              model: group.model,
              statement: stmt.sql,
              cte: group.cte,
              read: readModels.has(group.model),
            };
          })
        );
        const cteSql = op.answeringInserts(
          built,
          read && rootCte
            ? { model: read.m, cte: rootCte, projection: read.p! }
            : undefined
        );
        return [{ model: read?.m ?? groups[0]!.model, sql: cteSql }];
      },
      t: (sent) => {
        for (const group of groups)
          for (const row of group.rows) this.#about(row).i = 1;
        if (read) {
          (this.#heard ??= new Map()).set(to - 1, sent);
          read.tk?.(sent);
        }
      },
    };
    return step;
  }

  #whole(
    entry: AllEntry | SkippingEntry | EitherEntry
  ): Statement[] | Promise<Statement[]> {
    const { w } = this;
    if (entry.k === "a")
      return oneStatement(
        entry.s
          ? w.update(
              this.#asked(entry.q),
              this.#said(entry.s),
              undefined,
              entry.p
            )
          : w.remove(this.#asked(entry.q), undefined, entry.p)
      );
    if (entry.k === "e")
      return oneStatement(
        w.either(
          entry.q,
          this.#said(entry.r),
          this.#said(entry.s),
          entry.p,
          entry.mk
        )
      );
    const chunks: Input[][] = [];
    let columns: string[] = [];
    for (const row of entry.rs) {
      const chunk = chunks.at(-1);
      if (chunk && w.bsd(entry.m, columns, chunk.length, row)) chunk.push(row);
      else {
        chunks.push([row]);
        columns = objKeys(row);
      }
    }
    const written = chunks.map((chunk) =>
      w.insert(
        entry.m,
        chunk.map((row) => this.#said(row)),
        undefined,
        entry.p,
        undefined,
        entry.ps
      )
    );
    return written.some((s) => s instanceof Promise)
      ? Promise.all(written)
      : (written as Statement[]);
  }

  async #deliver(
    steps: Step[],
    last: boolean,
    within?: Transport["send"]
  ): Promise<void> {
    const send = within ?? this.#transport.send;
    let waiting: [Statement[], Step][] = [];
    const flush = async (end: boolean) => {
      const told = waiting;
      waiting = [];
      const one = told.length === 1;
      const statements = one ? told[0]![0] : told.flatMap(([s]) => s);
      const sent = statements.length > 0 ? await send(statements, end) : [];
      this.sd ||= end && !within;
      let at = 0;
      const parts = told.map(([own]) =>
        one ? sent : sent.slice(at, (at += own.length))
      );
      if (
        !within &&
        this.#transport.loose &&
        told.some(([, step], place) => step.wr && hasWritten(parts[place]!))
      )
        this.sg++;
      for (let place = 0; place < told.length; place++)
        told[place]![1].t?.(parts[place]!);
    };
    const outer = this.#hear;
    const hear = async (statement: Statement) => {
      await flush(false);
      return (await send([statement], false))[0]!.rows;
    };
    this.#hear = hear;
    try {
      for (let at = 0; at < steps.length; at++) {
        const step = steps[at]!;
        if (!within && step.a !== undefined) {
          await flush(false);
          const part = [step];
          while (steps[at + 1]?.a === step.a) part.push(steps[++at]!);
          const written = await this.#attempted(part);
          (this.#outcomes ??= new Map()).set(step.a, written);
          continue;
        }
        let statements: Statement[];
        try {
          statements = await step.w();
        } catch (error) {
          if (error !== UNHEARD) throw error;
          await flush(false);
          const waited = this.#waited;
          this.#waited = undefined;
          if (waited && !(within || this.#transport.holds))
            waiting.push([
              [
                this.w.stl(this.#about(waited.r).m, {
                  ...this.#key(waited.r),
                  [waited.f]: waited.r[waited.f],
                }),
              ],
              STILL,
            ]);
          statements = await step.w();
        }
        waiting.push([statements, step]);
        if (within ? step.r && this.w.passes : this.#transport.holds && step.c)
          await flush(last && at === steps.length - 1);
      }
      await flush(last);
    } finally {
      this.#hear = outer;
    }
  }

  async #attempted(part: Step[]): Promise<boolean> {
    let first: Statement | undefined;
    const told = part.map((step) =>
      step.r
        ? {
            ...step,
            w: async () => {
              const statements = await step.w();
              [first] = statements;
              return statements;
            },
          }
        : step
    );
    try {
      await this.#transport.attempt!((send) =>
        this.#deliver(told, false, send)
      );
      return true;
    } catch (error) {
      if (
        error === PASSED ||
        (error instanceof UniqueConstraintError &&
          first &&
          refusedBy.get(error) === first)
      )
        return false;
      throw error;
    }
  }
}

function isScalarOrderBy(model: AnyModel, orderBy: unknown): boolean {
  if (orderBy === undefined) return true;
  const scalars = scalarsOf(model);
  const items = isArr(orderBy) ? orderBy : [orderBy];
  for (const item of items) {
    if (typeof item !== "object" || item === null) return false;
    for (const key of objKeys(item)) {
      if (!hasOwn(scalars, key)) return false;
    }
  }
  return true;
}

function cteSafeProjection(
  model: AnyModel,
  projection: PreparedProjection,
  byModel: ReadonlyMap<AnyModel, { readonly rows: readonly Row[] }>,
  readModels: Set<AnyModel>,
  visited: ReadonlySet<AnyModel>,
  sourceInserted: boolean,
  projectionBinds: { count: number }
): boolean {
  for (const field of projection.fields) {
    if (field.kind === "scalar") continue;
    if (field.kind !== "relation") return false;
    const { edge, arguments: nested, projection: child } = field;
    if (
      field.recurrence !== undefined ||
      field.linkRow !== undefined ||
      edge.kind !== "reference" ||
      edge.discriminator !== undefined ||
      nested.selector !== undefined ||
      nested.cursor !== undefined ||
      !isScalarOrderBy(edge.target, nested.orderBy)
    )
      return false;
    if (nested.take !== undefined) projectionBinds.count++;
    if (nested.skip !== undefined) projectionBinds.count++;
    const targetInserted = byModel.has(edge.target);
    if (targetInserted) {
      if (!sourceInserted || visited.has(edge.target)) return false;
      if (edge.owner === "source") {
        const srcRows = byModel.get(model)!.rows;
        const dstRows = byModel.get(edge.target)!.rows;
        for (const srcRow of srcRows) {
          const matchesInserted = dstRows.some((dstRow) =>
            edge.pairs.every((pair) => {
              const srcVal = srcRow[pair.source];
              const dstVal = dstRow[pair.target];
              return (
                srcVal !== undefined &&
                srcVal !== null &&
                !(srcVal instanceof Pending) &&
                dstVal !== undefined &&
                dstVal !== null &&
                !(dstVal instanceof Pending) &&
                same(srcVal, dstVal)
              );
            })
          );
          if (!matchesInserted) return false;
        }
      }
      readModels.add(edge.target);
    }
    const nextVisited = new Set(visited);
    nextVisited.add(edge.target);
    if (
      !cteSafeProjection(
        edge.target,
        child,
        byModel,
        readModels,
        nextVisited,
        targetInserted,
        projectionBinds
      )
    )
      return false;
  }
  return true;
}
