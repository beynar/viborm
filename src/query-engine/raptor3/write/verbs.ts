/**
 * What the verbs mean: written as if the store were the database itself.
 */
import {
  NestedWriteError,
  NotFoundError,
  UniqueConstraintError,
} from "@errors";
import type { AnyModel } from "@schema/model";
import { getModelKeyCatalog } from "@schema/model/keys";
import type { WriteKind } from "../../write-sinks";
import { Stored } from "../shared/insert-value";
import { type PreparedProjection, readUpdate } from "../shared/query";
import { parseStamped } from "../shared/row-scope";
import type { Arguments, Input } from "../shared/schema";
import { type Membership, sideFields } from "../shared/storage";
import {
  engineFault,
  fromEntries,
  isArr,
  isObj,
  nameOf,
  objEntries,
  objKeys,
  unsupported,
} from "../shared/terms";
import type { Question } from "./statements";
import type { Later, Row, Store } from "./store";

const plainObject = (value: unknown): value is Input => {
  if (!isObj(value)) return false;
  const kind = Object.getPrototypeOf(value);
  return kind === Object.prototype || kind === null;
};

const list = (value: unknown): unknown[] =>
  value === undefined || value === false ? [] : isArr(value) ? value : [value];

const joinQ = (
  edge: Membership,
  where: Input,
  verb: string,
  makes?: boolean
): Question => ({
  model: edge.target,
  where,
  unique: true,
  through: edge,
  intent: "join",
  verb,
  ...(makes && { makes }),
});

const depends = (
  operation: string,
  relation: string,
  earlier: string,
  kind: "membership" | "target"
): never => {
  throw new NestedWriteError(
    `Nested '${operation}' on '${relation}' depends on '${earlier}' (${kind}).`,
    relation,
    { meta: { operation, conflictsWith: earlier } }
  );
};

const holds = (edge: Membership) =>
  edge.kind === "reference" && edge.owner === "source";

const cleared = (edge: Membership): Input =>
  fromEntries(
    (edge.clearability as { fields?: string[] }).fields!.map((field) => [
      field,
      null,
    ])
  );

const within = (parent: Row, edge: Membership, where?: unknown) => ({
  model: edge.target,
  where: where as Input | undefined,
  member: { edge, of: parent },
});

const computedKey = (source: string, edge: Membership) =>
  new NestedWriteError(
    `Non-literal key '${source}' update during '${edge.name}'.`,
    edge.name,
    { meta: { operation: "update", field: source, relation: edge.name } }
  );

type RelEntry = [name: string, edge: Membership, payload: Input];

export class Verbs {
  readonly #store: Store;
  readonly #operation;
  readonly #schema;
  readonly #q;
  readonly #said = new WeakMap<object, unknown>();
  #made: WeakMap<Row, boolean> | undefined;
  #several = 1;
  #slots: WeakMap<Row, Map<string, [string, string]>> | undefined;

  constructor(store: Store) {
    this.#store = store;
    this.#operation = store.op;
    this.#schema = this.#operation.schema;
    this.#q = this.#operation.queries;
  }

