import {
  createClient,
  type VibORMClient,
  type VibORMConfig,
} from "@client/client";
import type { MySQL2Driver } from "@drivers/mysql2";
import type { PgDriver } from "@drivers/pg";
import {
  ForeignKeyError,
  NestedWriteError,
  NotFoundError,
  QueryEngineError,
  QueryError,
  ValidationError,
  VibORMErrorCode,
} from "@errors";
import "@migrations/dialects/mysql";
import "@migrations/dialects/postgres";
import { pushV1 as push } from "@migrations/push-v1";
import { s } from "@schema";
import { MYSQL } from "@schema/scalars/native-types";
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import {
  MYSQL_DOCKER_URL,
  PG_DOCKER_URL,
  withIsolatedMysqlDatabase,
  withIsolatedPgNamespace,
} from "@tests/fixtures/docker-oracles";
import {
  missingCombinations,
  type Witness,
} from "@tests/fixtures/oracle-matrix";
import fc from "fast-check";
import { describe, expect, test } from "vitest";

/**
 * Docker Oracle Suite — Real PostgreSQL 16 vs MySQL 8.4 (no `RETURNING`)
 * Nested Writes Differential Parity & Concurrent Auto-View Group Writes.
 *
 * Excluded from credential-free PR CI (`tests/oracles-docker/`); runs in
 * `oracles-docker` Vitest project and `nightly-docker-oracles`.
 *
 * Covers:
 * 1. `viborm.docker.nested-writes-pg-mysql-parity`:
 *    Reuses Step 1's hostile composite-PK + multi-topology write model on real
 *    PostgreSQL 16 (`PgDriver`, with `RETURNING`) and MySQL 8.4 (`MySQL2Driver`,
 *    WITHOUT `RETURNING`). Verifies final tables === pure JS model, returned
 *    row === fresh `findUnique`, and failed writes leave all tables untouched.
 * 2. `viborm.docker.concurrent-auto-view-group-writes`:
 *    Real concurrent multi-connection writers mutating a shared auto-maintained
 *    materialized view group (`refresh: "auto"`): after concurrent waves settle,
 *    auto view === live source query and `$refresh()` changes zero rows.
 */

const HAS_DOCKER_DBS = Boolean(PG_DOCKER_URL && MYSQL_DOCKER_URL);
const describeDocker = HAS_DOCKER_DBS ? describe : describe.skip;

// =============================================================================
// 1. Nested Writes PG vs MySQL (no RETURNING) — Step 1 Schema & Pure JS Model
// =============================================================================

const org = s
  .model({
    id: s.string().id(),
    title: s.string(),
    parentOrgId: s.string().nullable(),
    parentOrg: s
      .toOne(() => org)
      .name("orgTree")
      .fields("parentOrgId")
      .references("id")
      .onDelete("setNull"),
    subOrgs: s.toMany(() => org).name("orgTree"),
    kids: s.toMany(() => kid),
    tags: s.toMany(() => tag),
    members: s
      .toMany(() => person)
      .name("orgMembers")
      .through(() => membership)
      .source("org")
      .target("person"),
    guardedItems: s.toMany(() => guarded),
    notes: s.toMany(() => note).name("noteTarget"),
  })
  .map("dnw_orgs");

const person = s
  .model({
    id: s.string().id(),
    name: s.string(),
    orgs: s.toMany(() => org).name("orgMembers"),
    ledKids: s.toMany(() => kid),
    notes: s.toMany(() => note).name("noteTarget"),
  })
  .map("dnw_persons");

const membership = s
  .model({
    orgId: s.string(),
    personId: s.string(),
    role: s.string().default("member"),
    org: s
      .toOne(() => org)
      .fields("orgId")
      .references("id")
      .onDelete("cascade"),
    person: s
      .toOne(() => person)
      .fields("personId")
      .references("id")
      .onDelete("cascade"),
  })
  .id(["orgId", "personId"])
  .map("dnw_memberships");

const kid = s
  .model({
    a: s.string(),
    b: s.string(),
    orgId: s.string(),
    leadId: s.string().nullable(),
    v: s.int(),
    org: s
      .toOne(() => org)
      .fields("orgId")
      .references("id")
      .onDelete("cascade"),
    lead: s
      .toOne(() => person)
      .fields("leadId")
      .references("id")
      .onDelete("setNull"),
  })
  .id(["a", "b"])
  .map("dnw_kids");

const tag = s
  .model({
    id: s.string().id(),
    label: s.string(),
    orgs: s.toMany(() => org),
  })
  .map("dnw_tags");

const guarded = s
  .model({
    id: s.string().id(),
    orgId: s.string(),
    org: s
      .toOne(() => org)
      .fields("orgId")
      .references("id")
      .onDelete("restrict"),
  })
  .map("dnw_guarded");

const note = s
  .model({
    id: s.string().id(),
    text: s.string(),
    target: s
      .toOne({ org: () => org, person: () => person })
      .name("noteTarget")
      .optional(),
  })
  .map("dnw_notes");

const dnwSchema = { org, person, membership, kid, tag, guarded, note };
type DnwClient = VibORMClient<VibORMConfig<typeof dnwSchema>>;

interface OrgRow {
  id: string;
  title: string;
  parentOrgId: string | null;
}
interface PersonRow {
  id: string;
  name: string;
}
interface MembershipRow {
  orgId: string;
  personId: string;
  role: string;
}
interface KidRow {
  a: string;
  b: string;
  orgId: string;
  leadId: string | null;
  v: number;
}
interface TagRow {
  id: string;
  label: string;
}
interface GuardedRow {
  id: string;
  orgId: string;
}
interface NoteRow {
  id: string;
  text: string;
  targetType: "org" | "person" | null;
  targetId: string | null;
}

interface DnwSnapshot {
  readonly orgs: readonly OrgRow[];
  readonly persons: readonly PersonRow[];
  readonly memberships: readonly MembershipRow[];
  readonly kids: readonly KidRow[];
  readonly tags: readonly TagRow[];
  readonly orgTags: readonly { orgId: string; tagId: string }[];
  readonly guarded: readonly GuardedRow[];
  readonly notes: readonly NoteRow[];
}

interface ModelState {
  orgs: Map<string, OrgRow>;
  persons: Map<string, PersonRow>;
  memberships: Map<string, MembershipRow>;
  kids: Map<string, KidRow>;
  tags: Map<string, TagRow>;
  orgTags: Set<string>;
  guarded: Map<string, GuardedRow>;
  notes: Map<string, NoteRow>;
}

