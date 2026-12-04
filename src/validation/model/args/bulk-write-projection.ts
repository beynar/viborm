import type { AnyModel } from "@schema/model";
import { fail, wrapObjectSchema } from "@validation/primitives/helpers";
import type {
  ObjectOptions,
  ObjectSchema,
} from "@validation/primitives/object";
import { isRecord } from "@validation/value-guards";

export const restrictToScalarProjection = <
  TEntries,
  TOpts extends ObjectOptions | undefined,
>(
  schema: ObjectSchema<TEntries, TOpts>,
  model: AnyModel,
  operation: string
): ObjectSchema<TEntries, TOpts> => {
  const relationKeys = new Set(Object.keys(model["~"].state.relations));
  const standard = schema["~standard"];

  const unsupported = (target: string) =>
    fail(
      `'${target}' is not supported on '${operation}': bulk writes project scalars only.`
    );

  return wrapObjectSchema(schema, (value) => {
    if (isRecord(value) && Object.hasOwn(value, "include")) {
      return unsupported("include");
    }
    const relationKey = findProjectedRelation(value, relationKeys);
    if (relationKey !== undefined) {
      return unsupported(`select.${relationKey}`);
    }
    return standard.validate(value);
  });
};

const findProjectedRelation = (
  value: unknown,
  relationKeys: ReadonlySet<string>
): string | undefined => {
  if (!isRecord(value)) return undefined;
  const select = value.select;
  if (!isRecord(select)) return undefined;
  for (const key of Object.keys(select)) {
    if (select[key] === undefined) continue;
    if (key === "_count" || key === "_aggregate" || relationKeys.has(key))
      return key;
  }
  return undefined;
};
