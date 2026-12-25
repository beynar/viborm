import { wrapObjectSchema } from "@validation/primitives/helpers";
import type {
  ObjectOptions,
  ObjectSchema,
} from "@validation/primitives/object";
import { frozenFail } from "@validation/primitives/result";
import { isRecord } from "@validation/value-guards";

const SELECT_INCLUDE_EXCLUSIVITY_ERROR = /* @__PURE__ */ frozenFail(
  "Cannot use both select and include"
);

const hasSelectAndInclude = (value: unknown): boolean =>
  isRecord(value) && value.select !== undefined && value.include !== undefined;

export const rejectSelectInclude = <
  TEntries,
  TOpts extends ObjectOptions | undefined,
>(
  schema: ObjectSchema<TEntries, TOpts>
): ObjectSchema<TEntries, TOpts> => {
  const standard = schema["~standard"];
  return wrapObjectSchema(schema, (value) =>
    hasSelectAndInclude(value)
      ? SELECT_INCLUDE_EXCLUSIVITY_ERROR
      : standard.validate(value)
  );
};