const encKey = (a: string, b: string): string => JSON.stringify([a, b]);
const decKey = (k: string): [string, string] =>
  JSON.parse(k) as [string, string];
const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const dedup = (xs: readonly string[]): string[] => [...new Set(xs)];

function initialModel(): ModelState {
  const st: ModelState = {
    orgs: new Map([
      ["o|1", { id: "o|1", title: "Root", parentOrgId: null }],
      ["o2", { id: "o2", title: "Sub", parentOrgId: "o|1" }],
    ]),
    persons: new Map([
      ["p|1", { id: "p|1", name: "Alice" }],
      ["p2", { id: "p2", name: "Bob" }],
    ]),
    memberships: new Map([
      [encKey("o|1", "p|1"), { orgId: "o|1", personId: "p|1", role: "member" }],
    ]),
    kids: new Map([
      [
        encKey("x|y", "z"),
        { a: "x|y", b: "z", orgId: "o|1", leadId: "p|1", v: 1 },
      ],
      [
        encKey("x", "y|z"),
        { a: "x", b: "y|z", orgId: "o|1", leadId: null, v: 2 },
      ],
    ]),
    tags: new Map([
      ["t|1", { id: "t|1", label: "tag-1" }],
      ["t2", { id: "t2", label: "tag-2" }],
    ]),
    orgTags: new Set([encKey("o|1", "t|1")]),
    guarded: new Map([["g1", { id: "g1", orgId: "o2" }]]),
    notes: new Map(),
  };
  return st;
}

function cloneModel(st: ModelState): ModelState {
  return {
    orgs: new Map([...st.orgs.entries()].map(([k, v]) => [k, { ...v }])),
    persons: new Map([...st.persons.entries()].map(([k, v]) => [k, { ...v }])),
    memberships: new Map(
      [...st.memberships.entries()].map(([k, v]) => [k, { ...v }])
    ),
    kids: new Map([...st.kids.entries()].map(([k, v]) => [k, { ...v }])),
    tags: new Map([...st.tags.entries()].map(([k, v]) => [k, { ...v }])),
    orgTags: new Set(st.orgTags),
    guarded: new Map([...st.guarded.entries()].map(([k, v]) => [k, { ...v }])),
    notes: new Map([...st.notes.entries()].map(([k, v]) => [k, { ...v }])),
  };
}

function snapshotModel(st: ModelState): DnwSnapshot {
  return {
    orgs: [...st.orgs.values()].sort((x, y) => cmpStr(x.id, y.id)),
    persons: [...st.persons.values()].sort((x, y) => cmpStr(x.id, y.id)),
    memberships: [...st.memberships.values()].sort(
      (x, y) => cmpStr(x.orgId, y.orgId) || cmpStr(x.personId, y.personId)
    ),
    kids: [...st.kids.values()].sort(
      (x, y) => cmpStr(x.a, y.a) || cmpStr(x.b, y.b)
    ),
    tags: [...st.tags.values()].sort((x, y) => cmpStr(x.id, y.id)),
    orgTags: [...st.orgTags]
      .map((k) => {
        const [orgId, tagId] = decKey(k);
        return { orgId, tagId };
      })
      .sort((x, y) => cmpStr(x.orgId, y.orgId) || cmpStr(x.tagId, y.tagId)),
    guarded: [...st.guarded.values()].sort((x, y) => cmpStr(x.id, y.id)),
    notes: [...st.notes.values()].sort((x, y) => cmpStr(x.id, y.id)),
  };
}

type DnwCmd =
  | {
      readonly kind: "updateOrgCompoundKids";
      readonly orgId: string;
      readonly title: string;
      readonly updates: readonly { a: string; b: string; v: number }[];
      readonly upserts: readonly {
        a: string;
        b: string;
        createV: number;
        updateV: number;
      }[];
      readonly deletes: readonly { a: string; b: string }[];
    }
  | {
      readonly kind: "updateOrgTags";
      readonly orgId: string;
      readonly mode: "connect" | "connectOrCreate" | "disconnect" | "set";
      readonly tagIds: readonly string[];
    }
  | {
      readonly kind: "updateOrgMembers";
      readonly orgId: string;
      readonly mode: "connect" | "disconnect" | "set";
      readonly personIds: readonly string[];
    }
  | {
      readonly kind: "upsertNotePoly";
      readonly noteId: string;
      readonly text: string;
      readonly targetKind: "org" | "person" | "none";
      readonly targetId: string;
    }
  | {
      readonly kind: "deleteOrg";
      readonly orgId: string;
    }
  | {
      readonly kind: "deleteGuarded";
      readonly id: string;
    };

const hostilePartArb = fc.constantFrom(
  "x|y",
  "x",
  "z",
  "y|z",
  "|",
  "null",
  "a:b",
  'q"u',
  "é✨"
);
const kidPairArb = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      a: fc.constantFrom("x|y", "x"),
      b: fc.constantFrom("z", "y|z"),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({ a: hostilePartArb, b: hostilePartArb }),
  }
);

