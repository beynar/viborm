// DateTime Scalar
// The modifiers every scalar shares are implemented once, in the chain this
// class extends; the class types them for this scalar's own state

import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { IsoTimestampSchema } from "@validation/primitives/iso";
import v from "@validation/primitives/v";
import type { ComputeInput, ComputeOutput } from "@validation/types";
import {
  createDefaultState,
  type DefaultValueInput,
  type GeneratorDefaultBrand,
  rebaseOpts,
  type GeneratedExpressionInput,
  type GeneratedOptions,
  type OmitMode,
  type ScalarState,
  type UpdateState,
  updateState,
} from "../common";
import { admitNativeType } from "../native-catalog";
import type {
  ExactNativeTypeMap,
  NativeDialect,
  NativeTypeArgument,
  NativeTypeDeclaration,
} from "../native-types";
import { temporalScalarChain } from "./chain";

const datetimeBase = /*#__PURE__*/ v.isoTimestamp();

export class DateTimeScalar<
  State extends ScalarState<"datetime">,
> extends temporalScalarChain<State> {
  private declare readonly state: State;
  private declare readonly _nativeType: NativeTypeDeclaration | undefined;
  declare readonly nullable: () => DateTimeScalar<
    UpdateState<
      State,
      {
        readonly nullable: true;
        readonly hasDefault: true;
        readonly default: State["hasDefault"] extends true
          ? State["default"]
          : null;
        readonly optional: true;
        readonly base: IsoTimestampSchema<
          ComputeInput<
            string | Date,
            {
              nullable: true;
              array: State["array"];
              schema: State["schema"];
            }
          >,
          ComputeOutput<
            string,
            {
              nullable: true;
              array: State["array"];
              schema: State["schema"];
            }
          >
        >;
      }
    >
  >;
  declare readonly array: () => DateTimeScalar<
    UpdateState<
      State,
      {
        readonly array: true;
        readonly base: IsoTimestampSchema<
          ComputeInput<
            string | Date,
            {
              nullable: State["nullable"];
              array: true;
              schema: State["schema"];
            }
          >,
          ComputeOutput<
            string,
            {
              nullable: State["nullable"];
              array: true;
              schema: State["schema"];
            }
          >
        >;
      }
    >
  >;
  declare readonly id: () => DateTimeScalar<
    UpdateState<
      State,
      {
        readonly isId: true;
        readonly isUnique: true;
      }
    >
  >;
  declare readonly unique: () => DateTimeScalar<
    UpdateState<
      State,
      {
        readonly isUnique: true;
      }
    >
  >;
  declare readonly schema: <S extends StandardSchemaV1<string>>(
    schema: S
  ) => DateTimeScalar<
    UpdateState<
      State,
      {
        readonly schema: S;
        readonly base: IsoTimestampSchema<
          ComputeInput<
            string | Date,
            {
              nullable: State["nullable"];
              array: State["array"];
              schema: S;
            }
          >,
          ComputeOutput<
            string,
            {
              nullable: State["nullable"];
              array: State["array"];
              schema: S;
            }
          >
        >;
      }
    >
  >;
  declare readonly default: <V extends DefaultValueInput<State>>(
    value: V
  ) => DateTimeScalar<
    UpdateState<
      State,
      {
        readonly hasDefault: true;
        readonly default: V;
        readonly optional: true;
      }
    >
  >;
  declare readonly map: (columnName: string) => DateTimeScalar<
    UpdateState<
      State,
      {
        readonly columnName: string;
      }
    >
  >;
  declare readonly omit: <const M extends OmitMode>(
    mode: M
  ) => DateTimeScalar<
    UpdateState<
      State,
      {
        readonly omit: M;
      }
    >
  >;
  declare readonly generated: (
    expression: GeneratedExpressionInput,
    options?: GeneratedOptions
  ) => DateTimeScalar<
    UpdateState<
      State,
      {
        readonly generated: true;
        readonly hasDefault: false;
        readonly default: undefined;
      }
    >
  >;
  declare readonly now: () => DateTimeScalar<
    UpdateState<
      State,
      {
        readonly hasDefault: true;
        readonly autoGenerate: {
          readonly kind: "now";
        };
        readonly default: (() => string) & GeneratorDefaultBrand;
        readonly optional: true;
      }
    >
  >;
  declare readonly updatedAt: () => DateTimeScalar<
    UpdateState<
      State,
      {
        readonly hasDefault: true;
        readonly autoGenerate: {
          readonly kind: "updatedAt";
        };
        readonly default: (() => string) & GeneratorDefaultBrand;
        readonly optional: true;
      }
    >
  >;
  declare readonly ["~"]: {
    state: State;
    nativeType: NativeTypeDeclaration | undefined;
  };

  protected rebase(state: State) {
    return v.isoTimestamp(rebaseOpts(state));
  }

  withoutTimezone() {
    return new DateTimeScalar(
      updateState(this, { withTimezone: false }),
      this._nativeType
    );
  }
}

export const dateTime = <
  Db extends NativeDialect = never,
  const Given extends ExactNativeTypeMap<Given> = never,
>(
  nativeType?: NativeTypeArgument<Db, Given>
) =>
  new DateTimeScalar(
    { ...createDefaultState("datetime", datetimeBase), withTimezone: true },
    admitNativeType("s.dateTime", nativeType)
  );
