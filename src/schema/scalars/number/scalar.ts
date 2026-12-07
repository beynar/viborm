import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { NumberSchema } from "@validation/primitives/number";
import v from "@validation/primitives/v";
import type { ComputeInput, ComputeOutput } from "@validation/types";
import {
  createDefaultState,
  type DefaultValueInput,
  keyedScalarChain,
  rebaseOpts,
  type GeneratedExpressionInput,
  type GeneratedOptions,
  type OmitMode,
  type ScalarState,
  type UpdateState,
} from "../common";
import { admitNativeType } from "../native-catalog";
import type {
  ExactNativeTypeMap,
  NativeDialect,
  NativeTypeArgument,
  NativeTypeDeclaration,
} from "../native-types";

const numberBase = /*#__PURE__*/ v.number();

export class NumberScalar<
  State extends ScalarState<"number">,
> extends keyedScalarChain<State> {
  private declare readonly state: State;
  declare readonly nullable: () => NumberScalar<
    UpdateState<
      State,
      {
        readonly nullable: true;
        readonly hasDefault: true;
        readonly default: State["hasDefault"] extends true
          ? State["default"]
          : null;
        readonly optional: true;
        readonly base: NumberSchema<
          ComputeInput<
            number,
            {
              nullable: true;
              array: State["array"];
              schema: State["schema"];
            }
          >,
          ComputeOutput<
            number,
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
  declare readonly array: () => NumberScalar<
    UpdateState<
      State,
      {
        readonly array: true;
        readonly base: NumberSchema<
          ComputeInput<
            number,
            {
              nullable: State["nullable"];
              array: true;
              schema: State["schema"];
            }
          >,
          ComputeOutput<
            number,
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
  declare readonly id: () => NumberScalar<
    UpdateState<
      State,
      {
        readonly isId: true;
        readonly isUnique: true;
      }
    >
  >;
  declare readonly unique: () => NumberScalar<
    UpdateState<
      State,
      {
        readonly isUnique: true;
      }
    >
  >;
  declare readonly default: <V extends DefaultValueInput<State>>(
    value: V
  ) => NumberScalar<
    UpdateState<
      State,
      {
        readonly hasDefault: true;
        readonly default: V;
        readonly optional: true;
      }
    >
  >;
  declare readonly schema: <S extends StandardSchemaV1<number>>(
    schema: S
  ) => NumberScalar<
    UpdateState<
      State,
      {
        readonly schema: S;
        readonly base: NumberSchema<
          ComputeInput<
            number,
            {
              nullable: State["nullable"];
              array: State["array"];
              schema: S;
            }
          >,
          ComputeOutput<
            number,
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
  declare readonly map: (columnName: string) => NumberScalar<
    UpdateState<
      State,
      {
        readonly columnName: string;
      }
    >
  >;
  declare readonly omit: <const M extends OmitMode>(
    mode: M
  ) => NumberScalar<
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
  ) => NumberScalar<
    UpdateState<
      State,
      {
        readonly generated: true;
        readonly hasDefault: false;
        readonly default: undefined;
      }
    >
  >;
  declare readonly ["~"]: {
    state: State;
    nativeType: NativeTypeDeclaration | undefined;
  };

  protected rebase(state: State) {
    return v.number(rebaseOpts(state));
  }
}

export const number = <
  Db extends NativeDialect = never,
  const Given extends ExactNativeTypeMap<Given> = never,
>(
  nativeType?: NativeTypeArgument<Db, Given>
) =>
  new NumberScalar(
    createDefaultState("number", numberBase),
    admitNativeType("s.number", nativeType)
  );