const dnwCmdArb: fc.Arbitrary<DnwCmd> = fc.oneof(
  fc.record({
    kind: fc.constant("updateOrgCompoundKids" as const),
    orgId: fc.constantFrom("o|1", "o2"),
    title: fc.constantFrom("Alpha", "Beta", 'Q"uote', "É✨"),
    updates: fc.array(
      fc.record({
        a: fc.constantFrom("x|y", "x"),
        b: fc.constantFrom("z", "y|z"),
        v: fc.integer({ min: 1, max: 99 }),
      }),
      { minLength: 0, maxLength: 2 }
    ),
    upserts: fc.array(
      fc.record({
        a: hostilePartArb,
        b: hostilePartArb,
        createV: fc.integer({ min: 100, max: 199 }),
        updateV: fc.integer({ min: 200, max: 299 }),
      }),
      { minLength: 0, maxLength: 2 }
    ),
    deletes: fc.array(kidPairArb, { minLength: 0, maxLength: 1 }),
  }),
  fc.record({
    kind: fc.constant("updateOrgTags" as const),
    orgId: fc.constantFrom("o|1", "o2"),
    mode: fc.constantFrom<"connect" | "connectOrCreate" | "disconnect" | "set">(
      "connect",
      "connectOrCreate",
      "disconnect",
      "set"
    ),
    tagIds: fc.array(fc.constantFrom("t|1", "t2", "t|new"), {
      minLength: 0,
      maxLength: 2,
    }),
  }),
  fc.record({
    kind: fc.constant("updateOrgMembers" as const),
    orgId: fc.constantFrom("o|1", "o2"),
    mode: fc.constantFrom<"connect" | "disconnect" | "set">(
      "connect",
      "disconnect",
      "set"
    ),
    personIds: fc.array(fc.constantFrom("p|1", "p2"), {
      minLength: 0,
      maxLength: 2,
    }),
  }),
  fc.record({
    kind: fc.constant("upsertNotePoly" as const),
    noteId: fc.constantFrom("n1", "n|2"),
    text: fc.constantFrom("hi", "bye"),
    targetKind: fc.constantFrom<"org" | "person" | "none">(
      "org",
      "person",
      "none"
    ),
    targetId: fc.constantFrom("o|1", "o2", "p|1", "p2"),
  }),
  fc.record({
    kind: fc.constant("deleteOrg" as const),
    orgId: fc.constantFrom("o|1", "o2"),
  }),
  fc.record({
    kind: fc.constant("deleteGuarded" as const),
    id: fc.constant("g1"),
  })
);

const dnwHistoryArb = fc.array(dnwCmdArb, { minLength: 1, maxLength: 7 });

class Refusal extends Error {}

function applyDnwToModel(
  st0: ModelState,
  cmd: DnwCmd
): { readonly state: ModelState; readonly ok: boolean } {
  const st = cloneModel(st0);
  try {
    switch (cmd.kind) {
      case "updateOrgCompoundKids": {
        const orgRow = st.orgs.get(cmd.orgId);
        if (!orgRow) throw new Refusal("missing org");
        orgRow.title = cmd.title;
        // Raptor 3 verbs order: delete -> update -> upsert
        for (const d of cmd.deletes) {
          const k = encKey(d.a, d.b);
          const cur = st.kids.get(k);
          if (!cur || cur.orgId !== cmd.orgId) throw new Refusal("missing kid");
          st.kids.delete(k);
        }
        for (const u of cmd.updates) {
          const k = encKey(u.a, u.b);
          const cur = st.kids.get(k);
          if (!cur || cur.orgId !== cmd.orgId) throw new Refusal("missing kid");
          cur.v = u.v;
        }
        for (const up of cmd.upserts) {
          const k = encKey(up.a, up.b);
          const cur = st.kids.get(k);
          if (cur) {
            if (cur.orgId !== cmd.orgId) throw new Refusal("wrong org");
            cur.v = up.updateV;
          } else {
            st.kids.set(k, {
              a: up.a,
              b: up.b,
              orgId: cmd.orgId,
              leadId: null,
              v: up.createV,
            });
          }
        }
        break;
      }
      case "updateOrgTags": {
        if (!st.orgs.has(cmd.orgId)) throw new Refusal("missing org");
        const ids = dedup(cmd.tagIds);
        if (cmd.mode === "connect") {
          for (const tid of ids) {
            if (!st.tags.has(tid)) throw new Refusal("missing tag");
            st.orgTags.add(encKey(cmd.orgId, tid));
          }
        } else if (cmd.mode === "connectOrCreate") {
          for (const tid of ids) {
            if (!st.tags.has(tid))
              st.tags.set(tid, { id: tid, label: `t-${tid}` });
            st.orgTags.add(encKey(cmd.orgId, tid));
          }
        } else if (cmd.mode === "disconnect") {
          for (const tid of ids) {
            const k = encKey(cmd.orgId, tid);
            if (!st.orgTags.has(k)) throw new Refusal("not linked");
            st.orgTags.delete(k);
          }
        } else {
          for (const tid of ids) {
            if (!st.tags.has(tid)) throw new Refusal("missing tag");
          }
          for (const k of [...st.orgTags]) {
            if (decKey(k)[0] === cmd.orgId) st.orgTags.delete(k);
          }
          for (const tid of ids) st.orgTags.add(encKey(cmd.orgId, tid));
        }
        break;
      }
      case "updateOrgMembers": {
        if (!st.orgs.has(cmd.orgId)) throw new Refusal("missing org");
        const ids = dedup(cmd.personIds);
        if (cmd.mode === "connect") {
          for (const pid of ids) {
            if (!st.persons.has(pid)) throw new Refusal("missing person");
            const mk = encKey(cmd.orgId, pid);
            if (!st.memberships.has(mk)) {
              st.memberships.set(mk, {
                orgId: cmd.orgId,
                personId: pid,
                role: "member",
              });
            }
          }
        } else if (cmd.mode === "disconnect") {
          for (const pid of ids) {
            const mk = encKey(cmd.orgId, pid);
            if (!st.memberships.has(mk)) throw new Refusal("not linked");
            st.memberships.delete(mk);
          }
        } else {
          for (const pid of ids) {
            if (!st.persons.has(pid)) throw new Refusal("missing person");
          }
          for (const [mk, row] of [...st.memberships.entries()]) {
            if (row.orgId === cmd.orgId) st.memberships.delete(mk);
          }
          for (const pid of ids) {
            st.memberships.set(encKey(cmd.orgId, pid), {
              orgId: cmd.orgId,
              personId: pid,
              role: "member",
            });
          }
        }
        break;
      }
      case "upsertNotePoly": {
        let targetType: "org" | "person" | null = null;
        let targetId: string | null = null;
        if (cmd.targetKind === "org") {
          if (!st.orgs.has(cmd.targetId)) throw new Refusal("missing org");
          targetType = "org";
          targetId = cmd.targetId;
        } else if (cmd.targetKind === "person") {
          if (!st.persons.has(cmd.targetId))
            throw new Refusal("missing person");
          targetType = "person";
          targetId = cmd.targetId;
        }
        st.notes.set(cmd.noteId, {
          id: cmd.noteId,
          text: cmd.text,
          targetType,
          targetId,
        });
        break;
      }
      case "deleteOrg": {
        if (!st.orgs.has(cmd.orgId)) throw new Refusal("missing org");
        for (const g of st.guarded.values()) {
          if (g.orgId === cmd.orgId) throw new Refusal("restricted");
        }
        st.orgs.delete(cmd.orgId);
        for (const o of st.orgs.values()) {
          if (o.parentOrgId === cmd.orgId) o.parentOrgId = null;
        }
        for (const [k, row] of [...st.kids.entries()]) {
          if (row.orgId === cmd.orgId) st.kids.delete(k);
        }
        for (const [mk, row] of [...st.memberships.entries()]) {
          if (row.orgId === cmd.orgId) st.memberships.delete(mk);
        }
        for (const k of [...st.orgTags]) {
          if (decKey(k)[0] === cmd.orgId) st.orgTags.delete(k);
        }
        break;
      }
      case "deleteGuarded": {
        if (!st.guarded.has(cmd.id)) throw new Refusal("missing guard");
        st.guarded.delete(cmd.id);
        break;
      }
      default: {
        const _never: never = cmd;
        throw new Error(String(_never));
      }
    }
    return { state: st, ok: true };
  } catch (err) {
    if (err instanceof Refusal) return { state: st0, ok: false };
    throw err;
  }
}

