/**
 * Schema to JSON Schema converters.
 * Handles conversion of VibORM schemas to JSON Schema format.
 */

import { ValidationError } from "@errors";
import { BIGINT_TEXT_PATTERN } from "../primitives/bigint";
import type { DecimalSchema } from "../primitives/decimal";
import type { DecimalDescriptor } from "../primitives/decimal-codec";
import {
  GEO_BOUNDS_KEYS,
  GEO_LATITUDE_MAX,
  GEO_LATITUDE_MIN,
  GEO_LONGITUDE_MAX,
  GEO_LONGITUDE_MIN,
  GEO_POINT_KEYS,
  GEO_POLYGON_MIN_RING_POINTS,
} from "../primitives/geo-values";
import { type IdDomain, idDomainPattern } from "../primitives/id-codec";
import type { ExactlyOneSchema } from "../scalars/decimal";
import type { VibSchema } from "../types";
import { isFunction, isRecord, isString } from "../value-guards";
import type {
  ConversionContext,
  ConversionFrame,
  JsonSchema,
  JsonSchemaTarget,
} from "./types";
import { createContext, SUPPORTED_TARGETS } from "./types";

// =============================================================================
// Helper Functions
// =============================================================================

/**
 * Wrapper schema types that should be traversed to find inner schemas.
 */
const WRAPPER_TYPES = new Set([
  "array",
  "nullable",
  "nonNullable",
  "optional",
  "lazyRef",
]);
const DECIMAL_INPUT_PATTERN = "^[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)$";
const DECIMAL_OUTPUT_PATTERN =
  "^(?:0|-?(?:[1-9]\\d*(?:\\.\\d*[1-9])?|0\\.\\d*[1-9]))$";

/**
 * The input literal grammar restricted to a declared domain: at most
 * `precision - scale` significant integer digits and at most `scale`
 * significant fractional digits, any leading and trailing zeros aside.
 */
function decimalDomainPattern({ precision, scale }: DecimalDescriptor): string {
  const integer = precision - scale;
  const whole = integer === 0 ? "0+" : `(?:0+|0*[1-9]\\d{0,${integer - 1}})`;
  const fraction = `\\d{0,${scale}}0*`;
  const bareFraction = scale === 0 ? "0+" : `\\d{1,${scale}}0*`;
  return `^[+-]?(?:${whole}(?:\\.${fraction})?|\\.${bareFraction})$`;
}

function closedObject(
  properties: Record<string, JsonSchema>,
  required: string[]
): JsonSchema {
  return {
    type: "object",
    properties,
    required,
    additionalProperties: false,
  };
}

function numRange(minimum: number, maximum: number): JsonSchema {
  return { type: "number", minimum, maximum };
}

function wrapNullable(body: JsonSchema, target: JsonSchemaTarget): JsonSchema {
  return target === "openapi-3.0"
    ? { ...body, nullable: true }
    : { anyOf: [body, { type: "null" }] };
}

function geoPointJsonSchema(): JsonSchema {
  return closedObject(
    {
      [GEO_POINT_KEYS[0]]: numRange(GEO_LONGITUDE_MIN, GEO_LONGITUDE_MAX),
      [GEO_POINT_KEYS[1]]: numRange(GEO_LATITUDE_MIN, GEO_LATITUDE_MAX),
    },
    [...GEO_POINT_KEYS]
  );
}

type ConvertibleExactOneSchema = ExactlyOneSchema<
  Record<
    string,
    VibSchema<unknown, unknown> | (() => VibSchema<unknown, unknown>)
  >
>;

type ConvertibleDecimalSchema = DecimalSchema<unknown, unknown> & {
  readonly options:
    | (NonNullable<DecimalSchema["options"]> & {
        readonly array?: boolean | undefined;
        readonly nullable?: boolean | undefined;
      })
    | undefined;
};

/**
 * Traverse through wrapper schemas to find the innermost schema.
 * Wrappers include: array, nullable, optional
 */
function getInnerSchema(schema: any): any {
  let current = schema;
  while (current && WRAPPER_TYPES.has(current.type)) {
    // array uses 'item', others use 'wrapped'
    current = current.item ?? current.wrapped;
  }
  return current;
}

