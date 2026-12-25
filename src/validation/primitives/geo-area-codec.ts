import type { ValidationResult, VibSchema } from "../types";
import { geoLatitude, geoLongitude, validateGeoPoint } from "./geo-point-codec";
import {
  GEO_POLYGON_MIN_RING_POINTS,
  type GeoArea,
  type GeoBounds,
  type GeoPoint,
  type GeoPolygon,
} from "./geo-values";
import { createSchema, fail, validateArray, validateSchema } from "./helpers";
import { object } from "./object";
import { optional } from "./optional";
import { ok } from "./result";

export type { GeoArea, GeoBounds, GeoPolygon } from "./geo-values";

const OUTWARD_BOUND_DEGREES = 1e-10;
const RADIANS = Math.PI / 180;

/** The fixed spherical Earth model shared by portable GeoPoint distance SQL. */
export const GEO_POINT_EARTH_RADIUS_METERS = 6_371_008.8;

/**
 * Construct the smallest conservative latitude/longitude rectangle around a
 * trusted spherical distance cap. The exact distance predicate remains the
 * membership owner; this rectangle is only an index-friendly superset.
 */
const fullBounds = (south = -90, north = 90): GeoBounds => ({
  south,
  west: -180,
  north,
  east: 180,
});

export function geoBoundsForDistance(
  { latitude, longitude }: GeoPoint,
  meters: number
): GeoBounds {
  if (meters <= 0) {
    return {
      south: latitude,
      west: longitude,
      north: latitude,
      east: longitude,
    };
  }

  const angularRadius = meters / GEO_POINT_EARTH_RADIUS_METERS;
  if (angularRadius >= Math.PI) return fullBounds();

  const latitudeDelta = angularRadius / RADIANS;
  const south = Math.max(-90, latitude - latitudeDelta - OUTWARD_BOUND_DEGREES);
  const north = Math.min(90, latitude + latitudeDelta + OUTWARD_BOUND_DEGREES);
  if (south === -90 || north === 90) return fullBounds(south, north);

  const longitudeDelta =
    Math.asin(
      Math.min(1, Math.sin(angularRadius) / Math.cos(latitude * RADIANS))
    ) /
      RADIANS +
    OUTWARD_BOUND_DEGREES;
  return {
    south,
    west: normalizeLongitude(longitude - longitudeDelta),
    north,
    east: normalizeLongitude(longitude + longitudeDelta),
  };
}

function normalizeLongitude(longitude: number): number {
  return ((((longitude + 180) % 360) + 360) % 360) - 180;
}

const boundsRecord = object(
  {
    south: geoLatitude,
    west: geoLongitude,
    north: geoLatitude,
    east: geoLongitude,
  },
  { partial: false }
);

export function validateGeoBounds(value: unknown): ValidationResult<GeoBounds> {
  const bounds = validateSchema(boundsRecord, value);
  if (bounds.issues) return bounds;
  if (bounds.value.south > bounds.value.north) {
    return fail("south > north", ["south"]);
  }
  return bounds;
}

const polyFail = (message: string, path?: PropertyKey[]) =>
  fail(`GeoPolygon ${message}`, path);

function validateRing(value: unknown): ValidationResult<GeoPoint[]> {
  const members = validateArray(value, ok);
  if (members.issues) return members;
  if (members.value.length < GEO_POLYGON_MIN_RING_POINTS) {
    return polyFail(`ring needs >= ${GEO_POLYGON_MIN_RING_POINTS} vertices`);
  }
  return validateArray(members.value, validateGeoPoint);
}

const polygonRecord = object(
  {
    outer: createSchema("array", validateRing),
    holes: optional(
      createSchema("array", (value) => validateArray(value, validateRing))
    ),
  },
  { partial: false }
);