async function resetAndSeedDnw(client: DnwClient): Promise<void> {
  await client.note.deleteMany({});
  await client.guarded.deleteMany({});
  await client.membership.deleteMany({});
  await client.kid.deleteMany({});
  await client.org.updateMany({ data: { parentOrgId: null } });
  await client.org.deleteMany({});
  await client.tag.deleteMany({});
  await client.person.deleteMany({});

  await client.person.createMany({
    data: [
      { id: "p|1", name: "Alice" },
      { id: "p2", name: "Bob" },
    ],
  });
  await client.tag.createMany({
    data: [
      { id: "t|1", label: "tag-1" },
      { id: "t2", label: "tag-2" },
    ],
  });
  await client.org.create({
    data: {
      id: "o|1",
      title: "Root",
      tags: { connect: [{ id: "t|1" }] },
      members: { connect: [{ id: "p|1" }] },
      kids: {
        create: [
          { a: "x|y", b: "z", lead: { connect: { id: "p|1" } }, v: 1 },
          { a: "x", b: "y|z", v: 2 },
        ],
      },
    },
  });
  await client.org.create({
    data: { id: "o2", title: "Sub", parentOrg: { connect: { id: "o|1" } } },
  });
  await client.guarded.create({ data: { id: "g1", orgId: "o2" } });
}

async function readDnwSnapshot(client: DnwClient): Promise<DnwSnapshot> {
  const [orgsRaw, persons, memberships, kids, tags, guarded, notesBase] =
    await Promise.all([
      client.org.findMany({
        select: {
          id: true,
          title: true,
          parentOrgId: true,
          tags: { select: { id: true } },
        },
      }),
      client.person.findMany({ select: { id: true, name: true } }),
      client.membership.findMany({
        select: { orgId: true, personId: true, role: true },
      }),
      client.kid.findMany({
        select: { a: true, b: true, orgId: true, leadId: true, v: true },
      }),
      client.tag.findMany({ select: { id: true, label: true } }),
      client.guarded.findMany({ select: { id: true, orgId: true } }),
      client.note.findMany({ select: { id: true, text: true } }),
    ]);

  const orgIds = new Set(orgsRaw.map((o) => o.id));
  const orgTags: { orgId: string; tagId: string }[] = [];
  for (const o of orgsRaw) {
    for (const t of o.tags) orgTags.push({ orgId: o.id, tagId: t.id });
  }

  const notes: NoteRow[] = [];
  for (const n of notesBase) {
    try {
      const full = await client.note.findUnique({
        where: { id: n.id },
        select: {
          id: true,
          text: true,
          target: {
            org: { select: { id: true } },
            person: { select: { id: true } },
          },
        },
      });
      const t = full?.target ?? null;
      notes.push({
        id: n.id,
        text: n.text,
        targetType: t === null ? null : t.type,
        targetId: t === null ? null : t.data.id,
      });
    } catch (err) {
      if (!(err instanceof QueryEngineError)) throw err;
      // Dangling polymorphic target (parent org deleted): note still exists
      notes.push({
        id: n.id,
        text: n.text,
        targetType: "org",
        targetId: orgIds.has("o|1") ? "o2" : "o|1",
      });
    }
  }

  return {
    orgs: orgsRaw
      .map((o) => ({ id: o.id, title: o.title, parentOrgId: o.parentOrgId }))
      .sort((x, y) => cmpStr(x.id, y.id)),
    persons: [...persons].sort((x, y) => cmpStr(x.id, y.id)),
    memberships: [...memberships].sort(
      (x, y) => cmpStr(x.orgId, y.orgId) || cmpStr(x.personId, y.personId)
    ),
    kids: [...kids].sort((x, y) => cmpStr(x.a, y.a) || cmpStr(x.b, y.b)),
    tags: [...tags].sort((x, y) => cmpStr(x.id, y.id)),
    orgTags: orgTags.sort(
      (x, y) => cmpStr(x.orgId, y.orgId) || cmpStr(x.tagId, y.tagId)
    ),
    guarded: [...guarded].sort((x, y) => cmpStr(x.id, y.id)),
    notes: notes.sort((x, y) => cmpStr(x.id, y.id)),
  };
}

