import { QueryError, VibORMErrorCode } from "@errors";
import { isDate } from "@validation/value-guards";
import type { QueryExecutionContext } from "./types";

type InvalidRawDateError = (parameterIndex: number) => Error;
type UnsupportedRawArrayError = (parameterIndex: number) => Error;

interface RawParameterErrors {
  readonly invalidDate: InvalidRawDateError;
  readonly unsupportedArray: UnsupportedRawArrayError;
}

type BuiltinPrototypeProperty = readonly [PropertyKey, PropertyDescriptor];

interface RawParameterNode {
  readonly a: boolean;
  readonly e: readonly unknown[];
  readonly p: readonly BuiltinPrototypeProperty[];
  readonly pr: object | null;
  readonly s: object;
}

interface RawParameterGraph {
  readonly d: WeakMap<object, number>;
  readonly n: readonly RawParameterNode[];
  readonly r: readonly unknown[];
}

type RawParameterNodeAnalysis =
  | Omit<RawParameterNode, "s">
  | "opaque"
  | "unsupported-array";

const arrayIndex = /^(?:0|[1-9]\d*)$/;
const maximumArrayIndex = 4_294_967_294;
const { getOwnPropertyDescriptor: getDesc, getPrototypeOf: getProto } = Object;

function captureBuiltinPrototype(
  prototype: object
): readonly BuiltinPrototypeProperty[] {
  const properties: BuiltinPrototypeProperty[] = [];
  for (const key of Reflect.ownKeys(prototype)) {
    const descriptor = getDesc(prototype, key);
    if (descriptor) properties.push([key, descriptor]);
  }
  return Object.freeze(properties);
}

const objectPrototypeShape = captureBuiltinPrototype(Object.prototype);
const arrayPrototypeShape = captureBuiltinPrototype(Array.prototype);

const ok = (fn: () => boolean): boolean => {
  try {
    return fn();
  } catch {
    return false;
  }
};

function isArrayIndex(key: PropertyKey): boolean {
  return (
    typeof key === "string" &&
    arrayIndex.test(key) &&
    Number(key) <= maximumArrayIndex
  );
}

function isVisibleKey(
  isArray: boolean,
  key: PropertyKey,
  descriptor: PropertyDescriptor
): boolean {
  return isArray
    ? isArrayIndex(key)
    : descriptor.enumerable === true && typeof key === "string";
}

function functionSource(value: unknown): string | undefined {
  if (typeof value !== "function") return;
  try {
    return Function.prototype.toString.call(value);
  } catch {
    return;
  }
}

const isObj = (value: unknown): value is object =>
  typeof value === "object" && value !== null;

const hasVal = (
  descriptor: PropertyDescriptor | undefined
): descriptor is PropertyDescriptor & { value: unknown } =>
  descriptor !== undefined && "value" in descriptor;

function sameInertRecord(left: unknown, right: unknown): boolean {
  if (!(isObj(left) && isObj(right))) return Object.is(left, right);
  return ok(() => {
    if (getProto(left) !== null || getProto(right) !== null) return false;
    const leftKeys = Reflect.ownKeys(left);
    const rightKeys = Reflect.ownKeys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    for (let index = 0; index < rightKeys.length; index += 1) {
      const key = rightKeys[index];
      if (leftKeys[index] !== key || key === undefined) return false;
      const l = getDesc(left, key);
      const r = getDesc(right, key);
      if (
        !(hasVal(l) && hasVal(r)) ||
        l.configurable !== r.configurable ||
        l.enumerable !== r.enumerable ||
        l.writable !== r.writable ||
        !Object.is(l.value, r.value)
      )
        return false;
    }
    return true;
  });
}