/*
 * Polygon geometry, judged after the record walker admitted the shape.
 * VibORM reads an edge as the great-circle arc between its vertices, so
 * crossings, touches and containment are judged on the unit sphere, never on
 * straight longitude/latitude lines, and the polygon is the side of its outer
 * ring away from both poles.
 *
 * Refused as having no single meaning on that reading: a ring crossing,
 * touching or retracing itself, a ring of zero area, a hole not strictly
 * inside its outer ring, holes touching or overlapping.
 *
 * DOMAIN CHOICES, each made for the reason given, not a property every valid
 * polygon lacks. A new refusal needs a reason of this kind; "invalid
 * geometry" is not one.
 * - Resolution, TOLERANCE (1e-9 degrees): exact tests on float64 vectors need
 *   a margin for rounding, one for every ring size. Within it a point is on
 *   what it touches: rings closer than it touch and are refused, and an edge
 *   shorter than it is a repeated vertex.
 * - Near-antipodal edges, NEAREST_ANTIPODE (0.01 degrees): nearer to
 *   antipodal, one float64 step of a written coordinate turns the edge's
 *   great circle by more than a third of TOLERANCE, so the coordinates do not
 *   fix the edge; it is refused.
 * - Poles: a vertex within TOLERANCE of a pole has no longitude, and a ring
 *   winding around a pole or running over both has no side away from both;
 *   both are refused. An edge whose longitudes differ by exactly 180 degrees
 *   runs over the pole on its vertices' side, and is admitted.
 *
 * A valid polygon is not refused because a database reads it differently:
 * MySQL draws edges on the ellipsoid, PostGIS misreads some rings reaching
 * across all three coordinate planes (docs/content/docs/schema/scalars/
 * point.mdx, "How each database reads a polygon", gives the measured
 * differences).
 */

type Vector = readonly [x: number, y: number, z: number];

/** One ring vertex, its longitude unwrapped past ±180 along the ring. */
interface UnwrappedPoint {
  readonly lon: number;
  readonly phi: number;
  /** The longitude as written, where `sweep` places it. */
  readonly raw: number;
  /** The vertex on the unit sphere, from its written coordinates. */
  readonly v: Vector;
}

/** One ring edge: the great-circle arc from `f` to `t`. */
interface Arc {
  readonly f: UnwrappedPoint;
  readonly t: UnwrappedPoint;
  readonly s: Vector;
  readonly e: Vector;
  /** The unit normal of the arc's great circle, start × end. */
  readonly n: Vector;
  /** The pole the arc runs over when its longitudes differ by exactly 180 degrees. */
  readonly p: Vector | undefined;
}

/** A ring's arcs; a ring is refused before it could have fewer than two. */
type Ring = readonly [Arc, ...Arc[]];

/**
 * Resolution (1e-9 degrees, ~0.1 mm): a point this near an arc is on it, and
 * an edge this short is a repeated vertex.
 */
const TOLERANCE = 1e-9 * RADIANS;
/**
 * Near-antipodal chord cutoff (0.01 degrees): closer than this, one float64
 * coordinate step turns the edge's great circle past a third of TOLERANCE.
 */
const NEAREST_ANTIPODE = 2 * Math.sin(0.005 * RADIANS);

const ERR_POLE = "contains pole";
const ERR_SELF = "self-intersects";
const ERR_OUTSIDE = "hole outside ring";
const ERR_OVERLAP = "holes overlap";
const INF = Number.POSITIVE_INFINITY;

function toVector(longitude: number, latitude: number): Vector {
  const cosine = Math.cos(latitude * RADIANS);
  return [
    cosine * Math.cos(longitude * RADIANS),
    cosine * Math.sin(longitude * RADIANS),
    Math.sin(latitude * RADIANS),
  ];
}

function dot(first: Vector, second: Vector): number {
  return first[0] * second[0] + first[1] * second[1] + first[2] * second[2];
}

/**
 * first × second, taken as (first − second) × (first + second) / 2 so short
 * arcs keep their exact normal direction.
 */
function cross(first: Vector, second: Vector): Vector {
  const dx = first[0] - second[0];
  const dy = first[1] - second[1];
  const dz = first[2] - second[2];
  const sx = first[0] + second[0];
  const sy = first[1] + second[1];
  const sz = first[2] + second[2];
  return [
    (dy * sz - dz * sy) / 2,
    (dz * sx - dx * sz) / 2,
    (dx * sy - dy * sx) / 2,
  ];
}

function unit(vector: Vector): Vector {
  const length = Math.hypot(...vector);
  return [vector[0] / length, vector[1] / length, vector[2] / length];
}

function chord(first: Vector, second: Vector): number {
  return Math.hypot(
    first[0] - second[0],
    first[1] - second[1],
    first[2] - second[2]
  );
}

function antipode(vector: Vector): Vector {
  return [-vector[0], -vector[1], -vector[2]];
}