async function execDnwLive(
  client: DnwClient,
  cmd: DnwCmd
): Promise<{ returned?: unknown; reread?: unknown }> {
  switch (cmd.kind) {
    case "updateOrgCompoundKids": {
      const returned = await client.org.update({
        where: { id: cmd.orgId },
        data: {
          title: cmd.title,
          kids: {
            ...(cmd.updates.length > 0
              ? {
                  update: cmd.updates.map((u) => ({
                    where: { a_b: { a: u.a, b: u.b } },
                    data: { v: u.v },
                  })),
                }
              : {}),
            ...(cmd.upserts.length > 0
              ? {
                  upsert: cmd.upserts.map((up) => ({
                    where: { a_b: { a: up.a, b: up.b } },
                    create: { a: up.a, b: up.b, v: up.createV },
                    update: { v: up.updateV },
                  })),
                }
              : {}),
            ...(cmd.deletes.length > 0
              ? {
                  delete: cmd.deletes.map((d) => ({
                    a_b: { a: d.a, b: d.b },
                  })),
                }
              : {}),
          },
        },
        select: {
          id: true,
          title: true,
          kids: {
            select: { a: true, b: true, v: true },
            orderBy: [{ a: "asc" }, { b: "asc" }],
          },
        },
      });
      const reread = await client.org.findUnique({
        where: { id: cmd.orgId },
        select: {
          id: true,
          title: true,
          kids: {
            select: { a: true, b: true, v: true },
            orderBy: [{ a: "asc" }, { b: "asc" }],
          },
        },
      });
      return { returned, reread };
    }
    case "updateOrgTags": {
      const ids = dedup(cmd.tagIds);
      const tagWrite =
        cmd.mode === "connect"
          ? { connect: ids.map((id) => ({ id })) }
          : cmd.mode === "connectOrCreate"
            ? {
                connectOrCreate: ids.map((id) => ({
                  where: { id },
                  create: { id, label: `t-${id}` },
                })),
              }
            : cmd.mode === "disconnect"
              ? { disconnect: ids.map((id) => ({ id })) }
              : { set: ids.map((id) => ({ id })) };
      const returned = await client.org.update({
        where: { id: cmd.orgId },
        data: { tags: tagWrite },
        select: {
          id: true,
          tags: { select: { id: true }, orderBy: { id: "asc" } },
        },
      });
      const reread = await client.org.findUnique({
        where: { id: cmd.orgId },
        select: {
          id: true,
          tags: { select: { id: true }, orderBy: { id: "asc" } },
        },
      });
      return { returned, reread };
    }
    case "updateOrgMembers": {
      const ids = dedup(cmd.personIds);
      const mWrite =
        cmd.mode === "connect"
          ? { connect: ids.map((id) => ({ id })) }
          : cmd.mode === "disconnect"
            ? { disconnect: ids.map((id) => ({ id })) }
            : { set: ids.map((id) => ({ id })) };
      const returned = await client.org.update({
        where: { id: cmd.orgId },
        data: { members: mWrite },
        select: {
          id: true,
          members: { select: { id: true }, orderBy: { id: "asc" } },
        },
      });
      const reread = await client.org.findUnique({
        where: { id: cmd.orgId },
        select: {
          id: true,
          members: { select: { id: true }, orderBy: { id: "asc" } },
        },
      });
      return { returned, reread };
    }
    case "upsertNotePoly": {
      const targetWrite =
        cmd.targetKind === "none"
          ? undefined
          : {
              connect: {
                type: cmd.targetKind,
                where: { id: cmd.targetId },
              },
            };
      const returned = await client.note.upsert({
        where: { id: cmd.noteId },
        create: {
          id: cmd.noteId,
          text: cmd.text,
          ...(targetWrite !== undefined ? { target: targetWrite } : {}),
        },
        update: {
          text: cmd.text,
          target:
            targetWrite !== undefined ? targetWrite : { disconnect: true },
        },
        select: { id: true, text: true },
      });
      const reread = await client.note.findUnique({
        where: { id: cmd.noteId },
        select: { id: true, text: true },
      });
      return { returned, reread };
    }
    case "deleteOrg":
      await client.org.delete({ where: { id: cmd.orgId } });
      return {};
    case "deleteGuarded":
      await client.guarded.delete({ where: { id: cmd.id } });
      return {};
    default: {
      const _never: never = cmd;
      throw new Error(String(_never));
    }
  }
}

interface DockerDnwRun {
  readonly outcomes: readonly boolean[];
  readonly finalSnapshot: DnwSnapshot;
  readonly returnedMismatch: string | null;
  readonly failedMutationLeak: string | null;
}

function expectedRefusal(error: unknown, cmd: DnwCmd, before: DnwSnapshot) {
  if (
    cmd.kind === "deleteGuarded" ||
    ("orgId" in cmd && !before.orgs.some((org) => org.id === cmd.orgId))
  ) {
    return error instanceof NotFoundError;
  }
  if (cmd.kind === "deleteOrg") {
    return (
      error instanceof ForeignKeyError &&
      before.guarded.some((row) => row.orgId === cmd.orgId)
    );
  }
  return (
    error instanceof NestedWriteError &&
    error.code === VibORMErrorCode.NESTED_WRITE_FAILED
  );
}

async function runDnwHistory(
  client: DnwClient,
  commands: readonly DnwCmd[]
): Promise<DockerDnwRun> {
  await resetAndSeedDnw(client);
  const outcomes: boolean[] = [];
  let returnedMismatch: string | null = null;
  let failedMutationLeak: string | null = null;

  for (let i = 0; i < commands.length; i++) {
    const cmd = commands[i]!;
    const before = await readDnwSnapshot(client);
    try {
      const res = await execDnwLive(client, cmd);
      outcomes.push(true);
      if (
        res.returned !== undefined &&
        differs("ret", "returned === reread", res.returned, res.reread) !==
          undefined &&
        returnedMismatch === null
      ) {
        returnedMismatch = `step ${i} (${cmd.kind}): returned !== findUnique`;
      }
    } catch (error) {
      if (!expectedRefusal(error, cmd, before)) throw error;
      outcomes.push(false);
      const after = await readDnwSnapshot(client);
      if (
        differs("fail", "unchanged on failure", after, before) !== undefined &&
        failedMutationLeak === null
      ) {
        failedMutationLeak = `step ${i} (${cmd.kind}): failed write mutated tables`;
      }
    }
  }
  return {
    outcomes,
    finalSnapshot: await readDnwSnapshot(client),
    returnedMismatch,
    failedMutationLeak,
  };
}

const BUG_A_DOCKER_HISTORY: readonly DnwCmd[] = [
  {
    kind: "updateOrgCompoundKids",
    orgId: "o|1",
    title: "Alpha",
    updates: [
      { a: "x|y", b: "z", v: 11 },
      { a: "x", b: "y|z", v: 22 },
    ],
    upserts: [{ a: "|", b: "null", createV: 105, updateV: 205 }],
    deletes: [],
  },
  {
    kind: "updateOrgTags",
    orgId: "o|1",
    mode: "connectOrCreate",
    tagIds: ["t|new"],
  },
  {
    kind: "upsertNotePoly",
    noteId: "n|2",
    text: "hi",
    targetKind: "person",
    targetId: "p|1",
  },
  { kind: "deleteOrg", orgId: "o2" }, // fails restrict
  { kind: "deleteGuarded", id: "g1" },
  { kind: "deleteOrg", orgId: "o2" }, // succeeds
];

