/**
 * The one reading of a GeoPoint record: exactly `longitude` and `latitude`,
 * each finite and in range, spelled canonically.
 *
 * It states what is wrong and leaves raising it to the caller: the schema
 * language collects issues (`geo-point-codec.ts`), the row decoder refuses a
 * provider's value.
 */
import {
  GEO_LATITUDE_MAX,
  GEO_LATITUDE_MIN,
  GEO_LONGITUDE_MAX,
  GEO_LONGITUDE_MIN,
  GEO_POINT_KEYS,
  type GeoPoint,
} from "./geo-values";

const COORDINATES = {
  longitude: {
    label: "Longitude",
    low: GEO_LONGITUDE_MIN,
    high: GEO_LONGITUDE_MAX,
  },
  latitude: {
    label: "Latitude",
    low: GEO_LATITUDE_MIN,
    high: GEO_LATITUDE_MAX,
  },
};

/** Why `value` is no such coordinate, or `undefined` when it is one. */
export function coordinateProblem(
  key: keyof GeoPoint,
  value: unknown
): string | undefined {
  if (!Number.isFinite(value)) return "Expected finite number";
  const { label, low, high } = COORDINATES[key];
  return (value as number) < low || (value as number) > high
    ? `${label} must be between ${low} and ${high}`
    : undefined;
}

/** -0 is 0: no value VibORM returns has a negative zero. */
export const canonicalCoordinate = (value: number): number =>
  value === 0 ? 0 : value;

/**
 * `value` as a fresh canonical point, each coordinate read once, or
 * `undefined` once `refuse` has heard why. It is told of the first problem,
 * and of the next ones for as long as it answers `true`.
 */
export function canonicalGeoPoint(
  value: unknown,
  refuse: (message: string, key?: string) => boolean
): GeoPoint | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    refuse("Expected object");
    return undefined;
  }
  const point: GeoPoint = { longitude: 0, latitude: 0 };
  let admitted = true;
  for (const key in value) {
    if (key === "longitude" || key === "latitude") continue;
    admitted = false;
    if (!refuse(`Unknown key: ${key}`, key)) return undefined;
  }
  for (const key of GEO_POINT_KEYS) {
    const coordinate = (value as Record<string, unknown>)[key];
    const problem =
      coordinate === undefined
        ? `Missing required field: ${key}`
        : coordinateProblem(key, coordinate);
    if (problem === undefined) {
      point[key] = canonicalCoordinate(coordinate as number);
      continue;
    }
    admitted = false;
    if (!refuse(problem, key)) return undefined;
  }
  // -180 and +180 are one meridian. The SQLite CHECK
  // (adapters/databases/sqlite/storage/geo-point.ts) refuses -180, and the
  // coordinate predicates in adapters/shared/geo-point.ts assume +180.
  if (point.longitude === GEO_LONGITUDE_MIN)
    point.longitude = GEO_LONGITUDE_MAX;
  return admitted ? point : undefined;
}