/**
 * The `$ref` value for an open frame something has just referred back to,
 * allocating it on first use.
 *
 * A cycle back to the document ROOT is the whole document, so it is spelled
 * `#` and hoists nothing. Anything else gets a `$defs` entry: a schema that
 * declares a name keeps it, an anonymous one — every recursive scalar filter,
 * whose `not` arm points back at the filter object itself — gets a generated
 * one. The key is reserved immediately so a second, concurrently-open frame
 * cannot claim it; the placeholder is overwritten with the real body when the
 * frame completes.
 */
function framePointer(
  frame: ConversionFrame,
  context: ConversionContext
): string {
  if (frame.pointer !== null) return frame.pointer;
  if (frame.schema === context.rootSchema) return (frame.pointer = "#");
  const declared = (frame.schema as { options?: { name?: string } }).options
    ?.name;
  let name = declared || undefined;
  while (!name || name in context.definitions)
    name = `Recursive${++context.refCount}`;
  frame.name = name;
  context.definitions[name] = {};
  return (frame.pointer = `#/$defs/${name}`);
}

// =============================================================================
// Main Converter
// =============================================================================

/**
 * Converts a VibORM schema to JSON Schema format.
 *
 * Cycle-aware: a schema graph may point back at itself (a scalar filter's
 * `not` arm is the filter itself, a model's `where` comes back round through
 * `AND`/`OR`/`NOT`). JSON Schema expresses that with `$ref`, so a schema
 * reached again while its own conversion is still open emits a reference —
 * `#` when it is the document root, otherwise a `$defs` entry holding its
 * body. A schema nothing points back at is unaffected: it is still inlined,
 * byte for byte as before.
 *
 * @param schema - The VibORM schema to convert
 * @param context - The conversion context for tracking references
 * @param skipRef - Whether to skip reference lookup (for inline conversion)
 * @returns The converted JSON Schema
 */
export function convertSchema(
  schema: VibSchema<unknown, unknown>,
  context: ConversionContext,
  skipRef = false
): JsonSchema {
  if (!skipRef) {
    // Check for existing reference (circular schema support)
    const existingRef = context.referenceMap.get(schema);
    if (existingRef) {
      return { $ref: `#/$defs/${existingRef}` };
    }

    // Reached a schema that is still being converted further up the stack:
    // the graph is cyclic. Close it with a $ref rather than recursing forever.
    const openFrame = context.activeFrames.get(schema);
    if (openFrame) {
      return { $ref: framePointer(openFrame, context) };
    }
  }

  const shadowed = context.activeFrames.get(schema);
  const frame: ConversionFrame = { schema, pointer: null, name: null };
  context.activeFrames.set(schema, frame);

  let body: JsonSchema;
  try {
    body = convertSchemaBody(schema, context);
    if ("options" in schema && isRecord(schema.options)) {
      if (schema.options.array === true) body = { type: "array", items: body };
      if (schema.options.nullable === true)
        body = wrapNullable(body, context.target);
    }
  } finally {
    if (shadowed) {
      context.activeFrames.set(schema, shadowed);
    } else {
      context.activeFrames.delete(schema);
    }
  }

  if (frame.name === null) {
    // Either nothing pointed back at this schema, or it IS the document root
    // and the back-references already say `#`. Either way it stays inline.
    return body;
  }

  context.definitions[frame.name] = body;
  // Later occurrences of the same schema reuse the definition instead of
  // re-emitting the body.
  context.referenceMap.set(schema, frame.name);
  return { $ref: frame.pointer as string };
}

const STATIC_SCHEMAS: Record<string, JsonSchema> = Object.assign(
  Object.create(null),
  {
    boolean: { type: "boolean" },
    bigint: { type: "string", pattern: BIGINT_TEXT_PATTERN },
    date: { type: "string", format: "date-time" },
    iso_timestamp: { type: "string", format: "date-time" },
    iso_date: { type: "string", format: "date" },
    iso_time: { type: "string", format: "time" },
    json: {},
    refused: { not: {} },
    blob: { type: "string", contentEncoding: "base64" },
  }
);