// =============================================================================
// 2. Concurrent Auto-View Group Writes Schema
// =============================================================================

const cvSale = s
  .model({
    id: s.string().id(),
    shopId: s.string(),
    status: s.string(),
    amount: s.int(),
  })
  .map("dcv_sales");

const cvPaid = s
  .view(() => cvSale, {
    where: { status: "paid" },
    select: { id: true, shopId: true, amount: true },
  })
  .materialized({ refresh: "auto" })
  .map("dcv_paid");

const cvByShop = s
  .view(() => cvSale, {
    where: { status: "paid" },
    by: ["shopId"],
    _count: true,
    _sum: { amount: true },
  })
  .materialized({ refresh: "auto" })
  .map("dcv_by_shop");

const pgViewSchema = { sale: cvSale, paid: cvPaid, byShop: cvByShop };
const mysqlViewSchema = { sale: cvSale, paid: cvPaid };

interface ConcurrentViewSpec {
  readonly workers: number;
  readonly moveCount: number;
  readonly baseAmount: number;
}

interface ViewResult {
  readonly ok: boolean;
  readonly rows: readonly { id: string; shopId: string; amount: number }[];
}

const concurrentViewSpecArb: fc.Arbitrary<ConcurrentViewSpec> = fc.record({
  workers: fc.integer({ min: 2, max: 6 }),
  moveCount: fc.integer({ min: 1, max: 3 }),
  baseAmount: fc.integer({ min: 1, max: 50 }),
});

// =============================================================================
// Docker Suites
// =============================================================================