function sameBuiltinDescriptor(
  actual: PropertyDescriptor,
  expected: PropertyDescriptor
): boolean {
  const actualData = "value" in actual;
  if (
    actual.configurable !== expected.configurable ||
    actual.enumerable !== expected.enumerable ||
    actualData !== "value" in expected
  )
    return false;
  if (actualData) {
    if (actual.writable !== expected.writable) return false;
    const expectedSource = functionSource(expected.value);
    return expectedSource !== undefined
      ? functionSource(actual.value) === expectedSource
      : sameInertRecord(actual.value, expected.value);
  }
  return (
    functionSource(actual.get) === functionSource(expected.get) &&
    functionSource(actual.set) === functionSource(expected.set)
  );
}

function hasBuiltinPrototypeShape(
  prototype: object,
  shape: readonly BuiltinPrototypeProperty[]
): boolean {
  return ok(() => {
    const keys = Reflect.ownKeys(prototype);
    if (keys.length !== shape.length) return false;
    for (let index = 0; index < shape.length; index += 1) {
      const expected = shape[index];
      if (!expected || keys[index] !== expected[0]) return false;
      const actual = getDesc(prototype, expected[0]);
      if (!(actual && sameBuiltinDescriptor(actual, expected[1]))) return false;
    }
    return true;
  });
}

const isObjectPrototype = (prototype: object): boolean =>
  ok(
    () =>
      getProto(prototype) === null &&
      hasBuiltinPrototypeShape(prototype, objectPrototypeShape)
  );

const isArrayPrototype = (prototype: object): boolean =>
  ok(() => {
    const parent = getProto(prototype);
    return (
      parent !== null &&
      isObjectPrototype(parent) &&
      hasBuiltinPrototypeShape(prototype, arrayPrototypeShape)
    );
  });

/** Only arrays and records with inert inherited behavior are interpreted. */
function rawParameterNodeShape(value: object): RawParameterNodeAnalysis {
  let isArray = false;
  const reject = (): RawParameterNodeAnalysis =>
    isArray ? "unsupported-array" : "opaque";
  try {
    isArray = Array.isArray(value);
    const prototype = getProto(value);
    if (
      prototype !== null &&
      !(isArray ? isArrayPrototype(prototype) : isObjectPrototype(prototype))
    ) {
      return reject();
    }

    const edges: unknown[] = [];
    const properties: BuiltinPrototypeProperty[] = [];
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = getDesc(value, key);
      if (!descriptor) continue;
      properties.push([key, descriptor]);
      if (!isVisibleKey(isArray, key, descriptor)) continue;
      if (!("value" in descriptor)) return reject();
      edges.push(descriptor.value);
    }
    const toJSON = properties.find((property) => property[0] === "toJSON");
    if (
      toJSON &&
      (!("value" in toJSON[1]) || typeof toJSON[1].value === "function")
    ) {
      return reject();
    }
    return { a: isArray, e: edges, p: properties, pr: prototype };
  } catch {
    return reject();
  }
}

function rawDateTime(
  value: unknown,
  parameterIndex: number,
  invalidDateError: InvalidRawDateError
): number | undefined {
  if (!isDate(value)) return;
  const time = Date.prototype.getTime.call(value);
  if (Number.isNaN(time)) throw invalidDateError(parameterIndex);
  return time;
}

function analyzeRawParameterGraph(
  params: readonly unknown[],
  errors: RawParameterErrors
): RawParameterGraph {
  const nodesBySource = new WeakMap<object, RawParameterNode>();
  const dateTimes = new WeakMap<object, number>();
  const nodes: RawParameterNode[] = [];
  const roots = new Array<unknown>(params.length);

  const discover = (
    value: unknown,
    parameterIndex: number
  ): RawParameterNode | undefined => {
    const time = rawDateTime(value, parameterIndex, errors.invalidDate);
    if (!isObj(value)) return;
    if (time !== undefined) {
      dateTimes.set(value, time);
      return;
    }

    const known = nodesBySource.get(value);
    if (known) return known;
    const analysis = rawParameterNodeShape(value);
    if (analysis === "unsupported-array") {
      throw errors.unsupportedArray(parameterIndex);
    }
    if (analysis === "opaque") return;
    const node: RawParameterNode = { ...analysis, s: value };
    nodesBySource.set(value, node);
    nodes.push(node);
    return node;
  };

  for (
    let parameterIndex = 0;
    parameterIndex < params.length;
    parameterIndex++
  ) {
    if (!Object.hasOwn(params, parameterIndex)) continue;
    const root = params[parameterIndex];
    roots[parameterIndex] = root;
    const rootNode = discover(root, parameterIndex);
    if (!rootNode) continue;

    const pending = [rootNode];
    for (const node of pending) {
      if (!node) continue;
      for (const value of node.e) {
        const before = nodes.length;
        const child = discover(value, parameterIndex);
        if (child && nodes.length > before) pending.push(child);
      }
    }
  }

  return { d: dateTimes, n: nodes, r: roots };
}