const PASSTHROUGH_WRAPPERS = new Set(
  "optional,transform,field_ref_or,comparison_operand,value_node_or,lazyRef,no_field_ref,written_depth,json_null_or,json_write".split(
    ","
  )
);

const SCHEMA_URIS: Record<string, string> = {
  "draft-2020-12": "https://json-schema.org/draft/2020-12/schema",
  "draft-07": "http://json-schema.org/draft-07/schema#",
};

/**
 * The per-type conversion itself. Never call this directly — {@link convertSchema}
 * wraps it with the cycle bookkeeping every recursive schema depends on.
 */
function convertSchemaBody(
  schema: VibSchema<unknown, unknown>,
  context: ConversionContext
): JsonSchema {
  const conv = (s: VibSchema<unknown, unknown>, skip?: boolean) =>
    convertSchema(s, context, skip);
  const schemaType = schema.type;

  if (schemaType === "decimal") {
    const domain = (schema as ConvertibleDecimalSchema).options?.decimal;
    return {
      ...(domain && {
        description: `Exact decimal (${domain.precision},${domain.scale})`,
      }),
      type: "string",
      pattern:
        context.direction === "output"
          ? DECIMAL_OUTPUT_PATTERN
          : domain
            ? decimalDomainPattern(domain)
            : DECIMAL_INPUT_PATTERN,
    };
  }

  if (schemaType === "exact_one") {
    const arms: JsonSchema[] = [];
    for (const [key, entry] of Object.entries(
      (schema as ConvertibleExactOneSchema).entries
    )) {
      const entrySchema = isFunction<() => VibSchema<unknown, unknown>>(entry)
        ? entry()
        : entry;
      if (entrySchema.type !== "refused")
        arms.push(closedObject({ [key]: conv(entrySchema) }, [key]));
    }
    return { oneOf: arms };
  }

  const staticSchema = STATIC_SCHEMAS[schemaType];
  if (staticSchema) return { ...staticSchema };
  if (PASSTHROUGH_WRAPPERS.has(schemaType))
    return conv((schema as any).wrapped as VibSchema<unknown, unknown>);

  switch (schemaType) {
    case "string": {
      const idDomain = (schema as { options?: { idDomain?: IdDomain } }).options
        ?.idDomain;
      return idDomain
        ? { type: "string", pattern: idDomainPattern(idDomain) }
        : { type: "string" };
    }

    case "number":
    case "integer": {
      const result: JsonSchema = { type: schemaType };
      if ("minimum" in schema && typeof schema.minimum === "number")
        result.minimum = schema.minimum;
      if ("maximum" in schema && typeof schema.maximum === "number")
        result.maximum = schema.maximum;
      return result;
    }

    case "literal": {
      const value = (schema as any).value;
      return context.target === "openapi-3.0"
        ? { enum: [value] }
        : { const: value };
    }

    case "enum":
      return { enum: (schema as any).values };

    case "nullable":
      return wrapNullable(conv((schema as any).wrapped), context.target);

    case "nonNullable": {
      const converted = conv((schema as any).wrapped);
      if (Array.isArray(converted.anyOf)) {
        const kept = converted.anyOf.filter(
          (branch: JsonSchema) => branch.type !== "null"
        );
        return kept.length === 1 ? kept[0]! : { ...converted, anyOf: kept };
      }
      if (converted.nullable === true) {
        const { nullable: _nullable, ...rest } = converted;
        return rest;
      }
      return converted;
    }

    case "array":
      return { type: "array", items: conv((schema as any).item) };

    case "object": {
      const entries = (schema as any).entries as Record<string, unknown>;
      const options = (schema as any).options as
        | { partial?: boolean; strict?: boolean; atLeast?: readonly string[] }
        | undefined;
      const partial = options?.partial ?? true;
      const strict = options?.strict ?? true;
      const properties: Record<string, JsonSchema> = {};
      const required: string[] = [];

      for (const key in entries) {
        const entry = entries[key];
        const entrySchema = isFunction(entry)
          ? (entry as () => VibSchema<unknown, unknown>)()
          : (entry as VibSchema<unknown, unknown>);
        const inner = getInnerSchema(entrySchema);
        const name = inner?.options?.name;
        if (name && isString(name) && !context.referenceMap.has(inner)) {
          context.referenceMap.set(inner, name);
          context.definitions[name] = conv(inner, true);
        }
        properties[key] = conv(entrySchema);
        const acceptsUndefined =
          (entrySchema as any).type === "optional" ||
          (entrySchema as { acceptsUndefined?: boolean }).acceptsUndefined ===
            true;
        const entryOpts = (entrySchema as { options?: unknown }).options;
        const outputDefault =
          context.direction === "output" &&
          isRecord(entryOpts) &&
          entryOpts.default !== undefined;
        if (
          (!partial || options?.atLeast?.includes(key)) &&
          (outputDefault || !acceptsUndefined)
        )
          required.push(key);
      }
      return {
        type: "object",
        properties,
        required: required.length ? required : undefined,
        ...(strict && { additionalProperties: false }),
      };
    }

    case "record":
      return {
        type: "object",
        additionalProperties: conv((schema as any).value),
      };

    case "union":
      return {
        anyOf: ((schema as any).options as VibSchema<unknown, unknown>[]).map(
          (opt) => conv(opt)
        ),
      };

    case "vector": {
      const dimensions = (schema as any).dimensions as number | undefined;
      return {
        type: "array",
        items: { type: "number" },
        ...(dimensions !== undefined && {
          minItems: dimensions,
          maxItems: dimensions,
        }),
      };
    }

    case "point":
      return geoPointJsonSchema();

    case "geo_area": {
      const latitude = numRange(GEO_LATITUDE_MIN, GEO_LATITUDE_MAX);
      const longitude = numRange(GEO_LONGITUDE_MIN, GEO_LONGITUDE_MAX);
      const bounds = closedObject(
        {
          [GEO_BOUNDS_KEYS[0]]: latitude,
          [GEO_BOUNDS_KEYS[1]]: longitude,
          [GEO_BOUNDS_KEYS[2]]: latitude,
          [GEO_BOUNDS_KEYS[3]]: longitude,
        },
        [...GEO_BOUNDS_KEYS]
      );
      const ring: JsonSchema = {
        type: "array",
        items: geoPointJsonSchema(),
        minItems: GEO_POLYGON_MIN_RING_POINTS,
      };
      return {
        oneOf: [
          closedObject({ bounds }, ["bounds"]),
          closedObject(
            {
              polygon: closedObject(
                { outer: ring, holes: { type: "array", items: ring } },
                ["outer"]
              ),
            },
            ["polygon"]
          ),
        ],
      };
    }

    case "polymorphic_only": {
      const { wrapped } = schema as VibSchema<unknown, unknown> & {
        wrapped: VibSchema<unknown, unknown>;
      };
      return { ...conv(wrapped), uniqueItems: true };
    }

    case "pipe":
      return conv((schema as any).schema as VibSchema<unknown, unknown>);

    default:
      throw new ValidationError({ kind: "json-schema", schemaType }, [
        { path: "type", message: `Unsupported type "${schemaType}"` },
      ]);
  }
}

export function toJsonSchema(
  schema: VibSchema<unknown, unknown>,
  target: JsonSchemaTarget = "draft-07"
): JsonSchema {
  return toJsonSchemaForDirection(schema, target, "input");
}

export function toJsonSchemaForDirection(
  schema: VibSchema<unknown, unknown>,
  target: JsonSchemaTarget,
  direction: "input" | "output"
): JsonSchema {
  if (!SUPPORTED_TARGETS.includes(target))
    throw new ValidationError({ kind: "json-schema", target }, [
      { path: "target", message: `Unsupported target: ${target}` },
    ]);
  const context = createContext(target, schema, direction);
  const jsonSchema = convertSchema(schema as any, context);
  const schemaUri = SCHEMA_URIS[target];
  if (schemaUri) jsonSchema.$schema = schemaUri;
  if (Object.keys(context.definitions).length > 0)
    jsonSchema.$defs = context.definitions;
  return jsonSchema;
}
