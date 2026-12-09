import { FeatureNotSupportedError } from "@errors";
import { v } from "@validation";
import { toJsonSchema } from "@validation/json-schema";
import { timeStepUnsupported } from "@validation/model/args/time-step";
import { normalizeBinaryValue } from "@validation/primitives/binary-shapes";
import { decodeProviderTimestamp } from "@validation/primitives/datetime-physical-codec";
import { nonNullable } from "@validation/primitives/non-nullable";
import { noOperandExpression } from "@validation/primitives/operand";
import { pipe, transform } from "@validation/primitives/pipe";
import { isArrayBuffer, isPlainPrototype } from "@validation/value-guards";
import { describe, expect, it, vi } from "vitest";

describe("value-guards edge contracts", () => {
  it("classifies ArrayBuffer and rejects non-ArrayBuffer values", () => {
    expect(isArrayBuffer(null)).toBe(false);
    expect(isArrayBuffer(42)).toBe(false);
    expect(isArrayBuffer({})).toBe(false);
    expect(isArrayBuffer(Object.create(null))).toBe(false);
    expect(isArrayBuffer([])).toBe(false);
    expect(isArrayBuffer(new Uint8Array(2))).toBe(false);
    expect(isArrayBuffer(new Date())).toBe(false);
    expect(isArrayBuffer(new ArrayBuffer(4))).toBe(true);
  });

  it("classifies plain and foreign-realm prototypes defensively", () => {
    const throwingGetProto = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error("denied");
        },
      }
    );
    expect(isPlainPrototype(throwingGetProto)).toBe(false);

    const nullProtoWithKeys = Object.create(null);
    nullProtoWithKeys.extra = 1;
    expect(isPlainPrototype(Object.create(nullProtoWithKeys))).toBe(false);

    const emptyNullProto = Object.create(null);
    expect(isPlainPrototype(Object.create(emptyNullProto))).toBe(false);

    const foreignLike = Object.create(null);
    function ForeignObject() {
      /* empty */
    }
    ForeignObject.prototype = foreignLike;
    Object.defineProperty(foreignLike, "constructor", {
      value: ForeignObject,
      enumerable: false,
      configurable: true,
    });
    expect(isPlainPrototype(Object.create(foreignLike))).toBe(true);

    const wrongCtor = Object.create(null);
    Object.defineProperty(wrongCtor, "constructor", {
      value: 123,
      enumerable: false,
    });
    expect(isPlainPrototype(Object.create(wrongCtor))).toBe(false);

    const throwingOwnKeys = new Proxy(Object.create(null), {
      ownKeys() {
        throw new Error("ownKeys boom");
      },
    });
    expect(isPlainPrototype(Object.create(throwingOwnKeys))).toBe(false);
  });
});

describe("validation primitive and codec edge contracts", () => {
  it("converts nonNullable over multi-branch anyOf and OpenAPI 3.0 nullable", () => {
    const multi = nonNullable(
      v.union([v.string(), v.number(), v.boolean()]),
      "must not be null"
    );
    const multiJson = toJsonSchema(multi);
    expect(multiJson.anyOf).toHaveLength(3);

    const openApi = toJsonSchema(
      nonNullable(v.nullable(v.string()), "must not be null"),
      "openapi-3.0"
    );
    expect(openApi).toMatchObject({ type: "string" });
    expect("nullable" in openApi).toBe(false);
  });

  it("ignores a non-Uint8Array globalThis.Buffer prototype when loading blob", async () => {
    const orig = Object.getOwnPropertyDescriptor(globalThis, "Buffer");
    vi.resetModules();
    function FakeBuffer() {
      /* not a Uint8Array subclass */
    }
    Object.defineProperty(globalThis, "Buffer", {
      value: FakeBuffer,
      configurable: true,
      writable: true,
    });
    try {
      const mod = await import("@validation/primitives/blob");
      const res = mod.blob()["~standard"].validate(new Uint8Array([1, 2]));
      expect("value" in res).toBe(true);
    } finally {
      if (orig) Object.defineProperty(globalThis, "Buffer", orig);
      vi.resetModules();
    }
  });

  it("accepts non-Uint8Array ArrayBufferView in normalizeBinaryValue", () => {
    const view = new Int16Array([1, 2]);
    const res = normalizeBinaryValue(view);
    expect("bytes" in res && res.bytes instanceof Uint8Array).toBe(true);
  });

  it("handles malformed fractional/tz and fallback regex timestamps", () => {
    expect(decodeProviderTimestamp("2024-01-15T10:30:00.Z")).toBeUndefined();
    expect(
      decodeProviderTimestamp("2024-01-15T10:30:00.1234567Z")
    ).toBeUndefined();
    expect(decodeProviderTimestamp("2024-01-15T10:30:00+1")).toBeUndefined();
    expect(decodeProviderTimestamp("2024-01-15T10:30:00+02:5")).toBeUndefined();
    // Negative timezone offset on German fallback timestamp
    const german = decodeProviderTimestamp("15.01.2024 10:30:00 -02:00");
    expect(german).toBeInstanceOf(Date);
    expect(german?.toISOString()).toBe("2024-01-15T12:30:00.000Z");
    // Postgres-style timestamp with unrecognized 3-letter month
    expect(decodeProviderTimestamp("Mon Xyz 15 10:30:00 2024")).toBeUndefined();
    expect(decodeProviderTimestamp("Mon anF 15 10:30:00 2024")).toBeUndefined();
  });

  it("safely handles Object.prototype keys and non-strict object schemas", () => {
    const protoKeySchema = v.object(
      { toString: v.string() },
      { partial: false }
    );
    const missing = protoKeySchema["~standard"].validate({});
    expect("issues" in missing ? missing.issues?.length : 0).toBeGreaterThan(0);
    const present = protoKeySchema["~standard"].validate({ toString: "ok" });
    expect("value" in present && present.value).toEqual({ toString: "ok" });

    const loose = v.object(
      { a: v.string() },
      { strict: false, atLeast: ["a"] }
    );
    const looseRes = loose["~standard"].validate({ a: "hi", extra: 1 });
    expect("value" in looseRes && looseRes.value).toEqual({ a: "hi" });

    const dropsUndefined = v.object({
      a: pipe(
        v.string(),
        transform(() => undefined)
      ),
    });
    const droppedRes = dropsUndefined["~standard"].validate({ a: "hi" });
    expect("value" in droppedRes && droppedRes.value).toEqual({});
  });

  it("handles self-referential objects in operand scanning", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const guarded = noOperandExpression(v.json(), "'test'");
    const res = guarded["~standard"].validate(cyclic);
    expect("issues" in res).toBe(true);
  });

  it("exposes timeStepUnsupported as FeatureNotSupportedError", () => {
    const err = timeStepUnsupported();
    expect(err).toBeInstanceOf(FeatureNotSupportedError);
    expect(err.message).toContain("Time-step groupBy is PostgreSQL-only");
  });
});