/** Validate every interpreted raw parameter before any first moment runs. */
export function validateRawParameters(
  params: readonly unknown[],
  errors: RawParameterErrors
): void {
  analyzeRawParameterGraph(params, errors);
}

function snapshotRawParameterGraph(
  params: readonly unknown[],
  errors: RawParameterErrors
): unknown[] {
  const graph = analyzeRawParameterGraph(params, errors);
  const copies = new WeakMap<object, object>();
  const copiedDates = new WeakMap<object, Date>();

  for (const node of graph.n) {
    const copy: object = node.a ? [] : {};
    if (node.pr === null) Object.setPrototypeOf(copy, null);
    copies.set(node.s, copy);
  }

  const copiedValue = (value: unknown): unknown => {
    if (!isObj(value)) return value;
    const time = graph.d.get(value);
    if (time !== undefined) {
      let copy = copiedDates.get(value);
      if (!copy) copiedDates.set(value, (copy = new Date(time)));
      return copy;
    }
    return copies.get(value) ?? value;
  };

  for (const node of graph.n) {
    const copy = copies.get(node.s);
    if (!copy) continue;
    for (const [key, descriptor] of node.p) {
      if (node.a && key === "length") continue;
      Object.defineProperty(
        copy,
        key,
        "value" in descriptor && isVisibleKey(node.a, key, descriptor)
          ? { ...descriptor, value: copiedValue(descriptor.value) }
          : descriptor
      );
    }
    if (node.a) {
      const length = node.p.find((property) => property[0] === "length");
      if (length) Object.defineProperty(copy, "length", length[1]);
    }
  }

  const snapshot = new Array<unknown>(graph.r.length);
  for (let index = 0; index < graph.r.length; index++) {
    if (Object.hasOwn(graph.r, index)) {
      snapshot[index] = copiedValue(graph.r[index]);
    }
  }
  return snapshot;
}

function providerParamError(
  context: QueryExecutionContext,
  parameterIndex: number,
  kind: string
): QueryError {
  return new QueryError(
    `Operation "${context.operation ?? "statement"}" received ${kind} at parameter ${parameterIndex}.`,
    {
      code: VibORMErrorCode.INVALID_INPUT,
      meta: {
        parameterIndex,
        model: context.model,
        operation: context.operation,
        correlationId: context.correlationId,
      },
    }
  );
}

/**
 * Preserve the raw Date admission invariant after the last trusted statement
 * transform. Non-raw statements keep the old shallow-copy path: their typed
 * inputs were validated upstream, and statement transforms are trusted. Raw
 * Date leaves are revalidated and every admitted data-descriptor array or
 * ordinary JSON record is detached. Reflection does not invoke accessors,
 * iterators, or `toJSON`; a Proxy may run its reflection traps, so its captured
 * descriptor view is the stable provider value. Arrays with custom inherited
 * or accessor behavior are refused. Custom record and provider-native carriers
 * remain opaque and are not traversed.
 */
export function snapshotProviderParameters(
  params: readonly unknown[],
  context: QueryExecutionContext
): unknown[] {
  if (context.model !== "$raw") return [...params];
  return snapshotRawParameterGraph(params, {
    invalidDate: (i) => providerParamError(context, i, "invalid Date"),
    unsupportedArray: (i) =>
      providerParamError(context, i, "unsupported raw array"),
  });
}
