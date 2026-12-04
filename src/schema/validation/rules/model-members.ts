import type { Model } from "../../model";
import { stateOf } from "../../record";
import type { AnyRelation } from "../../relation";
import type { Scalar } from "../../scalars/base";

export function getRelationValues(model: Model<any>): AnyRelation[] {
  return Object.values(stateOf(model).relations) as AnyRelation[];
}

export function getScalars(model: Model<any>): [string, Scalar][] {
  return Object.entries(stateOf(model).scalars) as [string, Scalar][];
}