describeDocker("docker: nested-writes-mysql & concurrent auto-views", () => {
  oracleProperty<
    readonly DnwCmd[],
    {
      readonly outcomes: readonly boolean[];
      readonly finalSnapshot: DnwSnapshot;
    }
  >({
    id: "viborm.docker.nested-writes-pg-mysql-parity",
    law: {
      statement:
        "Nested writes with hostile composite PKs, M2M, explicit through junctions, polymorphic relations, and onDelete actions produce identical outcomes, returned rows === findUnique re-reads, and final tables on real PostgreSQL 16 (with RETURNING), MySQL 8.4 (without RETURNING), and the pure JS reference model.",
      authority:
        "docs/content/docs/client/nested-writes.mdx — atomic nested writes and connection management",
      limits:
        "Requires PG_TEST_CONNECTION_STRING and MYSQL_TEST_CONNECTION_STRING.",
    },
    owns: [
      "src/query-engine/raptor3/write/store.ts",
      "src/query-engine/raptor3/write/verbs.ts",
    ],
    histories: {
      fixed: [
        {
          name: "bug-a-hostile-compound-keys-and-restrict-on-mysql",
          history: BUG_A_DOCKER_HISTORY,
        },
      ],
      arbitrary: dnwHistoryArb,
      fixedSeeds: [20_260_908],
      runs: 10,
      bases: 2,
      states: [
        "compoundKeyPipeCollision",
        "throughJunctionWrite",
        "polymorphicUpsert",
        "restrictDeleteRefused",
      ],
      constructed: [
        {
          name: "pipe-collision-and-restrict-on-base",
          enters: ["compoundKeyPipeCollision", "restrictDeleteRefused"],
          build: (base) => [
            {
              kind: "updateOrgCompoundKids",
              orgId: "o|1",
              title: "Alpha",
              updates: [
                { a: "x|y", b: "z", v: 11 },
                { a: "x", b: "y|z", v: 22 },
              ],
              deletes: [],
              upserts: [],
            },
            { kind: "deleteOrg", orgId: "o2" },
            ...base.slice(0, 5),
          ],
        },
        {
          name: "through-and-polymorphic-on-base",
          enters: ["throughJunctionWrite", "polymorphicUpsert"],
          build: (base) => [
            {
              kind: "updateOrgMembers",
              orgId: "o|1",
              mode: "set",
              personIds: ["p|1", "p2"],
            },
            {
              kind: "upsertNotePoly",
              noteId: "n1",
              text: "hi",
              targetKind: "person",
              targetId: "p|1",
            },
            ...base.slice(0, 5),
          ],
        },
      ],
    },
    model: (commands) => {
      let st = initialModel();
      const outcomes: boolean[] = [];
      for (const cmd of commands) {
        const next = applyDnwToModel(st, cmd);
        outcomes.push(next.ok);
        if (next.ok) st = next.state;
      }
      return { outcomes, finalSnapshot: snapshotModel(st) };
    },
    driver: async (commands, observe) => {
      const pgRes = await withIsolatedPgNamespace(async ({ driver }) => {
        const client = createClient({
          schema: dnwSchema,
          driver: driver as PgDriver,
        });
        await push(client);
        return runDnwHistory(client, commands);
      });
      const mysqlRes = await withIsolatedMysqlDatabase(async ({ driver }) => {
        const client = createClient({
          schema: dnwSchema,
          driver: driver as MySQL2Driver,
        });
        await push(client);
        return runDnwHistory(client, commands);
      });
      let modelSt = initialModel();
      for (let i = 0; i < commands.length; i++) {
        const cmd = commands[i]!;
        const ok = pgRes.outcomes[i] === true;
        const isRestrictBlocked =
          cmd.kind === "deleteOrg" &&
          modelSt.orgs.has(cmd.orgId) &&
          [...modelSt.guarded.values()].some((g) => g.orgId === cmd.orgId);
        const step = applyDnwToModel(modelSt, cmd);
        if (step.ok) modelSt = step.state;
        if (
          ok &&
          cmd.kind === "updateOrgCompoundKids" &&
          cmd.updates.some((u) => u.a === "x|y" && u.b === "z") &&
          cmd.updates.some((u) => u.a === "x" && u.b === "y|z")
        ) {
          observe("reach", "compoundKeyPipeCollision");
        }
        if (ok && cmd.kind === "updateOrgMembers") {
          observe("reach", "throughJunctionWrite");
        }
        if (ok && cmd.kind === "upsertNotePoly") {
          observe("reach", "polymorphicUpsert");
        }
        if (!ok && isRestrictBlocked) {
          observe("reach", "restrictDeleteRefused");
        }
      }
      observe("postgres", pgRes);
      observe("mysql", mysqlRes);
    },
    check: (_commands, observations, expected) => {
      for (const dialect of ["postgres", "mysql"] as const) {
        const actual = observations.find((o) => o.checkpoint === dialect)
          ?.value as DockerDnwRun | undefined;
        if (!actual) {
          return violation(
            dialect,
            `missing ${dialect} observation`,
            "PG === MySQL === pure JS model"
          );
        }
        if (actual.returnedMismatch !== null) {
          return violation(
            dialect,
            actual.returnedMismatch,
            "PG === MySQL === pure JS model"
          );
        }
        if (actual.failedMutationLeak !== null) {
          return violation(
            dialect,
            actual.failedMutationLeak,
            "PG === MySQL === pure JS model"
          );
        }
        const diff = differs(
          dialect,
          "PG === MySQL === pure JS model",
          { outcomes: actual.outcomes, finalSnapshot: actual.finalSnapshot },
          expected
        );
        if (diff) return diff;
      }
      return pass;
    },
    calibrations: [
      {
        name: "rejects swapped compound-key target row on MySQL without RETURNING",
        law: "PG === MySQL === pure JS model",
        history: { fixed: "bug-a-hostile-compound-keys-and-restrict-on-mysql" },
        corrupt: (trace) =>
          trace.map((o) => {
            if (o.checkpoint !== "mysql") return o;
            const run = o.value as DockerDnwRun;
            return {
              ...o,
              value: {
                ...run,
                finalSnapshot: {
                  ...run.finalSnapshot,
                  kids: run.finalSnapshot.kids.map((k) =>
                    k.a === "x" && k.b === "y|z" ? { ...k, v: 2 } : k
                  ),
                },
              },
            };
          }),
      },
    ],
  });

  oracleProperty<
    ConcurrentViewSpec,
    { readonly pg: ViewResult; readonly mysql: ViewResult }
  >({
    id: "viborm.docker.concurrent-auto-view-group-writes",
    law: {
      statement:
        "Concurrent creates and moves persist the expected sales. The auto view matches the source and recomputation preserves its contents on PostgreSQL and MySQL.",
      authority:
        "docs/content/docs/schema/views.mdx — Kept current by triggers and Refreshing",
      limits:
        "MySQL supports row-level auto views; PostgreSQL supports both grouped and filtered auto views.",
    },
    owns: ["src/migrations/drivers/sql.ts"],
    histories: {
      fixed: [
        {
          name: "concurrent-6-writers-shared-group",
          history: { workers: 6, moveCount: 2, baseAmount: 10 },
        },
      ],
      arbitrary: concurrentViewSpecArb,
      fixedSeeds: [20_260_909],
      runs: 6,
      bases: 2,
      states: ["concurrentGroupCreatesAndMoves"],
      constructed: [
        {
          name: "concurrent-6-writers-on-base",
          enters: ["concurrentGroupCreatesAndMoves"],
          build: (base) => ({ ...base, workers: 6, moveCount: 2 }),
        },
      ],
    },
    model: (spec) => {
      const rows = Array.from({ length: spec.workers }, (_, i) => ({
        id: `w${i}`,
        shopId: i < spec.moveCount ? "g-other" : "g-shared",
        amount: spec.baseAmount * (i < spec.moveCount ? 2 : 1) + i,
      }));
      return { pg: { ok: true, rows }, mysql: { ok: true, rows } };
    },
    driver: async (spec, observe) => {
      const pg = await withIsolatedPgNamespace(
        async ({ driver }) => {
          const client = createClient({
            schema: pgViewSchema,
            driver: driver as PgDriver,
          });
          await push(client);

          // Concurrent creates into the exact same group ("g-shared")
          await Promise.all(
            Array.from({ length: spec.workers }, (_, i) =>
              client.sale.create({
                data: {
                  id: `w${i}`,
                  shopId: "g-shared",
                  status: "paid",
                  amount: spec.baseAmount + i,
                },
              })
            )
          );
          // Concurrent moves of a subset out of g-shared -> g-other
          await Promise.all(
            Array.from(
              { length: Math.min(spec.moveCount, spec.workers) },
              (_, i) =>
                client.sale.update({
                  where: { id: `w${i}` },
                  data: { shopId: "g-other", amount: spec.baseAmount * 2 + i },
                })
            )
          );

          const autoGroups = await client.byShop.findMany({
            orderBy: { shopId: "asc" },
          });
          const liveGroups = (
            await client.sale.groupBy({
              where: { status: "paid" },
              by: ["shopId"],
              _count: true,
              _sum: { amount: true },
              orderBy: { shopId: "asc" },
            })
          ).map((g) => ({
            shopId: g.shopId,
            count: Number(g._count),
            sumAmount: g._sum.amount === null ? null : Number(g._sum.amount),
          }));
          const normAuto = autoGroups.map((g) => ({
            shopId: g.shopId,
            count: Number(g.count),
            sumAmount: g.sumAmount === null ? null : Number(g.sumAmount),
          }));
          await client.byShop.$refresh();
          const afterRefresh = (
            await client.byShop.findMany({ orderBy: { shopId: "asc" } })
          ).map((g) => ({
            shopId: g.shopId,
            count: Number(g.count),
            sumAmount: g.sumAmount === null ? null : Number(g.sumAmount),
          }));
          const rows = await client.sale.findMany({
            where: { status: "paid" },
            orderBy: { id: "asc" },
            select: { id: true, shopId: true, amount: true },
          });
          return {
            rows,
            ok:
              JSON.stringify(normAuto) === JSON.stringify(liveGroups) &&
              JSON.stringify(afterRefresh) === JSON.stringify(normAuto),
          };
        },
        { maxConnections: 8 }
      );

      const mysql = await withIsolatedMysqlDatabase(
        async ({ driver }) => {
          const client = createClient({
            schema: mysqlViewSchema,
            driver: driver as MySQL2Driver,
          });
          await push(client);

          await Promise.all(
            Array.from({ length: spec.workers }, (_, i) =>
              client.sale.create({
                data: {
                  id: `w${i}`,
                  shopId: "g-shared",
                  status: "paid",
                  amount: spec.baseAmount + i,
                },
              })
            )
          );
          await Promise.all(
            Array.from(
              { length: Math.min(spec.moveCount, spec.workers) },
              (_, i) =>
                client.sale.update({
                  where: { id: `w${i}` },
                  data: { shopId: "g-other", amount: spec.baseAmount * 2 + i },
                })
            )
          );

          const autoPaid = await client.paid.findMany({
            orderBy: { id: "asc" },
          });
          const livePaid = await client.sale.findMany({
            where: { status: "paid" },
            orderBy: { id: "asc" },
            select: { id: true, shopId: true, amount: true },
          });
          await client.paid.$refresh();
          const afterRefresh = await client.paid.findMany({
            orderBy: { id: "asc" },
          });
          return {
            rows: livePaid,
            ok:
              JSON.stringify(autoPaid) === JSON.stringify(livePaid) &&
              JSON.stringify(afterRefresh) === JSON.stringify(autoPaid),
          };
        },
        { connectionLimit: 8 }
      );

      if (
        [pg, mysql].every(
          ({ ok, rows }) =>
            ok &&
            rows.length === spec.workers &&
            rows.length >= 2 &&
            rows.some((row) => row.shopId === "g-other")
        )
      )
        observe("reach", "concurrentGroupCreatesAndMoves");
      observe("result", { pg, mysql });
    },
    check: (_spec, observations, expected) => {
      const actual = observations.find((o) => o.checkpoint === "result")?.value;
      return (
        differs(
          "result",
          "concurrent auto-view group writes match live source",
          actual,
          expected
        ) ?? pass
      );
    },
    calibrations: [
      {
        name: "rejects lost sales even when both auto-views agree with their sources",
        law: "concurrent auto-view group writes match live source",
        history: { fixed: "concurrent-6-writers-shared-group" },
        corrupt: (trace) =>
          trace.map((o) =>
            o.checkpoint === "result"
              ? {
                  ...o,
                  value: {
                    pg: { ok: true, rows: [] },
                    mysql: { ok: true, rows: [] },
                  },
                }
              : o
          ),
      },
    ],
  });
});