  #moves(held: unknown, written: unknown): boolean {
    if (written === undefined) return false;
    if (!isObj(written)) return !this.#q.same(written, held);
    const { set, increment, decrement, multiply, divide } = written;
    if (set !== undefined) return !this.#q.same(set, held);
    return !(
      Number(increment ?? 0) === 0 &&
      Number(decrement ?? 0) === 0 &&
      Number(multiply ?? 1) === 1 &&
      Number(divide ?? 1) === 1
    );
  }

  #createNested(
    parent: Row,
    edge: Membership,
    data: Input,
    arm = false,
    through = data.$through as Input
  ) {
    const row = this.#make(
      edge.target,
      data,
      this.#born(parent, edge),
      edge.name,
      arm
    );
    if (edge.kind === "junction") this.#store.l(edge, parent, row, through);
  }

  /** Nested verbs for to-many relations, in execution order (disconnect/delete first, then slice(2)). */
  static #nested: Record<
    string,
    (
      this: Verbs,
      parent: Row,
      edge: Membership,
      entry: Input,
      arm?: boolean,
      through?: Input
    ) => void
  > = {
    disconnect(parent, edge, where) {
      this.#leave(
        parent,
        edge,
        this.#memberOne(parent, edge, where, "join", "disconnect")
      );
    },
    delete(parent, edge, where) {
      const row = this.#memberOne(parent, edge, where, "delete", "delete");
      if (
        edge.kind === "junction" &&
        (edge.targetSide.onDelete ?? "cascade") !== "cascade" &&
        !this.#store.w.mks(edge.target)
      )
        this.#store.ul(edge, parent, row);
      this.#store.d(row);
    },
    updateMany(parent, edge, { where, data }) {
      const values = this.#paired(data as Input, this.#stated(data as Input));
      const ask = {
        intent: "update" as const,
        writes: this.#writes(edge.target, values),
        verb: "updateMany",
      };
      const set = this.#updateSet(edge.target, values);
      if (this.#plain(edge.target, values, set))
        this.#store.a({ ...within(parent, edge, where), ...ask }, set);
      else {
        const rows = this.#members(parent, edge, where as Input, ask);
        const outer = this.#several;
        this.#several = rows.length;
        for (const [at, row] of rows.entries())
          this.#write(
            edge.target,
            row,
            at === 0
              ? values
              : this.#copyUpdate(
                  edge.target,
                  `${edge.name} ${Object.values(this.#schema.identity(edge.target, row)).join()}`,
                  this.#stated(values)
                )
          );
        this.#several = outer;
      }
    },
    deleteMany(parent, edge, where) {
      this.#store.a({
        ...within(parent, edge, where),
        intent: "delete",
        verb: "deleteMany",
      });
    },
    update(parent, edge, { where, data }) {
      const values = data as Input;
      this.#write(
        edge.target,
        this.#memberOne(
          parent,
          edge,
          where,
          "update",
          "update",
          this.#writes(edge.target, values)
        ),
        values
      );
    },
    upsert(parent, edge, { where, create, update }) {
      const named: Question = {
        model: edge.target,
        where: where as Input,
        unique: true,
        intent: "update",
        writes: this.#writes(edge.target, update as Input),
        verb: "upsert",
      };
      const [found] = this.#store.rs({
        ...named,
        through: edge,
        makes: true,
      });
      if (!found) this.#createNested(parent, edge, create as Input, true);
      else if (this.#made?.has(parent)) {
        this.#write(
          edge.target,
          found,
          update as Input,
          true,
          this.#born(parent, edge),
          edge.name
        );
        if (edge.kind === "junction") this.#store.l(edge, parent, found);
      } else {
        const row = this.#store.o({ ...named, member: { edge, of: parent } });
        if (objKeys(this.#stated(update as Input)).length > 0)
          this.#write(edge.target, row, update as Input);
      }
    },
    connectOrCreate(parent, edge, { where, create, $through }) {
      const asked = joinQ(edge, where as Input, "connectOrCreate", true);
      const [row] = this.#store.rs(asked);
      if (row)
        this.#join(parent, edge, row, "connectOrCreate", $through as Input);
      else {
        this.#markMissing(asked, create as Input);
        this.#createNested(
          parent,
          edge,
          create as Input,
          true,
          $through as Input
        );
      }
    },
    connect(parent, edge, { $through, ...where }) {
      this.#join(
        parent,
        edge,
        this.#store.o(joinQ(edge, where, "connect")),
        "connect",
        $through as Input
      );
    },
    create(parent, edge, data, arm, through) {
      this.#createNested(parent, edge, data, arm, through);
    },
    createMany(parent, edge, { data, skipDuplicates }) {
      const rows = list(data) as Input[];
      if (!skipDuplicates) {
        for (const entry of rows) this.#createNested(parent, edge, entry);
        return;
      }
      const bare = (row: Input) =>
        this.#relationsOf(edge.target, row).length === 0;
      this.#store.ats("nested createMany rows");
      if (
        edge.kind === "reference" &&
        rows.every(bare) &&
        this.#store.sk(
          edge.target,
          rows.map((row) => [row, this.#stated(row), this.#born(parent, edge)])
        )
      )
        return;
      for (const row of rows) {
        let made: Row | undefined;
        const written = this.#store.at(
          () =>
            (made = this.#make(
              edge.target,
              row,
              this.#born(parent, edge),
              edge.name
            )),
          "nested createMany rows"
        );
        if (edge.kind !== "junction") continue;
        const named =
          !(written || edge.uniqueSide) &&
          bare(row) &&
          this.#spelled(edge.target, this.#stated(row));
        const member = written
          ? made
          : named &&
            this.#store.rs({
              model: edge.target,
              where: named,
              through: edge,
              intent: "join",
              verb: "createMany",
            })[0];
        if (member) this.#store.l(edge, parent, member, row.$through as Input);
      }
    },
  };

  #memberOne(
    parent: Row,
    edge: Membership,
    where: unknown,
    intent: "join" | "delete" | "update",
    verb: string,
    writes?: readonly string[]
  ): Row {
    return this.#store.o({
      ...within(parent, edge, where),
      unique: true,
      intent,
      verb,
      ...(writes && { writes }),
    });
  }

  #updateSet(model: AnyModel, data: Input): Input {
    return this.#store.vl(model, "update", data, this.#stated(data));
  }

  #paired<T>(admitted: T, raw: unknown): T {
    if (isArr(admitted)) {
      this.#said.set(admitted, raw);
      for (let at = 0; at < admitted.length; at++) {
        const child = admitted[at];
        if (!isObj(child)) continue;
        const next = (raw as unknown[] | undefined)?.[at];
        this.#paired(child, next === undefined && at === 0 ? raw : next);
      }
    } else if (plainObject(admitted)) {
      this.#said.set(admitted, raw);
      let whole = true;
      for (const key in admitted) whole &&= key === "data" || key === "where";
      for (const key in admitted) {
        const child = admitted[key];
        if (!isObj(child)) continue;
        const next = (raw as Input | undefined)?.[key];
        this.#paired(
          child,
          next === undefined && (key === "0" || (key === "data" && whole))
            ? raw
            : next
        );
      }
    }
    return admitted;
  }

  #copyUpdate(model: AnyModel, key: string, raw: Input): Input {
    return this.#store.cp(key, () =>
      this.#paired(
        parseStamped(this.#operation.scope?.rows.stamps ?? new Map(), () =>
          this.#schema.update(model, raw)
        ),
        raw
      )
    );
  }

  #markMissing(asked: Question, create: Input): void {
    if (this.#keyed(asked, create)) this.#store.cr(asked);
    else this.#store.ab(asked);
  }

  #decode(shape: PreparedProjection["shape"], rows: Input[]): Input[] {
    return this.#q.decodeResult(rows, this.#operation.operation, (raw) =>
      this.#q.decodeProjection(shape, raw)
    );
  }

  #stated(admitted: Input): Input {
    return (this.#said.get(admitted) ?? {}) as Input;
  }

  #once(
    kind: "create" | "update",
    model: AnyModel,
    own: Input,
    takes: Input,
    relation: string,
    owned = false
  ) {
    for (const [field, value] of objEntries(takes)) {
      const written = own[field];
      if (written === undefined) continue;
      const plain = isObj(written) && "set" in written ? written.set : written;
      if (
        (value === null ||
          value instanceof Date ||
          typeof value !== "object") &&
        this.#q.same(plain, value)
      )
        continue;
      unsupported(
        owned
          ? `Relation '${relation}' owns '${objKeys(takes).join(", ")}'; omit from nested data.`
          : `${kind} conflicts on '${this.#q.columnName(model, field)}' via '${relation}'.`
      );
    }
    return takes;
  }

  #spelled(model: AnyModel, own: Input): Input | undefined {
    const whole = (fields: readonly string[]) =>
      fields.every((field) => (own[field] ?? null) !== null)
        ? fromEntries(fields.map((field) => [field, own[field]]))
        : undefined;
    const named = getModelKeyCatalog(model)
      .addressableKeys.filter((key) => key.kind !== "primary")
      .map((key) => whole(key.fields))
      .filter((values) => values !== undefined);
    return (
      whole(this.#schema.keys(model)) ??
      (named.length === 1 ? named[0] : undefined)
    );
  }

  #relationsOf(model: AnyModel, data: Input): RelEntry[] {
    return model["~"].relationNames.some((name) => data[name] !== undefined)
      ? this.#relationsIn(model, data)
      : [];
  }

  #relationsIn(model: AnyModel, data: Input): RelEntry[] {
    return model["~"].relationNames.flatMap((name) => {
      const payload = data[name] as Input | undefined;
      if (payload === undefined) return [];
      const resolved = this.#schema.index.get(model)!.get(name)!;
      const arms: [string | undefined, Input][] =
        "members" in resolved.edge && !resolved.member
          ? resolved.edge.members.map(({ variant }) => [
              variant,
              fromEntries(
                objEntries(payload).flatMap(([verb, given]) => {
                  const mine = list(given)
                    .filter(
                      (entry) =>
                        entry === true || (entry as Input).type === variant
                    )
                    .map((entry) => {
                      if (entry === true) return entry;
                      const { type: _, ...named } = entry as Input;
                      return verb === "create"
                        ? named.data
                        : named.data || named.create
                          ? named
                          : named.where;
                    });
                  return mine.length > 0 || (verb === "set" && given)
                    ? [[verb, mine]]
                    : [];
                })
              ),
            ])
          : [[undefined, payload]];
      return arms
        .filter(([, mine]) => objKeys(mine).length > 0)
        .map(
          ([variant, mine]): RelEntry => [
            name,
            this.#schema.membership(model, name, variant),
            mine,
          ]
        );
    });
  }

  #referencing(edge: Membership, row: Row, held: "source" | "target"): Input {
    if (edge.kind !== "reference") return {};
    const referenced = held === "source" ? "target" : "source";
    const { discriminator } = edge;
    return fromEntries([
      ...(discriminator?.side === held
        ? [[discriminator.field, discriminator.value]]
        : []),
      ...edge.pairs.map((pair) => {
        const field = pair[referenced];
        if (this.#made?.get(row) === true && (row[field] ?? null) === null)
          unsupported(`Create '${edge.name}' needs parent '${field}'.`);
        if (row[field] === null)
          throw new NestedWriteError(
            `Cannot connect '${edge.name}': target '${field}' is null.`,
            edge.name
          );
        return [pair[held], row[field]];
      }),
    ]);
  }

  #born(parent: Row, edge: Membership): Input {
    return this.#referencing(edge, parent, "target");
  }

  #reaching(edge: Membership, row: Row): Input {
    return this.#referencing(edge, row, "source");
  }

  #moved(row: Row, edge: Membership, takes: Input): Input {
    if (this.#made?.get(row) === true) return takes;
    const model = edge.target;
    return {
      ...this.#schema.scalars(
        model,
        this.#store.cp(`moved ${nameOf(model)}`, () =>
          this.#schema.update(model, {})
        )
      ),
      ...takes,
    };
  }

  #members(
    parent: Row,
    edge: Membership,
    where: Input | undefined,
    ask: Partial<Question>
  ): Row[] {
    return this.#store.rs({ ...within(parent, edge, where), ...ask });
  }

  #keyed(question: Question, data: Input): boolean {
    const { uniqueKey, uniqueValues } = this.#store.w.selector(question);
    return (
      uniqueKey?.fields.every((field) => {
        const proposed = data[field];
        return (
          proposed !== undefined &&
          this.#q.same(proposed, uniqueValues?.get(field))
        );
      }) === true
    );
  }

  #writes(model: AnyModel, data: Input, set?: Input): string[] | undefined {
    const own = this.#stated(data);
    const fields = objKeys(this.#schema.scalars(model, own)).filter(
      (field) => !(own[field] instanceof Stored)
    );
    const relations = this.#relationsOf(model, data).flatMap(
      ([name, edge, payload]) =>
        objKeys(payload).some(
          (verb) =>
            payload[verb] !== undefined &&
            verb !== "update" &&
            (holds(edge) || (edge.kind === "junction" && verb !== "updateMany"))
        )
          ? [
              name,
              ...(edge.kind === "reference" &&
              holds(edge) &&
              !edge.discriminator
                ? edge.pairs.map((pair) => pair.source)
                : []),
            ]
          : []
    );
    const written =
      objKeys(set ?? this.#store.vl(model, "update", data, own)).length > 0;
    return written || relations.length > 0
      ? [...fields, ...relations]
      : undefined;
  }

  #join(
    parent: Row,
    edge: Membership,
    row: Row,
    verb: string,
    through?: Input
  ) {
    if (
      this.#several > 1 &&
      (edge.kind === "reference" || edge.uniqueSide === "target")
    )
      unsupported(
        `updateMany (${this.#several}) cannot '${verb}' '${edge.name.split(".")[0]}': single parent only.`
      );
    if (edge.kind === "junction") {
      this.#store.l(edge, parent, row, through);
      return;
    }
    const takes = this.#born(parent, edge);
    const mine = this.#slots?.get(row);
    for (const field of objKeys(takes)) {
      const by = mine?.get(field);
      if (by) depends(by[1], by[0], verb, "membership");
    }
    this.#store.u(
      row,
      this.#moved(row, edge, takes),
      undefined,
      edge,
      false,
      parent
    );
  }

  #leave(parent: Row, edge: Membership, row: Row) {
    return edge.kind === "junction"
      ? this.#store.ul(edge, parent, edge.many ? row : undefined)
      : this.#store.u(
          row,
          this.#moved(row, edge, cleared(edge)),
          undefined,
          edge
        );
  }

  #make(
    model: AnyModel,
    data: Input,
    given: Input,
    relation?: string,
    arm = false
  ): Row {
    const relations = this.#relationsOf(model, data);
    if (relations.length === 0 && relation === undefined) {
      const row = this.#store.ins(
        model,
        data,
        this.#stated(data),
        relation,
        given
      );
      (this.#made ??= new WeakMap()).set(row, !arm);
      return row;
    }
    const said = this.#schema.scalars(model, this.#stated(data));
    const held = relations
      .filter(([, edge]) => holds(edge))
      .map(([, edge, payload]): [Membership, Input, (() => void)[]] => [
        edge,
        ...this.#single(undefined, model, edge, payload, said),
      ]);
    const takes: Input =
      relation === undefined
        ? { ...given }
        : { ...this.#once("create", model, said, given, relation, true) };
    for (const [edge, ownTakes] of held) {
      Object.assign(
        takes,
        this.#once("create", model, takes, ownTakes, edge.name)
      );
    }
    const row = this.#store.ins(
      model,
      data,
      this.#stated(data),
      relation,
      takes
    );
    (this.#made ??= new WeakMap()).set(row, !arm);
    this.#after(
      row,
      model,
      relations,
      held.map(([, , then]) => then),
      said
    );
    return row;
  }

  #after(
    row: Row,
    model: AnyModel,
    relations: readonly RelEntry[],
    held: readonly (() => void)[][],
    said: Input
  ) {
    for (const listFn of held) for (const next of listFn) next();
    for (const [, edge, payload] of relations)
      if (!holds(edge))
        if (edge.many) this.#relate(row, edge, payload);
        else this.#single(row, model, edge, payload, said);
  }

  #write(
    model: AnyModel,
    row: Row,
    data: Input,
    portable = true,
    given?: Input,
    relation?: string
  ): void {
    const s = this.#store;
    const refused = portable && this.#schema.keyPortabilityRefusal(model, data);
    if (refused) throw refused;
    const relations = this.#relationsOf(model, data);
    const said = this.#schema.scalars(model, this.#stated(data));
    const vacant = (edge: Extract<Membership, { kind: "reference" }>) => {
      if (
        edge.reference &&
        edge.reference.onUpdate !== "cascade" &&
        !edge.pairs.some((pair) => row[pair.source] === null)
      )
        s.n(
          {
            model: edge.target,
            member: {
              edge,
              of: {
                ...row,
                ...fromEntries(
                  edge.pairs.map((pair) => [pair.source, row[pair.source]])
                ),
              },
            },
          },
          {
            kind: "nestedWrite",
            relation: edge.name,
            message: `Cannot update '${edge.name}' (onUpdate '${edge.reference.onUpdate ?? "restrict"}') while occupied.`,
            raceable: false,
          }
        );
    };
    const keys = this.#schema.keys(model);
    for (const [, edge] of relations) {
      if (edge.kind !== "reference" || edge.owner !== "target") continue;
      for (const { source } of edge.pairs)
        if (
          said[source] !== undefined &&
          !keys.includes(source) &&
          readUpdate(said[source]).kind !== "value"
        )
          throw computedKey(source, edge);
      const moved = edge.pairs.filter((pair) =>
        this.#moves(row[pair.source], said[pair.source])
      );
      for (const { source } of moved)
        if (!this.#moves(null, said[source]))
          throw new NestedWriteError(
            `Cannot null key '${source}' during '${edge.name}'.`,
            edge.name,
            { meta: { operation: "update", field: source } }
          );
      if (moved.length > 0) vacant(edge);
    }
    const own = relations.filter(([, edge]) => holds(edge));
    const singles = own.map(([, edge, payload]) =>
      this.#single(row, model, edge, payload, said)
    );
    for (const [at, [, edge, payload]] of own.entries()) {
      const verb = [
        "upsert",
        "connectOrCreate",
        "connect",
        "create",
        "delete",
        "disconnect",
      ].find((each) => payload[each] !== undefined)!;
      const fields = this.#slots?.get(row) ?? new Map();
      for (const field of objKeys(singles[at]![0]))
        fields.set(field, [edge.name.split(".")[0]!, verb]);
      (this.#slots ??= new WeakMap()).set(row, fields);
    }
    const takes: Input = given
      ? { ...this.#once("update", model, said, given, relation!, true) }
      : {};
    for (const [at, [ownTakes]] of singles.entries()) {
      Object.assign(
        takes,
        this.#once("update", model, takes, ownTakes, own[at]![1].name)
      );
    }
    for (const [, edge] of relations)
      if (
        edge.kind === "reference" &&
        edge.owner === "target" &&
        edge.pairs.some((pair) => {
          const next = takes[pair.source];
          return (
            next !== undefined &&
            ((isObj(next) && !(next instanceof Date)) ||
              this.#moves(row[pair.source], next))
          );
        })
      )
        vacant(edge);
    const decided = fromEntries(
      own.flatMap(([, edge]) =>
        (edge as Extract<Membership, { kind: "reference" }>).pairs.map(
          (pair) => [pair.source, true]
        )
      )
    );
    s.u(
      row,
      {
        ...s.vl(model, "update", data, {
          ...decided,
          ...this.#stated(data),
          ...takes,
        }),
        ...takes,
      },
      this.#writes(model, data)
    );
    this.#after(
      row,
      model,
      relations,
      singles.map(([, then]) => then),
      said
    );
  }

  #single(
    row: Row | undefined,
    model: AnyModel,
    edge: Membership,
    payload: Input,
    said: Input
  ): [Input, (() => void)[]] {
    const s = this.#store;
    const held = holds(edge);
    const then: (() => void)[] = [];
    const { target } = edge;
    const kind = row ? "update" : "create";
    const takes: Input = {};
    const take = (more: Input) =>
      Object.assign(takes, this.#once(kind, model, said, more, edge.name));
    const first = (verb: string) =>
      list(payload[verb])[0] as Input | true | undefined;
    const final =
      held && edge.kind === "reference"
        ? edge.pairs.filter((pair) => said[pair.source] !== undefined)
        : [];
    const stated = (field: string) => readUpdate(said[field]);
    for (const { source } of final)
      if (stated(source).kind !== "value") throw computedKey(source, edge);
    const of =
      row && final.length > 0
        ? new Proxy(row, {
            get: (known, field: string) =>
              said[field] === undefined
                ? known[field]
                : (stated(field) as { value: unknown }).value,
          })
        : row;
    const current = (ask: Partial<Question>, entry?: Input | true) =>
      of
        ? this.#members(of, edge, entry === true ? undefined : entry, {
            ...ask,
            strict: ask.strict ?? entry === true,
          })[0]
        : undefined;
    const disconnect = first("disconnect");
    if (disconnect === true && held) take(cleared(edge));
    else if (disconnect) {
      const old = current({ intent: "join", verb: "disconnect" }, disconnect);
      if (old) held ? take(cleared(edge)) : this.#leave(row!, edge, old);
    }
    const isRef = edge.kind === "reference";
    const pairHas = (fn: "every" | "some") =>
      held &&
      isRef &&
      of &&
      edge.pairs[fn]((pair) => (of[pair.source] ?? null) !== null);
    const remove = first("delete");
    if (remove && held && first("connect"))
      depends("connect", edge.name, "delete", "target");
    const removal = { intent: "delete", verb: "delete" } as const;
    const old =
      remove &&
      (pairHas("every")
        ? s.o({
            ...within(of!, edge, remove === true ? undefined : remove),
            ...removal,
          })
        : current(removal, remove));
    if (old) {
      if (held) {
        if (!s.kp(target)) take(cleared(edge));
        then.push(() => s.d(old));
      } else s.d(old);
    } else if (remove === true && pairHas("some")) take(cleared(edge));
    const create = (
      data: Input | true | undefined,
      arm = true,
      through = (data as Input).$through as Input | undefined
    ) => {
      const made = this.#make(
        target,
        data as Input,
        held ? {} : this.#born(row!, edge),
        edge.name,
        arm
      );
      if (edge.kind === "junction") s.l(edge, row!, made, through);
      return made;
    };
    const adopt = (found: Row, verb: string, through?: Input) => {
      if (!held) this.#join(row!, edge, found, verb, through);
      return found;
    };
    let supplied: Row | undefined;
    const created = first("create");
    if (created) supplied = create(created, false);
    const connected = first("connect");
    if (connected) {
      const { $through, ...where } = connected as Input;
      const question = joinQ(edge, where, "connect");
      const found = s.o(question);
      if (found === row && s.rd(question, objKeys(said)))
        depends("connect", edge.name, "update", "target");
      supplied = adopt(found, "connect", $through as Input | undefined);
    }
    const either = first("connectOrCreate") as Input | undefined;
    if (either) {
      const asked = joinQ(edge, either.where as Input, "connectOrCreate", true);
      const [found] = s.rs(asked);
      const through = either.$through as Input | undefined;
      if (!found) this.#markMissing(asked, either.create as Input);
      supplied = found
        ? adopt(found, "connectOrCreate", through)
        : create(either.create as Input, true, through);
    }
    const upsert = first("upsert") as Input | undefined;
    if (upsert) {
      const found = current(
        {
          intent: "update",
          writes: this.#writes(target, upsert.update as Input),
          verb: "upsert",
          makes: true,
          strict: true,
        },
        upsert.where as Input | undefined
      );
      if (found)
        then.push(() => this.#write(target, found, upsert.update as Input));
      else supplied = create(upsert.create as Input);
    }
    if (supplied && held) take(this.#reaching(edge, supplied));
    const update = first("update") as Input | undefined;
    if (update) {
      const data = update.data as Input;
      then.push(() =>
        this.#write(
          target,
          supplied && !update.where
            ? supplied
            : s.o({
                ...within(of!, edge, update.where),
                intent: "update",
                writes: this.#writes(target, data),
                verb: "update",
              }),
          data
        )
      );
    }
    if (held) return [takes, then];
    for (const next of then) next();
    return [takes, []];
  }

  #set(parent: Row, edge: Membership, entries: Input[]): void {
    const through: (Input | undefined)[] = [];
    const kept = entries.map(({ $through, ...where }) => {
      through.push($through as Input | undefined);
      return this.#store.o(joinQ(edge, where, "set"));
    });
    const others: Question = {
      ...within(parent, edge),
      except: kept.map((row) => this.#schema.identity(edge.target, row)),
      intent: "join",
      verb: "set",
      strict: `Cannot disconnect '${edge.name}'.`,
    };
    if (edge.kind === "junction") {
      this.#store.wr(others);
      this.#store.ul(edge, parent, undefined, kept);
    } else if (edge.clearability.kind === "none") {
      if (this.#store.rs(others).length > 0)
        throw new NestedWriteError(
          `Cannot set '${edge.name}': required FK ${sideFields(edge, "target").join(", ")} cannot be cleared.`,
          edge.name
        );
    } else this.#store.a(others, cleared(edge));
    for (const [at, row] of kept.entries())
      this.#join(parent, edge, row, "set", through[at]);
  }

  #relate(parent: Row, edge: Membership, payload: Input): void {
    for (const verb of ["disconnect", "delete"])
      for (const entry of list(payload[verb]))
        Verbs.#nested[verb]!.call(this, parent, edge, entry as Input);
    if (payload.set !== undefined)
      this.#set(parent, edge, list(payload.set) as Input[]);
    for (const verb of objKeys(Verbs.#nested).slice(2)) {
      const entries = list(payload[verb]) as Input[];
      const once =
        verb === "connect"
          ? new Map(
              entries.map((entry) => {
                const { $through: _, ...where } = entry;
                return [this.#q.text(where), entry];
              })
            ).values()
          : entries;
      for (const entry of once)
        Verbs.#nested[verb]!.call(this, parent, edge, entry);
    }
  }

  #one(
    model: AnyModel,
    args: Arguments,
    kinds: WriteKind[]
  ): [PreparedProjection, (rows: Input[], kind?: WriteKind) => unknown] {
    const shows = this.#store.wt?.own(this.#q, model, args, kinds);
    const projection =
      shows?.projection ?? this.#q.prepareProjection(model, args);
    const said = (rows: Input[], kind = kinds[0]) => {
      if (rows.length === 0)
        throw new NotFoundError(nameOf(model), this.#operation.operation);
      const read = this.#decode(projection.shape, rows);
      return (shows?.cut(read, kind) ?? read)[0];
    };
    return [projection, said];
  }

  #answering(
    model: AnyModel,
    row: Row,
    args: Arguments,
    kind?: WriteKind,
    [projection, said] = this.#one(model, args, kind ? [kind] : [])
  ) {
    let value: unknown;
    this.#store.r(row, projection, (rows) => {
      value = said(rows);
    });
    return () => value;
  }

  #plain(model: AnyModel, data: Input, set: Input) {
    return (
      this.#relationsOf(model, data).length === 0 &&
      objKeys(set).length > 0 &&
      !this.#schema.keys(model).some((key) => set[key] !== undefined)
    );
  }

  #removes(model: AnyModel): WriteKind {
    return this.#operation.scope?.rows.tombstones?.has(nameOf(model))
      ? "update"
      : "delete";
  }

  #many(model: AnyModel, args: Arguments, kind: WriteKind) {
    const select = args.select as Input | undefined;
    const shows = this.#store.wt?.own(this.#q, model, args, [kind]);
    const projection =
      shows?.projection ??
      (select && this.#q.prepareProjection(model, { select }));
    const decoded = (rows: Input[]) => {
      const read = this.#decode(projection!.shape, rows);
      if (!shows) return read;
      shows.cut(read, kind);
      return select ? read : { count: read.length };
    };
    const again = (rows: Row[], verb: "createMany" | "updateMany") => {
      const returned: Input[] = [];
      if (projection && rows.length > 0)
        this.#store.sr(model, rows, projection, verb, (read) => {
          for (const item of read) returned.push(item);
        });
      return () =>
        projection
          ? decoded(returned)
          : {
              count: verb === "createMany" ? this.#store.wn(rows) : rows.length,
            };
    };
    const count = (later: Later) => () =>
      projection
        ? decoded(later.s!.rows)
        : { count: this.#store.w.cnt(later.s!) };
    return [
      projection,
      decoded,
      again,
      () => (select ? [] : { count: 0 }),
      count,
    ] as const;
  }

  create(model: AnyModel, args: Arguments, raw: Input) {
    const data = this.#paired(args.data as Input, raw.data);
    const shown = this.#one(model, args, ["create"]);
    const later =
      this.#relationsOf(model, data).length === 0 &&
      this.#store.sk(model, [[data, this.#stated(data)]], shown[0], false);
    if (later) return () => shown[1](later.s!.rows);
    return this.#answering(
      model,
      this.#make(model, data, {}),
      args,
      "create",
      shown
    );
  }

  createMany(model: AnyModel, args: Arguments, raw: Input) {
    const entries = this.#paired(list(args.data) as Input[], list(raw.data));
    const [projection, decoded, again] = this.#many(model, args, "create");
    if (entries.length === 0 && this.#store.hd)
      engineFault("No data for createMany.");
    const bearing = entries.some(
      (data) => this.#relationsOf(model, data).length > 0
    );
    const later = bearing
      ? undefined
      : this.#store.sk(
          model,
          entries.map((data) => [data, this.#stated(data)]),
          projection,
          args.skipDuplicates === true
        );
    if (later) {
      if (!args.skipDuplicates) for (const _ of entries) this.#store.mb();
      return () =>
        projection ? decoded(later.s!.rows) : { count: later.s!.rowCount };
    }
    if (args.skipDuplicates) {
      const rows: Row[] = [];
      for (const data of entries)
        this.#store.at(
          () => {
            const row = this.#make(model, data, {});
            rows.push(row);
            return row;
          },
          bearing ? "nested writes" : "duplicate rows"
        );
      return again(rows, "createMany");
    }
    return again(
      entries.map((data) => {
        this.#store.mb();
        return this.#make(model, data, {});
      }),
      "createMany"
    );
  }

  update(model: AnyModel, args: Arguments, raw: Input) {
    const data = this.#paired(args.data as Input, raw.data);
    const set = this.#updateSet(model, data);
    const question: Question = {
      model,
      where: args.where as Input,
      unique: true,
      intent: "update",
      writes: this.#writes(model, data, set),
    };
    if (this.#plain(model, data, set)) {
      const [projection, said] = this.#one(model, args, ["update"]);
      const later = this.#store.a({ ...question, must: true }, set, projection);
      return () => said(later.s!.rows);
    }
    const row = this.#store.o(question);
    this.#write(model, row, data, false);
    return this.#answering(model, row, args, "update");
  }

  updateMany(model: AnyModel, args: Arguments, raw: Input) {
    const s = this.#store;
    const data = this.#paired(args.data as Input, raw.data);
    const [projection, , again, none, count] = this.#many(
      model,
      args,
      "update"
    );
    if (args.limit === 0) return none;
    const relations = this.#relationsOf(model, data);
    const set = this.#updateSet(model, data);
    const question: Question = {
      model,
      where: args.where as Input | undefined,
      limit: args.limit as number | undefined,
      intent: "update",
      writes: this.#writes(model, data, set),
    };
    const beside = !relations.some(([, edge]) => holds(edge));
    if (this.#plain(model, data, set))
      return count(s.a(question, set, projection));
    const rows = s.rs(question);
    this.#several = rows.length;
    if (beside) for (const row of rows) s.u(row, set, question.writes);
    for (const [at, row] of rows.entries()) {
      s.mb();
      const own =
        at === 0 ? data : this.#copyUpdate(model, `${at}`, raw.data as Input);
      if (beside)
        for (const [, edge, payload] of this.#relationsOf(model, own))
          this.#relate(row, edge, payload);
      else this.#write(model, row, own);
    }
    return again(rows, "updateMany");
  }

  upsert(model: AnyModel, args: Arguments, raw: Input) {
    const s = this.#store;
    const update = this.#paired(args.update as Input, raw.update);
    const guards = [args.targetWhere, args.setWhere].filter(Boolean);
    const create = this.#paired(args.create as Input, raw.create);
    const question: Question = {
      model,
      where: args.where as Input,
      unique: true,
      intent: "update",
      writes: this.#writes(model, update),
    };
    const followed = this.#relationsOf(model, update);
    const related = this.#relationsOf(model, create).length + followed.length;
    const hasUpdate = objKeys(this.#stated(update)).length > 0;
    if (related + guards.length === 0 && hasUpdate) {
      const [projection, said] = this.#one(model, args, ["create", "update"]);
      const later = s.e(
        question,
        create,
        this.#stated(create),
        this.#updateSet(model, update),
        projection
      );
      if (later)
        return () => said(later.s!.rows, later.c ? "create" : "update");
    }
    const [found] = s.rs({ ...question, makes: true });
    const where = args.where as Input;
    const asked = {
      ...question,
      where: { ...where, AND: [...list(where.AND), ...guards] },
    };
    const matched = !found || guards.length === 0 || s.rs(asked).length > 0;
    if (!matched) s.ab(asked);
    const keyed = !found && this.#keyed(question, create);
    if (keyed) s.cr(question);
    const key = keyed ? s.w.selector(question).uniqueKey : undefined;
    const refuses =
      key && this.#operation.queries.domain?.judge?.located(model);
    if (refuses)
      s.sy((failure) =>
        failure instanceof UniqueConstraintError &&
        s.w.refusedFor(model, key, failure)
          ? refuses(failure)
          : failure
      );
    const updates = found && matched && hasUpdate;
    if (updates) this.#write(model, found, update, followed.length > 0);
    return this.#answering(
      model,
      found ?? this.#make(model, create, {}),
      args,
      found ? (updates ? "update" : undefined) : "create"
    );
  }

  delete(model: AnyModel, args: Arguments) {
    const [projection, said] = this.#one(model, args, [this.#removes(model)]);
    const later = this.#store.a(
      {
        model,
        where: args.where as Input,
        unique: true,
        intent: "delete",
        must: true,
      },
      undefined,
      projection
    );
    return () => said(later.s!.rows);
  }

  deleteMany(model: AnyModel, args: Arguments) {
    const [projection, , , none, count] = this.#many(
      model,
      args,
      this.#removes(model)
    );
    if (args.limit === 0) return none;
    return count(
      this.#store.a(
        {
          model,
          where: args.where as Input | undefined,
          limit: args.limit as number | undefined,
          intent: "delete",
        },
        undefined,
        projection
      )
    );
  }
}