/** What an edge adds to its end's longitude to take the short way round. */
const shortWay = (delta: number): number =>
  delta > 180 ? -360 : delta < -180 ? 360 : 0;

const wrapLon = (w: number): number => (w === 180 ? -180 : w);

/**
 * The ring's arcs, each taking the short way round in longitude. An edge
 * whose longitudes differ by exactly 180 degrees runs over the pole on the
 * side of its endpoints' mean latitude.
 */
function ringArcs(
  ring: readonly GeoPoint[],
  path: readonly PropertyKey[]
): ValidationResult<Ring> {
  const distinct: {
    readonly pt: GeoPoint;
    readonly i: number;
    readonly v: Vector;
  }[] = [];
  for (let i = 0; i < ring.length; i++) {
    const pt = ring[i]!;
    const v = toVector(pt.longitude, pt.latitude);
    if (Math.hypot(v[0], v[1]) <= TOLERANCE) {
      return polyFail(ERR_POLE, [...path, i]);
    }
    const last = distinct.at(-1);
    if (!last || chord(last.v, v) > TOLERANCE) {
      distinct.push({ pt, i, v });
    }
  }
  const firstVertex = distinct[0];
  const lastVertex = distinct.at(-1);
  if (
    firstVertex &&
    lastVertex &&
    chord(lastVertex.v, firstVertex.v) > TOLERANCE
  ) {
    distinct.push(firstVertex);
  }
  let turn = 0;
  for (let i = 1; i < distinct.length; i++) {
    turn += shortWay(distinct[i]!.pt.longitude - distinct[i - 1]!.pt.longitude);
  }
  const arcs: Arc[] = [];
  let wrap = 0;
  let from: UnwrappedPoint | undefined;
  let overPole: Vector | undefined;
  for (const { pt, i, v } of distinct) {
    let p: Vector | undefined;
    if (from) {
      const delta = pt.longitude - from.raw;
      if (Math.abs(delta) === 180) {
        p = [0, 0, Math.sign(pt.latitude + from.phi)];
        if (Math.abs(delta - turn) === 180) wrap -= turn;
      }
      wrap += shortWay(delta);
    }
    const to: UnwrappedPoint = {
      lon: pt.longitude + wrap,
      phi: pt.latitude,
      raw: pt.longitude,
      v,
    };
    if (from) {
      if (chord(antipode(from.v), v) < NEAREST_ANTIPODE) {
        return polyFail("antipodal edge", [...path, i]);
      }
      if (p && overPole && p[2] !== overPole[2]) {
        return polyFail(ERR_POLE, [...path]);
      }
      overPole ??= p;
      arcs.push({
        f: from,
        t: to,
        s: from.v,
        e: v,
        n: unit(cross(from.v, v)),
        p,
      });
    }
    from = to;
  }
  if (wrap !== 0) return polyFail(ERR_POLE, [...path]);
  const [first, ...rest] = arcs;
  if (
    !first ||
    (rest.length < 3 &&
      rest.every(({ s }) => Math.abs(side(first, s)) <= TOLERANCE))
  ) {
    return polyFail("zero area ring", [...path]);
  }
  for (let i = 0; i < arcs.length; i++) {
    const behind = arcs[i]!;
    const arc = arcs[(i + 1) % arcs.length]!;
    if (onArc(arc.e, behind) || onArc(behind.s, arc)) {
      return polyFail(ERR_SELF, [...path]);
    }
  }
  return ok([first, ...rest]);
}

/** The sine of the point's signed angular distance from the arc's circle. */
function side(arc: Arc, point: Vector): number {
  return dot(arc.n, point);
}

function onArc(point: Vector, arc: Arc): boolean {
  return (
    Math.abs(side(arc, point)) <= TOLERANCE &&
    dot(cross(arc.s, point), arc.n) >= -TOLERANCE &&
    dot(cross(point, arc.e), arc.n) >= -TOLERANCE
  );
}

function opposite(first: number, second: number): boolean {
  return (
    (first > TOLERANCE && second < -TOLERANCE) ||
    (first < -TOLERANCE && second > TOLERANCE)
  );
}

function crosses(first: Arc, second: Arc): boolean {
  if (
    !(
      opposite(side(first, second.s), side(first, second.e)) &&
      opposite(side(second, first.s), side(second, first.e))
    )
  ) {
    return false;
  }
  const meeting = cross(first.n, second.n);
  return (
    dot(meeting, first.s) + dot(meeting, first.e) > 0 ===
    dot(meeting, second.s) + dot(meeting, second.e) > 0
  );
}

