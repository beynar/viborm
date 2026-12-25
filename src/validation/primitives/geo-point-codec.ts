import type { ValidationIssue, ValidationResult } from "../types";
import {
  canonicalCoordinate,
  canonicalGeoPoint,
  coordinateProblem,
} from "./geo-point-core";
import type { GeoPoint } from "./geo-values";
import { collectingAllIssues, createSchema, fail } from "./helpers";
import { ok } from "./result";

export type { GeoPoint } from "./geo-values";

/** One coordinate on its own, as a bound states it. */
const geoCoordinate = (key: keyof GeoPoint) =>
  createSchema<number, number>("number", (value) => {
    const problem = coordinateProblem(key, value);
    return problem === undefined
      ? ok(canonicalCoordinate(value as number))
      : fail(problem);
  });

export const geoLongitude = geoCoordinate("longitude");
export const geoLatitude = geoCoordinate("latitude");

/** Validate the one public GeoPoint representation into a fresh record. */
export function validateGeoPoint(value: unknown): ValidationResult<GeoPoint> {
  const issues: ValidationIssue[] = [];
  const point = canonicalGeoPoint(value, (message, key) => {
    issues.push(key === undefined ? { message } : { message, path: [key] });
    return collectingAllIssues();
  });
  return point ? ok(point) : { issues };
}