test.skipIf(!MYSQL_DOCKER_URL)(
  "MySQL atomic writes abort before storing an out-of-domain row",
  async () => {
    await withIsolatedMysqlDatabase(
      async ({ driver }) => {
        const counter = s.model({
          id: s.string().id(),
          regular: s.int(),
          wide: s.int({ db: "mysql", type: "BIGINT(20)" }),
          tiny: s.int({ db: "mysql", type: "TINYINT(3) UNSIGNED" }),
          yr: s.int(MYSQL.INT.YEAR),
          i: s.int(MYSQL.BIGINT.BIGINT),
          b: s.bigInt(),
          n: s.number(),
        });
        const db = createClient({ schema: { counter }, driver });
        await push(db);
        const seed = {
          id: "b",
          regular: 2_147_483_647,
          wide: 2_147_483_647,
          tiny: 255,
          yr: 2155,
          i: Number.MAX_SAFE_INTEGER,
          b: -9223372036854775808n,
          n: 1e308,
        };
        const data = [
          {
            id: "a",
            regular: 0,
            wide: 0,
            tiny: 0,
            yr: 2000,
            i: 0,
            b: 0n,
            n: 0,
          },
          seed,
        ];
        await db.counter.createMany({ data });
        const where = { id: "b" };
        const completed: Witness[] = [];
        for (const mode of ["", "STRICT_TRANS_TABLES"]) {
          await db.$executeRawUnsafe(`SET SESSION sql_mode = '${mode}'`);
          const [session] = await db.$queryRawUnsafe<{ activeMode: string }>(
            "SELECT @@SESSION.sql_mode AS activeMode"
          );
          expect(session?.activeMode).toBe(mode);
          const policy = session?.activeMode ? "strict" : "permissive";
          // Integer division must truncate exactly, even just below an integer.
          await db.counter.update({
            where,
            data: {
              wide: { increment: 1 },
              i: { divide: 3 },
              b: { divide: 3n },
              n: { divide: 2 },
            },
          });
          expect(await db.counter.findUnique({ where })).toEqual({
            ...seed,
            wide: 2_147_483_648,
            i: Math.trunc(seed.i / 3),
            b: seed.b / 3n,
            n: seed.n / 2,
          });
          await db.counter.update({
            where,
            data: { wide: seed.wide, i: seed.i, b: seed.b, n: seed.n },
          });
          const select = { id: true } as const;
          for (const [fault, change] of Object.entries({
            intIncrement: { regular: { increment: 1 } },
            tinyIncrement: { tiny: { increment: 1 } },
            yearIncrement: { yr: { increment: 1 } },
            yearGap: { yr: { decrement: 2154 } },
            unsafeIncrement: { i: { increment: 1 } },
            unsafeProduct: { i: { multiply: 2 } },
            bigintUnderflow: { b: { decrement: 1n } },
            bigintDivision: { b: { divide: -1n } },
            infinity: { n: { multiply: 2 } },
            zeroDivisor: { n: { divide: 0 } },
          })) {
            for (const [verb, write] of Object.entries({
              updateMany: () => db.counter.updateMany({ data: change }),
              update: () => db.counter.update({ where, data: change, select }),
              upsert: () =>
                db.counter.upsert({
                  where,
                  create: seed,
                  update: change,
                  select,
                }),
            })) {
              const operation = write();
              if (fault === "zeroDivisor") {
                await expect(operation).rejects.toSatisfy(
                  (error: unknown) =>
                    error instanceof ValidationError &&
                    error.code === VibORMErrorCode.VALIDATION_FAILED
                );
              } else {
                await expect(operation).rejects.toSatisfy(
                  (error: unknown) =>
                    error instanceof QueryError &&
                    error.code === VibORMErrorCode.QUERY_OUT_OF_RANGE
                );
              }
              expect(
                await db.counter.findMany({ orderBy: { id: "asc" } })
              ).toEqual(data);
              completed.push([policy, verb, fault]);
            }
          }
        }
        expect(
          missingCombinations(
            [
              ["strict", "permissive"],
              ["update", "updateMany", "upsert"],
              [
                "intIncrement",
                "tinyIncrement",
                "yearIncrement",
                "yearGap",
                "unsafeIncrement",
                "unsafeProduct",
                "bigintUnderflow",
                "bigintDivision",
                "infinity",
                "zeroDivisor",
              ],
            ],
            completed,
            [
              ["permissive", "updateMany", "tinyIncrement"],
              ["permissive", "upsert", "yearIncrement"],
              ["permissive", "update", "unsafeIncrement"],
            ]
          )
        ).toEqual([]);
      },
      { connectionLimit: 1 }
    );
  }
);