function meet(first: Arc, second: Arc): boolean {
  return (
    crosses(first, second) ||
    onArc(first.s, second) ||
    onArc(first.e, second) ||
    onArc(second.s, first) ||
    onArc(second.e, first)
  );
}

/** One ring of the polygon, and where `sweep` places it among the others. */
interface RingNode {
  /** 0 the outer ring, then the holes. */
  readonly i: number;
  /** The ring's index in `holes`, Infinity for the outer ring. */
  readonly h: number;
  readonly pts: GeoPoint[];
  readonly a: Ring;
  readonly ccw: boolean;
  out: RingNode | undefined;
  in: boolean;
  fa: number;
  fw: number;
}

/** An arc of `r` at `i` along it. */
interface Placed {
  readonly a: Arc;
  readonly r: RingNode;
  readonly i: number;
}

/** One stretch of an arc between two meridians, ordered from its west end. */
interface Stretch {
  readonly p: Placed;
  readonly w: Vector;
  readonly e: Vector;
  /** The arc's unit normal, turned north. */
  readonly n: Vector;
  /** Whether the arc runs east, so that its normal is `n`. */
  readonly ew: boolean;
}

/** An arc along a meridian, which the sweep meets at one longitude. */
interface Upright {
  readonly p: Placed;
  readonly s: Vector;
  readonly n: Vector;
}

/** A stretch in the sweep's south-to-north order, a skip list. */
interface Entry {
  readonly s: Stretch | undefined;
  readonly p: (Entry | undefined)[];
  readonly n: (Entry | undefined)[];
}

const LEVELS = 24;

function below(entering: Stretch, resident: Stretch): boolean {
  const height = dot(resident.n, entering.w);
  return Math.abs(height) > TOLERANCE
    ? height < 0
    : dot(resident.n, entering.e) < 0;
}

/** The last entry south of `point` on the sweep's meridian, or the head. */
function southOf(head: Entry, point: Vector): Entry {
  let cursor = head;
  for (let at = LEVELS - 1; at >= 0; at--) {
    let next = cursor.n[at];
    while (next?.s && dot(next.s.n, point) > TOLERANCE) {
      cursor = next;
      next = cursor.n[at];
    }
  }
  return cursor;
}

function enter(head: Entry, s: Stretch, height: number): Entry {
  const entry: Entry = { s, p: new Array(height), n: new Array(height) };
  let cursor = head;
  for (let level = LEVELS - 1; level >= 0; level--) {
    let next = cursor.n[level];
    while (next?.s && !below(s, next.s)) {
      cursor = next;
      next = cursor.n[level];
    }
    if (level < height) {
      entry.p[level] = cursor;
      entry.n[level] = next;
      if (next) next.p[level] = entry;
      cursor.n[level] = entry;
    }
  }
  return entry;
}

function leave(entry: Entry): void {
  for (let level = 0; level < entry.p.length; level++) {
    const before = entry.p[level]!;
    const after = entry.n[level];
    before.n[level] = after;
    if (after) after.p[level] = before;
  }
}

/** The antimeridian on the equator. */
const ANTIMERIDIAN = toVector(180, 0);

/** The point where the arc crosses the antimeridian. */
function atAntimeridian(arc: Arc): Vector {
  const meeting = unit(cross(arc.n, [-ANTIMERIDIAN[1], ANTIMERIDIAN[0], 0]));
  return dot(meeting, ANTIMERIDIAN) < 0 ? antipode(meeting) : meeting;
}

type Event =
  | { readonly x: number; readonly k: 0 | 3; readonly s: Slot }
  | { readonly x: number; readonly k: 1; readonly s: Slot }
  | { readonly x: number; readonly k: 2; readonly u: Upright };

interface Slot {
  readonly s: Stretch;
  e: Entry | undefined;
}

function addSlotEvents(
  events: Event[],
  start: number,
  end: number,
  endKind: 0 | 3,
  s: Stretch
): void {
  const slot: Slot = { s, e: undefined };
  events.push({ x: start, k: 1, s: slot }, { x: end, k: endKind, s: slot });
}

