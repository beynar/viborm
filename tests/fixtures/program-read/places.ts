/** Reads of GeoPoint columns, for each database that stores one. */
import { createClient } from "@client/client";
import type { AnyDriver } from "@drivers/exports";
import { s } from "@schema";
import { input } from "@src/program";
import { type ProgramReads, readsOf } from "./corpus";

const place = s
  .model({
    id: s.int().id(),
    name: s.string(),
    at: s.point(),
    entrance: s.point().nullable(),
    visits: s.toMany(() => visit),
  })
  .map("program_places");
const visit = s
  .model({
    id: s.int().id(),
    seen: s.point(),
    placeId: s.int(),
    place: s
      .toOne(() => place)
      .fields("placeId")
      .references("id"),
  })
  .map("program_visits");

const PARIS = { longitude: 2.3522, latitude: 48.8566 };
const LONDON = { longitude: -0.1276, latitude: 51.5072 };
const NEW_YORK = { longitude: -74.006, latitude: 40.7128 };

const client = (driver: AnyDriver) =>
  createClient({ schema: { place, visit }, driver });

export const placeReads: ProgramReads<ReturnType<typeof client>> = {
  client,
  seed: async (db) => {
    await db.place.createMany({
      data: [
        { id: 1, name: "Paris", at: PARIS, entrance: LONDON },
        { id: 2, name: "London", at: LONDON, entrance: null },
        { id: 3, name: "New York", at: NEW_YORK, entrance: NEW_YORK },
      ],
    });
    await db.visit.createMany({
      data: [
        { id: 1, seen: PARIS, placeId: 1 },
        { id: 2, seen: LONDON, placeId: 1 },
        { id: 3, seen: NEW_YORK, placeId: 3 },
      ],
    });
  },
  corpus: (db) => {
    const { cases, read } = readsOf(db);
    const orderBy = { id: "asc" } as const;
    read(
      "points, their own and a relation's",
      { name: input.string().optional(), take: input.int() },
      ({ name, take }) =>
        db.place.findMany({
          where: { name },
          include: { visits: { orderBy, take } },
          orderBy,
        }),
      [{ take: 5 }, { take: -1, name: "Paris" }, { take: 5, name: "none" }]
    );
    read(
      "points compared with fixed ones",
      { floor: input.int(), name: input.string() },
      ({ floor, name }) =>
        db.place.findMany({
          where: {
            id: { gte: floor },
            OR: [
              { at: PARIS },
              {
                at: {
                  within: {
                    bounds: { south: 50, west: -2, north: 52, east: 1 },
                  },
                },
              },
              { name, entrance: { not: null } },
            ],
          },
          orderBy,
        }),
      [
        { floor: 1, name: "New York" },
        { floor: 2, name: "none" },
      ]
    );
    // SQLite stores a point, and measures no distance between two.
    if (db.$driver.dialect === "sqlite") return cases;
    read(
      "points by their distance to a fixed one",
      { name: input.string(), skip: input.int() },
      ({ name, skip }) =>
        db.place.findMany({
          select: { id: true, at: { _distance: { to: LONDON } } },
          where: {
            name: { not: name },
            at: { distance: { to: LONDON, lte: 1_000_000 } },
          },
          orderBy: { at: { _distance: { to: LONDON, sort: "asc" } } },
          take: 5,
          skip,
        }),
      [
        { name: "none", skip: 0 },
        { name: "none", skip: 1 },
        { name: "London", skip: 0 },
      ]
    );
    return cases;
  },
};
