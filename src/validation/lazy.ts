// biome-ignore-all lint/complexity/noThisInStatic: Shared accessors intentionally use their dynamic instance receiver.
/**
 * Lazy record helper for deferred schema construction.
 *
 * Builds a plain object whose properties are memoizing getters: each value is
 * constructed on first read and cached (stable identity) thereafter. Getters
 * are enumerable + configurable, so the object is indistinguishable from an
 * eagerly-built record to consumers (`key in obj`, `Object.keys`, single-key
 * access all behave identically) — the only difference is that a builder that
 * is never read never runs.
 *
 * Used to make model schema construction pay-per-use: a `findUnique` request
 * only builds the whereUnique/select/include schemas it touches, never the
 * create/update/aggregate trees — a large saving on the cold (first-query)
 * path per serverless isolate.
 */
export function lazyRecord<T extends object>(
  builders: {
    [K in keyof T]: () => T[K];
  },
  beforeBuild?: (key: keyof T) => void
): T {
  const target = {} as T;
  for (const key of Object.keys(builders) as (keyof T)[]) {
    let build: (() => T[keyof T]) | undefined = builders[key];
    let value: T[keyof T];
    Object.defineProperty(target, key, {
      enumerable: true,
      configurable: true,
      get() {
        if (build) {
          beforeBuild?.(key);
          value = build();
          build = undefined;
        }
        return value;
      },
    });
  }
  return target;
}

/**
 * The four variants every scalar field owns.
 *
 * Named for the VARIANTS of one field, not for a model's scalars: the barrel
 * already exports a `ScalarSchemas` from `./model`, which is the scalar schemas
 * of a whole model. The two constrain unrelated shapes, so one name for both
 * would be a duplicate export the day this module joins the barrel, and an
 * auto-import that typechecks by accident until then.
 */
export type ScalarVariantSchemas = {
  readonly base: unknown;
  readonly create: unknown;
  readonly update: unknown;
  readonly filter: unknown;
};

type ScalarSchemaBuilders<T extends ScalarVariantSchemas> = {
  readonly base: T["base"];
  readonly create: () => T["create"];
  readonly update: () => T["update"];
  readonly filter: () => T["filter"];
};

type ScalarSchemaRecord<T extends ScalarVariantSchemas> = Pick<
  T,
  "base" | "create" | "update" | "filter"
>;

type LazyState<T> = { build: () => T } | { value: T };

/**
 * Compact lazy storage for the four variants owned by every scalar field.
 *
 * The enumerable accessors reuse shared getter functions instead of allocating
 * a closure per property and field. Each resolved variant drops its factory
 * while unresolved siblings remain lazy.
 */
class LazyScalarSchemas<T extends ScalarVariantSchemas>
  implements ScalarSchemaRecord<T>
{
  readonly base: T["base"];
  declare readonly create: T["create"];
  declare readonly update: T["update"];
  declare readonly filter: T["filter"];
  readonly #s: [LazyState<unknown>, LazyState<unknown>, LazyState<unknown>];

  constructor(builders: ScalarSchemaBuilders<T>) {
    this.base = builders.base;
    this.#s = [
      { build: builders.create },
      { build: builders.update },
      { build: builders.filter },
    ];
    Object.defineProperties(this, LazyScalarSchemas.#props);
  }

  #read(i: 0 | 1 | 2): unknown {
    const slot = this.#s[i];
    if ("value" in slot) return slot.value;
    const value = slot.build();
    this.#s[i] = { value };
    return value;
  }

  static #prop(i: 0 | 1 | 2): PropertyDescriptor {
    return {
      enumerable: true,
      configurable: true,
      get(this: LazyScalarSchemas<ScalarVariantSchemas>) {
        return this.#read(i);
      },
    };
  }

  static readonly #props = {
    create: LazyScalarSchemas.#prop(0),
    update: LazyScalarSchemas.#prop(1),
    filter: LazyScalarSchemas.#prop(2),
  };
}

export function lazyScalarSchemas<T extends ScalarVariantSchemas>(
  builders: ScalarSchemaBuilders<T>
): ScalarSchemaRecord<T> {
  return new LazyScalarSchemas(builders);
}