function addArcEvents(p: Placed, events: Event[]): void {
  const { f, t, n, p: pole } = p.a;
  const first = wrapLon(f.raw);
  const second = wrapLon(t.raw);
  if (first === second) {
    const [south, north] = f.phi < t.phi ? [f, t] : [t, f];
    events.push({ x: first, k: 2, u: { p, s: south.v, n: north.v } });
    return;
  }
  const ew = f.lon < t.lon;
  const [west, east] = ew ? [f, t] : [t, f];
  const north = ew ? n : antipode(n);
  const [low, high] = ew ? [first, second] : [second, first];
  const emit = (
    start: number,
    end: number,
    endKind: 0 | 3,
    w: Vector,
    e: Vector
  ) => addSlotEvents(events, start, end, endKind, { p, w, e, n: north, ew });
  if (pole) {
    for (const { raw, v } of [f, t]) {
      events.push({
        x: wrapLon(raw),
        k: 2,
        u: { p, s: pole[2] > 0 ? v : pole, n: pole[2] > 0 ? pole : v },
      });
    }
    if (low < high) emit(low, high, 0, pole, pole);
    else {
      emit(low, 180, 0, pole, pole);
      if (high > -180) emit(-180, high, 0, pole, pole);
    }
    return;
  }
  if (low < high) emit(low, high, 3, west.v, east.v);
  else {
    emit(low, 180, 3, west.v, east.v);
    emit(-180, high, 3, atAntimeridian(p.a), east.v);
  }
}

function latitude(point: Vector): number {
  return Math.atan2(point[2], Math.hypot(point[0], point[1]));
}

interface Placement {
  readonly r: RingNode;
  readonly n: Stretch | undefined;
}

type Swept =
  | { readonly m: readonly [Placed, Placed] }
  | { readonly m?: undefined; readonly p: Placement[] };

function sweep(
  arcs: readonly Placed[],
  apart: (first: Placed, second: Placed) => boolean
): Swept {
  const events: Event[] = [];
  for (const arc of arcs) addArcEvents(arc, events);
  events.sort((left, right) => left.x - right.x || left.k - right.k);
  const head: Entry = {
    s: undefined,
    p: new Array(LEVELS),
    n: new Array(LEVELS),
  };
  const meeting = (
    first: Placed | undefined,
    second: Placed | undefined
  ): readonly [Placed, Placed] | undefined =>
    first && second && !apart(first, second) && meet(first.a, second.a)
      ? [first, second]
      : undefined;
  const placements: Placement[] = [];
  const arrivals = new Map<RingNode, { e: Entry; w: Vector }>();
  const placeArrivals = (): void => {
    const arrived = Array.from(arrivals, ([r, { e, w }]) => {
      let next = e.n[0];
      while (next?.s?.p.r === r) next = next.n[0];
      return { r, h: latitude(w), n: next?.s };
    });
    arrived.sort((left, right) => right.h - left.h);
    for (const item of arrived) placements.push(item);
    arrivals.clear();
  };
  const met = new Set<RingNode>();
  for (let index = 0; index < events.length; index++) {
    const event = events[index]!;
    if (event.k === 1) {
      const height = 1 + Math.floor(-Math.log2(1 - Math.random()));
      const stretch = event.s.s;
      const entry = enter(head, stretch, Math.min(LEVELS, height));
      event.s.e = entry;
      const found =
        meeting(entry.p[0]?.s?.p, stretch.p) ??
        meeting(stretch.p, entry.n[0]?.s?.p);
      if (found) return { m: found };
      const { p, w } = stretch;
      const top = arrivals.get(p.r);
      if (!met.has(p.r) || (top && latitude(w) > latitude(top.w))) {
        met.add(p.r);
        arrivals.set(p.r, { e: entry, w });
      }
      const next = events[index + 1];
      if (next?.k !== 1 || next.x !== event.x) placeArrivals();
    } else if (event.k === 2) {
      const { u } = event;
      let entry: Entry | undefined = southOf(head, u.s);
      entry = entry.s ? entry : entry.n[0];
      while (entry?.s) {
        const found = meeting(u.p, entry.s.p);
        if (found) return { m: found };
        if (dot(entry.s.n, u.n) < -TOLERANCE) break;
        entry = entry.n[0];
      }
    } else {
      const e = event.s.e!;
      leave(e);
      const found = meeting(e.p[0]?.s?.p, e.n[0]?.s?.p);
      if (found) return { m: found };
    }
  }
  return { p: placements };
}

function signedArea(ring: Ring): number {
  let sum = 0;
  let lune = 0;
  let run: number | undefined;
  let end = 0;
  for (const arc of ring) {
    const turn = cross(arc.s, arc.e)[2];
    const along = 1 + dot(arc.s, arc.e);
    const lift = arc.s[2] + arc.e[2];
    if (lift >= 0) {
      sum += 2 * Math.atan2(turn, along + lift);
      if (run !== undefined) lune += arc.f.lon - run;
      run = undefined;
    } else {
      sum += 2 * Math.atan2(-turn, along - lift);
      run ??= arc.f.lon;
    }
    end = arc.t.lon;
  }
  if (run !== undefined) lune += end - run;
  return sum + 2 * lune * RADIANS;
}

function ringNode(pts: GeoPoint[], a: Ring, i: number): RingNode {
  return {
    i,
    h: i === 0 ? INF : i - 1,
    pts,
    a,
    ccw: signedArea(a) > 0,
    out: undefined,
    in: false,
    fa: INF,
    fw: INF,
  };
}

export function validateGeoPolygon(
  value: unknown
): ValidationResult<GeoPolygon> {
  const polygon = validateSchema(polygonRecord, value);
  if (polygon.issues) return polygon;
  const outer = ringArcs(polygon.value.outer, ["outer"]);
  if (outer.issues) return outer;
  const shell = ringNode(polygon.value.outer, outer.value, 0);
  const holes: RingNode[] = [];
  const rawHoles = polygon.value.holes ?? [];
  for (let index = 0; index < rawHoles.length; index++) {
    const points = rawHoles[index]!;
    const hole = ringArcs(points, ["holes", index]);
    if (hole.issues) return hole;
    holes.push(ringNode(points, hole.value, index + 1));
  }
  const placed: Placed[] = [];
  for (let k = 0; k <= holes.length; k++) {
    const r = k === 0 ? shell : holes[k - 1]!;
    for (let i = 0; i < r.a.length; i++) placed.push({ a: r.a[i]!, r, i });
  }
  const swept = sweep(placed, (first, second) => {
    if (first.r !== second.r) return false;
    const d = Math.abs(first.i - second.i);
    return d <= 1 || d === first.r.a.length - 1;
  });
  if (swept.m) {
    const [first, second] = swept.m;
    const maxRing = Math.max(first.r.i, second.r.i);
    const later: PropertyKey[] =
      maxRing === 0 ? ["outer"] : ["holes", maxRing - 1];
    return polyFail(
      first.r === second.r
        ? ERR_SELF
        : Math.min(first.r.i, second.r.i) === 0
          ? ERR_OUTSIDE
          : ERR_OVERLAP,
      later
    );
  }
  for (const { r, n } of swept.p) {
    const other = n?.p.r;
    const out = other === undefined || other.ccw !== n?.ew ? other : other.out;
    r.out = out;
    r.in = out !== undefined && (out.i === 0 || out.in);
    r.fa = out ? Math.min(out.h, out.fa) : INF;
  }
  for (const { r } of swept.p.reverse()) {
    const { out } = r;
    if (out) out.fw = Math.min(out.fw, r.h, r.fw);
  }
  for (const { h, in: inside, fa, fw } of holes) {
    if (!inside) return polyFail(ERR_OUTSIDE, ["holes", h]);
    if (Math.min(fa, fw) < h) return polyFail(ERR_OVERLAP, ["holes", h]);
  }
  const wide = shell.ccw ? shell.pts : shell.pts.reverse();
  const cut = holes.map(({ pts, ccw }) => (ccw ? pts.reverse() : pts));
  return ok(cut.length > 0 ? { outer: wide, holes: cut } : { outer: wide });
}

const areaRecord = object({
  bounds: createSchema("object", validateGeoBounds),
  polygon: createSchema("object", validateGeoPolygon),
});

export function validateGeoArea(value: unknown): ValidationResult<GeoArea> {
  const area = validateSchema(areaRecord, value);
  if (area.issues) return area;
  const { bounds, polygon } = area.value;
  if (bounds && !polygon) return ok({ bounds });
  if (polygon && !bounds) return ok({ polygon });
  return fail("Expected bounds or polygon");
}

export function geoAreaSchema(): VibSchema<GeoArea, GeoArea> {
  return createSchema("geo_area", validateGeoArea);
}
