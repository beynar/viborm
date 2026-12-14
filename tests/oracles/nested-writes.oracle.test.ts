import { SQLiteAdapter } from "@adapters/databases/sqlite/sqlite-adapter";
import {
  createClient,
  type VibORMClient,
  type VibORMConfig,
} from "@client/client";
import { PGliteDriver } from "@drivers/pglite";
import { SQLite3Driver } from "@drivers/sqlite3";
import {
  NestedWriteError,
  NotFoundError,
  QueryEngineError,
  UniqueConstraintError,
  ValidationError,
  VibORMErrorCode,
} from "@errors";
import "@migrations/dialects/postgres";
import "@migrations/dialects/sqlite";
import { pushV1 as push } from "@migrations/push-v1";
import { EngineSchema } from "@query-engine/raptor3/shared/schema";
import { SqlQueries } from "@query-engine/raptor3/shared/sql-queries";
import { bindMembership } from "@query-engine/raptor3/shared/storage";
import { s } from "@schema";
import { sql } from "@sql";
import { permissions } from "@src/permissions";
import {
  differs,
  type Observation,
  oracleProperty,
  pass,
  violation,
} from "@tanstack/oracles";
import {
  adversarialBytes,
  adversarialDocument,
} from "@tests/fixtures/adversarial-values";
import {
  formatObservedProductionError,
  hasErrorIdentity,
  isObservedProductionError,
  type ObservedProductionError,
  observeProductionError,
  runObserved,
} from "@tests/fixtures/oracle-error-observation";
import { openTestPGlite } from "@tests/fixtures/pglite-lifecycle";
import v from "@validation/primitives/v";
import fc from "fast-check";
import { expect, test } from "vitest";

/**
 * Oracle Suite — Raptor 3 Write Engine Nested Writes Differential
 * (`PGlite === SQLite3 === Pure JS Reference Model`).
 *
 * Covers:
 * - Compound PKs with hostile delimiter/quote/Unicode keys (`|`, `null`, `""`, `1`, `a:b`, `q"u`, `é✨`)
 * - Required & optional FKs, self-relation, implicit M2M, explicit `through` junction, polymorphic `toOne`
 * - `onDelete`: `cascade`, `setNull`, `restrict`
 * - Verbs: `create`, `update`, `upsert`, `delete`, `connect`, `connectOrCreate`, `disconnect`, `set`
 *
 * Laws:
 * 1. Final state of all tables on PGlite and SQLite3 matches the pure JS model.
 * 2. Every write's returned row equals a fresh `findUnique` re-read.
 * 3. Any failing write leaves every table strictly unchanged.
 * 4. One nested write equals the equivalent sequence of flat writes inside `$transaction`.
 */

// =============================================================================
// Shared PGlite lifecycle (one instance per file, < 2560 MiB)
// =============================================================================

let sharedPg: ReturnType<typeof openTestPGlite> | undefined;
let nsSeq = 0;

function getPglite() {
  if (sharedPg === undefined) {
    sharedPg = openTestPGlite();
  }
  return sharedPg;
}

function nextNs(prefix: string): string {
  nsSeq += 1;
  return `${prefix}_${nsSeq}`;
}

// =============================================================================
// Schema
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
    notes: s.toMany(() => note).name("noteTarget"),
  })
  .map("nw_orgs");

const person = s
  .model({
    id: s.string().id(),
    name: s.string(),
    orgs: s.toMany(() => org).name("orgMembers"),
    ledKids: s.toMany(() => kid),
    guarded: s.toMany(() => guarded),
    notes: s.toMany(() => note).name("noteTarget"),
  })
  .map("nw_persons");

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
  .map("nw_memberships");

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
  .map("nw_kids");

const tag = s
  .model({
    id: s.string().id(),
    label: s.string(),
    orgs: s.toMany(() => org),
  })
  .map("nw_tags");

const guarded = s
  .model({
    id: s.string().id(),
    ownerId: s.string(),
    owner: s
      .toOne(() => person)
      .fields("ownerId")
      .references("id")
      .onDelete("restrict"),
  })
  .map("nw_guarded");

const note = s
  .model({
    id: s.string().id(),
    text: s.string(),
    target: s
      .toOne({ org: () => org, person: () => person })
      .name("noteTarget")
      .optional(),
  })
  .map("nw_notes");

const nwSchema = { org, person, membership, kid, tag, guarded, note };
type NwClient = VibORMClient<VibORMConfig<typeof nwSchema>>;

// =============================================================================
// Hostile Key Pool & Command Grammar (100% shrinkable)
// =============================================================================

const HOSTILE_PART_A = [
  "x|y",
  "x",
  "|",
  "null",
  "",
  "1",
  "a:b",
  'q"u',
  "é✨",
] as const;
const HOSTILE_PART_B = [
  "z",
  "y|z",
  "|",
  "null",
  "",
  "1",
  "a:b",
  'q"u',
  "é✨",
] as const;
const ORG_IDS = ["o|1", "o2", "null", "o:3"] as const;
const PERSON_IDS = ["p|1", "p2", "p:3"] as const;
const TAG_IDS = ["t|1", "t2", "t:3"] as const;
const NOTE_IDS = ["n1", "n2", "n3", "n4"] as const;
const GUARDED_IDS = ["g1", "g2"] as const;

type KidKey = { readonly a: string; readonly b: string };

type NwCommand =
  | {
      readonly kind: "createOrgWithKids";
      readonly id: string;
      readonly title: string;
      readonly parentOrgId: string | null;
      readonly kids: readonly {
        readonly a: string;
        readonly b: string;
        readonly v: number;
      }[];
      readonly connectTagIds: readonly string[];
      readonly createNoteId: string | null;
    }
  | {
      readonly kind: "updateOrgCompoundKids";
      readonly orgId: string;
      readonly title: string;
      readonly updates: readonly {
        readonly a: string;
        readonly b: string;
        readonly v: number;
      }[];
      readonly deletes: readonly KidKey[];
      readonly upserts: readonly {
        readonly a: string;
        readonly b: string;
        readonly createV: number;
        readonly updateV: number;
      }[];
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
      readonly kind: "updateKidLead";
      readonly a: string;
      readonly b: string;
      readonly leadMode: "connect" | "disconnect" | "create";
      readonly personId: string;
    }
  | {
      readonly kind: "createGuarded";
      readonly id: string;
      readonly ownerId: string;
    }
  | {
      readonly kind: "deleteOrg";
      readonly id: string;
    }
  | {
      readonly kind: "deletePerson";
      readonly id: string;
    };

// =============================================================================
// Pure JS Relational Reference Model (imports nothing from src/query-engine)
// =============================================================================

interface OrgRow {
  readonly id: string;
  readonly title: string;
  readonly parentOrgId: string | null;
}
interface PersonRow {
  readonly id: string;
  readonly name: string;
}
interface MembershipRow {
  readonly orgId: string;
  readonly personId: string;
  readonly role: string;
}
interface KidRow {
  readonly a: string;
  readonly b: string;
  readonly orgId: string;
  readonly leadId: string | null;
  readonly v: number;
}
interface TagRow {
  readonly id: string;
  readonly label: string;
}
interface GuardedRow {
  readonly id: string;
  readonly ownerId: string;
}
interface NoteRow {
  readonly id: string;
  readonly text: string;
  readonly targetKind: "org" | "person" | null;
  readonly targetId: string | null;
}

interface DbSnapshot {
  readonly orgs: readonly OrgRow[];
  readonly persons: readonly PersonRow[];
  readonly memberships: readonly MembershipRow[];
  readonly kids: readonly KidRow[];
  readonly tags: readonly TagRow[];
  readonly orgTags: readonly {
    readonly orgId: string;
    readonly tagId: string;
  }[];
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

function cloneState(s0: ModelState): ModelState {
  return {
    orgs: new Map(s0.orgs),
    persons: new Map(s0.persons),
    memberships: new Map(s0.memberships),
    kids: new Map(s0.kids),
    tags: new Map(s0.tags),
    orgTags: new Set(s0.orgTags),
    guarded: new Map(s0.guarded),
    notes: new Map(s0.notes),
  };
}

function createInitialModelState(): ModelState {
  const st: ModelState = {
    orgs: new Map(),
    persons: new Map(),
    memberships: new Map(),
    kids: new Map(),
    tags: new Map(),
    orgTags: new Set(),
    guarded: new Map(),
    notes: new Map(),
  };
  // Seed baseline entities so every verb succeeds often (>= 20%)
  st.persons.set("p|1", { id: "p|1", name: "Alice" });
  st.persons.set("p2", { id: "p2", name: "Bob" });
  st.tags.set("t|1", { id: "t|1", label: "tag-t|1" });
  st.tags.set("t2", { id: "t2", label: "tag-t2" });
  st.orgs.set("o|1", { id: "o|1", title: "Root", parentOrgId: null });
  st.orgTags.add(encKey("o|1", "t|1"));
  st.orgTags.add(encKey("o|1", "t2"));
  st.memberships.set(encKey("o|1", "p|1"), {
    orgId: "o|1",
    personId: "p|1",
    role: "member",
  });
  st.memberships.set(encKey("o|1", "p2"), {
    orgId: "o|1",
    personId: "p2",
    role: "member",
  });
  st.kids.set(encKey("x|y", "z"), {
    a: "x|y",
    b: "z",
    orgId: "o|1",
    leadId: "p|1",
    v: 1,
  });
  st.kids.set(encKey("x", "y|z"), {
    a: "x",
    b: "y|z",
    orgId: "o|1",
    leadId: null,
    v: 2,
  });
  return st;
}

const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function snapshotModel(st: ModelState): DbSnapshot {
  const orgTags = [...st.orgTags]
    .map((k) => {
      const [orgId, tagId] = decKey(k);
      return { orgId, tagId };
    })
    .sort((x, y) => cmpStr(x.orgId, y.orgId) || cmpStr(x.tagId, y.tagId));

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
    orgTags,
    guarded: [...st.guarded.values()].sort((x, y) => cmpStr(x.id, y.id)),
    notes: [...st.notes.values()].sort((x, y) => cmpStr(x.id, y.id)),
  };
}

class ModelRefusal extends Error {}

function applyCommandToModel(
  st0: ModelState,
  cmd: NwCommand
): { readonly state: ModelState; readonly ok: boolean } {
  const st = cloneState(st0);
  try {
    switch (cmd.kind) {
      case "createOrgWithKids": {
        if (st.orgs.has(cmd.id)) throw new ModelRefusal("dup org");
        if (
          cmd.parentOrgId !== null &&
          (cmd.parentOrgId === cmd.id || !st.orgs.has(cmd.parentOrgId))
        ) {
          throw new ModelRefusal("missing parentOrg");
        }
        st.orgs.set(cmd.id, {
          id: cmd.id,
          title: cmd.title,
          parentOrgId: cmd.parentOrgId,
        });
        for (const k of cmd.kids) {
          const kk = encKey(k.a, k.b);
          if (st.kids.has(kk)) throw new ModelRefusal("dup kid");
          st.kids.set(kk, {
            a: k.a,
            b: k.b,
            orgId: cmd.id,
            leadId: null,
            v: k.v,
          });
        }
        for (const tid of cmd.connectTagIds) {
          if (!st.tags.has(tid)) throw new ModelRefusal("missing tag");
          st.orgTags.add(encKey(cmd.id, tid));
        }
        if (cmd.createNoteId !== null) {
          if (st.notes.has(cmd.createNoteId))
            throw new ModelRefusal("dup note");
          st.notes.set(cmd.createNoteId, {
            id: cmd.createNoteId,
            text: `note-for-${cmd.id}`,
            targetKind: "org",
            targetId: cmd.id,
          });
        }
        break;
      }

      case "updateOrgCompoundKids": {
        const curOrg = st.orgs.get(cmd.orgId);
        if (!curOrg) throw new ModelRefusal("missing org");
        st.orgs.set(cmd.orgId, { ...curOrg, title: cmd.title });

        // Documented order in src/query-engine/raptor3/write/verbs.ts:141:
        // delete executes first, then update and upsert.
        for (const d of cmd.deletes) {
          const kk = encKey(d.a, d.b);
          const curKid = st.kids.get(kk);
          if (!curKid || curKid.orgId !== cmd.orgId) {
            throw new ModelRefusal("missing kid for delete");
          }
          st.kids.delete(kk);
        }
        for (const u of cmd.updates) {
          const kk = encKey(u.a, u.b);
          const curKid = st.kids.get(kk);
          if (!curKid || curKid.orgId !== cmd.orgId) {
            throw new ModelRefusal("missing kid for update");
          }
          st.kids.set(kk, { ...curKid, v: u.v });
        }
        for (const up of cmd.upserts) {
          const kk = encKey(up.a, up.b);
          const curKid = st.kids.get(kk);
          if (curKid) {
            if (curKid.orgId !== cmd.orgId) {
              // Key exists on a different org: upsert creates -> unique violation
              throw new ModelRefusal("kid owned by other org");
            }
            st.kids.set(kk, { ...curKid, v: up.updateV });
          } else {
            st.kids.set(kk, {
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
        if (!st.orgs.has(cmd.orgId)) throw new ModelRefusal("missing org");
        if (cmd.mode === "connect") {
          for (const tid of cmd.tagIds) {
            if (!st.tags.has(tid)) throw new ModelRefusal("missing tag");
            st.orgTags.add(encKey(cmd.orgId, tid));
          }
        } else if (cmd.mode === "connectOrCreate") {
          for (const tid of cmd.tagIds) {
            if (!st.tags.has(tid)) {
              st.tags.set(tid, { id: tid, label: `tag-${tid}` });
            }
            st.orgTags.add(encKey(cmd.orgId, tid));
          }
        } else if (cmd.mode === "disconnect") {
          // Documented in src/query-engine/raptor3/write/verbs.ts:157:
          // to-many disconnect requires each named member to be currently linked.
          for (const tid of dedup(cmd.tagIds)) {
            const lk = encKey(cmd.orgId, tid);
            if (!st.orgTags.has(lk)) throw new ModelRefusal("unlinked tag");
            st.orgTags.delete(lk);
          }
        } else {
          // set: validate all exist, replace links for this org
          for (const tid of cmd.tagIds) {
            if (!st.tags.has(tid))
              throw new ModelRefusal("missing tag for set");
          }
          for (const entry of [...st.orgTags]) {
            const [oid] = decKey(entry);
            if (oid === cmd.orgId) st.orgTags.delete(entry);
          }
          for (const tid of cmd.tagIds) {
            st.orgTags.add(encKey(cmd.orgId, tid));
          }
        }
        break;
      }

      case "updateOrgMembers": {
        if (!st.orgs.has(cmd.orgId)) throw new ModelRefusal("missing org");
        if (cmd.mode === "connect") {
          for (const pid of cmd.personIds) {
            if (!st.persons.has(pid)) throw new ModelRefusal("missing person");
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
          // Documented in src/query-engine/raptor3/write/verbs.ts:157:
          // to-many disconnect requires each named member to be currently linked.
          for (const pid of dedup(cmd.personIds)) {
            const mk = encKey(cmd.orgId, pid);
            if (!st.memberships.has(mk)) {
              throw new ModelRefusal("unlinked member");
            }
            st.memberships.delete(mk);
          }
        } else {
          for (const pid of cmd.personIds) {
            if (!st.persons.has(pid)) {
              throw new ModelRefusal("missing person for set");
            }
          }
          const keep = new Set(cmd.personIds);
          for (const [mk, row] of [...st.memberships.entries()]) {
            if (row.orgId === cmd.orgId && !keep.has(row.personId)) {
              st.memberships.delete(mk);
            }
          }
          for (const pid of cmd.personIds) {
            const mk = encKey(cmd.orgId, pid);
            if (!st.memberships.has(mk)) {
              st.memberships.set(mk, {
                orgId: cmd.orgId,
                personId: pid,
                role: "member",
              });
            }
          }
        }
        break;
      }

      case "upsertNotePoly": {
        if (cmd.targetKind === "org" && !st.orgs.has(cmd.targetId)) {
          throw new ModelRefusal("missing poly org target");
        }
        if (cmd.targetKind === "person" && !st.persons.has(cmd.targetId)) {
          throw new ModelRefusal("missing poly person target");
        }
        const targetKind = cmd.targetKind === "none" ? null : cmd.targetKind;
        const targetId = cmd.targetKind === "none" ? null : cmd.targetId;
        st.notes.set(cmd.noteId, {
          id: cmd.noteId,
          text: cmd.text,
          targetKind,
          targetId,
        });
        break;
      }

      case "updateKidLead": {
        const kk = encKey(cmd.a, cmd.b);
        const curKid = st.kids.get(kk);
        if (!curKid) throw new ModelRefusal("missing kid");
        if (cmd.leadMode === "connect") {
          if (!st.persons.has(cmd.personId)) {
            throw new ModelRefusal("missing lead person");
          }
          st.kids.set(kk, { ...curKid, leadId: cmd.personId });
        } else if (cmd.leadMode === "disconnect") {
          st.kids.set(kk, { ...curKid, leadId: null });
        } else {
          if (st.persons.has(cmd.personId)) {
            throw new ModelRefusal("dup person create");
          }
          st.persons.set(cmd.personId, {
            id: cmd.personId,
            name: `Person-${cmd.personId}`,
          });
          st.kids.set(kk, { ...curKid, leadId: cmd.personId });
        }
        break;
      }

      case "createGuarded": {
        if (st.guarded.has(cmd.id)) throw new ModelRefusal("dup guarded");
        if (!st.persons.has(cmd.ownerId)) {
          throw new ModelRefusal("missing owner");
        }
        st.guarded.set(cmd.id, { id: cmd.id, ownerId: cmd.ownerId });
        break;
      }

      case "deleteOrg": {
        if (!st.orgs.has(cmd.id)) throw new ModelRefusal("missing org");
        st.orgs.delete(cmd.id);
        // Self-relation subOrgs: onDelete setNull
        for (const [oid, row] of st.orgs) {
          if (row.parentOrgId === cmd.id) {
            st.orgs.set(oid, { ...row, parentOrgId: null });
          }
        }
        // Kids: onDelete cascade
        for (const [kk, row] of [...st.kids.entries()]) {
          if (row.orgId === cmd.id) st.kids.delete(kk);
        }
        // Memberships: onDelete cascade
        for (const [mk, row] of [...st.memberships.entries()]) {
          if (row.orgId === cmd.id) st.memberships.delete(mk);
        }
        // Implicit M2M orgTags: cascade junction rows
        for (const entry of [...st.orgTags]) {
          const [oid] = decKey(entry);
          if (oid === cmd.id) st.orgTags.delete(entry);
        }
        // Polymorphic toOne stores (target_type, target_id) without a SQL FK
        // (tests/contracts/drivers/behaviors/polymorphic-relation-behavior.ts:449-461):
        // deleting a target leaves the stored columns unchanged (and reading
        // `select: { target }` raises QueryEngineError).
        break;
      }

      case "deletePerson": {
        if (!st.persons.has(cmd.id)) throw new ModelRefusal("missing person");
        // Guarded: onDelete restrict!
        for (const row of st.guarded.values()) {
          if (row.ownerId === cmd.id) {
            throw new ModelRefusal("restrict guarded owner");
          }
        }
        st.persons.delete(cmd.id);
        // Kids lead: onDelete setNull
        for (const [kk, row] of st.kids) {
          if (row.leadId === cmd.id) {
            st.kids.set(kk, { ...row, leadId: null });
          }
        }
        // Memberships: onDelete cascade
        for (const [mk, row] of [...st.memberships.entries()]) {
          if (row.personId === cmd.id) st.memberships.delete(mk);
        }
        break;
      }
      default: {
        const exhaustive: never = cmd;
        throw new Error(`Unhandled command: ${String(exhaustive)}`);
      }
    }
    return { state: st, ok: true };
  } catch (err) {
    if (err instanceof ModelRefusal) {
      return { state: st0, ok: false };
    }
    throw err;
  }
}

interface ModelHistoryResult {
  readonly outcomes: readonly boolean[];
  readonly finalSnapshot: DbSnapshot;
}

function runModelHistory(commands: readonly NwCommand[]): ModelHistoryResult {
  let st = createInitialModelState();
  const outcomes: boolean[] = [];
  for (const cmd of commands) {
    const step = applyCommandToModel(st, cmd);
    st = step.state;
    outcomes.push(step.ok);
  }
  return { outcomes, finalSnapshot: snapshotModel(st) };
}

// =============================================================================
// Database Snapshot & Live Driver Execution
// =============================================================================

async function resetAndSeedClient(client: NwClient): Promise<void> {
  await client.note.deleteMany({});
  await client.guarded.deleteMany({});
  await client.membership.deleteMany({});
  await client.kid.deleteMany({});
  // Break self-references before deleting orgs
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
      { id: "t|1", label: "tag-t|1" },
      { id: "t2", label: "tag-t2" },
    ],
  });
  await client.org.create({
    data: {
      id: "o|1",
      title: "Root",
      parentOrgId: null,
      tags: { connect: [{ id: "t|1" }, { id: "t2" }] },
      members: { connect: [{ id: "p|1" }, { id: "p2" }] },
      kids: {
        create: [
          { a: "x|y", b: "z", leadId: "p|1", v: 1 },
          { a: "x", b: "y|z", leadId: null, v: 2 },
        ],
      },
    },
  });
}

async function readDbSnapshot(client: NwClient): Promise<DbSnapshot> {
  const notesTable =
    client.$driver.dialect === "postgresql"
      ? sql.raw(`"${nwPgNamespace}"."nw_notes"`)
      : sql.raw('"nw_notes"');
  const [
    orgsRaw,
    personsRaw,
    membershipsRaw,
    kidsRaw,
    tagsRaw,
    guardedRaw,
    notesRaw,
  ] = await Promise.all([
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
    client.guarded.findMany({ select: { id: true, ownerId: true } }),
    client.$queryRaw<{
      id: string;
      text: string;
      target_type: string | null;
      target_id: string | null;
    }>(sql`SELECT "id", "text", "target_type", "target_id" FROM ${notesTable}`),
  ]);

  const orgTags: { orgId: string; tagId: string }[] = [];
  const orgIdSet = new Set<string>();
  const orgs: OrgRow[] = orgsRaw.map((o) => {
    orgIdSet.add(o.id);
    for (const t of o.tags) {
      orgTags.push({ orgId: o.id, tagId: t.id });
    }
    return { id: o.id, title: o.title, parentOrgId: o.parentOrgId };
  });
  const personIdSet = new Set(personsRaw.map((p) => p.id));

  const notes: NoteRow[] = [];
  for (const n of notesRaw) {
    const kind =
      n.target_type === "org" || n.target_type === "person"
        ? n.target_type
        : null;
    const tid = kind ? n.target_id : null;
    notes.push({ id: n.id, text: n.text, targetKind: kind, targetId: tid });
    // Verify polymorphic read integrity: dangling target raises QueryEngineError;
    // valid target resolves to the exact variant & id.
    const isDangling =
      (kind === "org" && tid !== null && !orgIdSet.has(tid)) ||
      (kind === "person" && tid !== null && !personIdSet.has(tid));
    if (isDangling) {
      let threw = false;
      try {
        await client.note.findUnique({
          where: { id: n.id },
          select: {
            id: true,
            target: {
              org: { select: { id: true } },
              person: { select: { id: true } },
            },
          },
        });
      } catch (err) {
        threw = err instanceof QueryEngineError;
      }
      if (!threw) {
        throw new Error(
          `Expected QueryEngineError on dangling polymorphic note ${n.id}`
        );
      }
    }
  }

  return {
    orgs: orgs.sort((x, y) => cmpStr(x.id, y.id)),
    persons: [...personsRaw].sort((x, y) => cmpStr(x.id, y.id)),
    memberships: [...membershipsRaw].sort(
      (x, y) => cmpStr(x.orgId, y.orgId) || cmpStr(x.personId, y.personId)
    ),
    kids: [...kidsRaw].sort((x, y) => cmpStr(x.a, y.a) || cmpStr(x.b, y.b)),
    tags: [...tagsRaw].sort((x, y) => cmpStr(x.id, y.id)),
    orgTags: orgTags.sort(
      (x, y) => cmpStr(x.orgId, y.orgId) || cmpStr(x.tagId, y.tagId)
    ),
    guarded: [...guardedRaw].sort((x, y) => cmpStr(x.id, y.id)),
    notes: notes.sort((x, y) => cmpStr(x.id, y.id)),
  };
}

interface ExecResult {
  readonly outcomes: readonly boolean[];
  readonly finalSnapshot: DbSnapshot;
  readonly returnedMismatch: string | null;
  readonly failedMutationLeak: string | null;
  readonly unexpectedError?: ObservedProductionError;
}

const dedup = (arr: readonly string[]): string[] => [...new Set(arr)];

async function executeCommandLive(
  client: NwClient,
  cmd: NwCommand
): Promise<{ readonly returned?: unknown; readonly reread?: unknown }> {
  switch (cmd.kind) {
    case "createOrgWithKids": {
      const created = await client.org.create({
        data: {
          id: cmd.id,
          title: cmd.title,
          ...(cmd.parentOrgId !== null
            ? { parentOrg: { connect: { id: cmd.parentOrgId } } }
            : {}),
          ...(cmd.kids.length > 0
            ? {
                kids: {
                  create: cmd.kids.map((k) => ({ a: k.a, b: k.b, v: k.v })),
                },
              }
            : {}),
          ...(cmd.connectTagIds.length > 0
            ? {
                tags: {
                  connect: dedup(cmd.connectTagIds).map((id) => ({ id })),
                },
              }
            : {}),
          ...(cmd.createNoteId !== null
            ? {
                notes: {
                  create: {
                    id: cmd.createNoteId,
                    text: `note-for-${cmd.id}`,
                  },
                },
              }
            : {}),
        },
        select: { id: true, title: true, parentOrgId: true },
      });
      const reread = await client.org.findUnique({
        where: { id: cmd.id },
        select: { id: true, title: true, parentOrgId: true },
      });
      return { returned: created, reread };
    }

    case "updateOrgCompoundKids": {
      const updated = await client.org.update({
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
      return { returned: updated, reread };
    }

    case "updateOrgTags": {
      const uniqueTags = dedup(cmd.tagIds);
      const tagWrite =
        cmd.mode === "connect"
          ? { connect: uniqueTags.map((id) => ({ id })) }
          : cmd.mode === "connectOrCreate"
            ? {
                connectOrCreate: uniqueTags.map((id) => ({
                  where: { id },
                  create: { id, label: `tag-${id}` },
                })),
              }
            : cmd.mode === "disconnect"
              ? { disconnect: uniqueTags.map((id) => ({ id })) }
              : { set: uniqueTags.map((id) => ({ id })) };
      const updated = await client.org.update({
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
      return { returned: updated, reread };
    }

    case "updateOrgMembers": {
      const uniquePersons = dedup(cmd.personIds);
      const memberWrite =
        cmd.mode === "connect"
          ? { connect: uniquePersons.map((id) => ({ id })) }
          : cmd.mode === "disconnect"
            ? { disconnect: uniquePersons.map((id) => ({ id })) }
            : { set: uniquePersons.map((id) => ({ id })) };
      const updated = await client.org.update({
        where: { id: cmd.orgId },
        data: { members: memberWrite },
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
      return { returned: updated, reread };
    }

    case "upsertNotePoly": {
      const targetWrite =
        cmd.targetKind === "org"
          ? { connect: { type: "org" as const, where: { id: cmd.targetId } } }
          : cmd.targetKind === "person"
            ? {
                connect: {
                  type: "person" as const,
                  where: { id: cmd.targetId },
                },
              }
            : { disconnect: true as const };
      const upserted = await client.note.upsert({
        where: { id: cmd.noteId },
        create: {
          id: cmd.noteId,
          text: cmd.text,
          ...(cmd.targetKind === "org"
            ? {
                target: {
                  connect: {
                    type: "org" as const,
                    where: { id: cmd.targetId },
                  },
                },
              }
            : cmd.targetKind === "person"
              ? {
                  target: {
                    connect: {
                      type: "person" as const,
                      where: { id: cmd.targetId },
                    },
                  },
                }
              : {}),
        },
        update: {
          text: cmd.text,
          target: targetWrite,
        },
        select: { id: true, text: true },
      });
      const reread = await client.note.findUnique({
        where: { id: cmd.noteId },
        select: { id: true, text: true },
      });
      return { returned: upserted, reread };
    }

    case "updateKidLead": {
      const leadWrite =
        cmd.leadMode === "connect"
          ? { connect: { id: cmd.personId } }
          : cmd.leadMode === "disconnect"
            ? { disconnect: true as const }
            : { create: { id: cmd.personId, name: `Person-${cmd.personId}` } };
      const updated = await client.kid.update({
        where: { a_b: { a: cmd.a, b: cmd.b } },
        data: { lead: leadWrite },
        select: { a: true, b: true, leadId: true },
      });
      const reread = await client.kid.findUnique({
        where: { a_b: { a: cmd.a, b: cmd.b } },
        select: { a: true, b: true, leadId: true },
      });
      return { returned: updated, reread };
    }

    case "createGuarded": {
      const created = await client.guarded.create({
        data: {
          id: cmd.id,
          owner: { connect: { id: cmd.ownerId } },
        },
        select: { id: true, ownerId: true },
      });
      const reread = await client.guarded.findUnique({
        where: { id: cmd.id },
        select: { id: true, ownerId: true },
      });
      return { returned: created, reread };
    }

    case "deleteOrg": {
      await client.org.delete({ where: { id: cmd.id } });
      return {};
    }

    case "deletePerson": {
      await client.person.delete({ where: { id: cmd.id } });
      return {};
    }

    default: {
      const exhaustive: never = cmd;
      throw new Error(`Unhandled command: ${String(exhaustive)}`);
    }
  }
}

async function runLiveHistory(
  client: NwClient,
  commands: readonly NwCommand[]
): Promise<ExecResult> {
  await resetAndSeedClient(client);
  const outcomes: boolean[] = [];
  let returnedMismatch: string | null = null;
  let failedMutationLeak: string | null = null;

  for (let i = 0; i < commands.length; i++) {
    const cmd = commands[i]!;
    const beforeSnap = await readDbSnapshot(client);
    try {
      const { returned, reread } = await executeCommandLive(client, cmd);
      outcomes.push(true);
      if (
        returned !== undefined &&
        JSON.stringify(returned) !== JSON.stringify(reread)
      ) {
        returnedMismatch ??= `step ${i} (${cmd.kind}): returned=${JSON.stringify(returned)} reread=${JSON.stringify(reread)}`;
      }
    } catch (error) {
      let isExpected = false;
      if (cmd.kind === "deletePerson") {
        const guarded = beforeSnap.guarded.some(
          (row) => row.ownerId === cmd.id
        );
        isExpected = guarded
          ? hasErrorIdentity(error, { name: "ForeignKeyError" })
          : !beforeSnap.persons.some((row) => row.id === cmd.id) &&
            hasErrorIdentity(error, { name: "NotFoundError" });
      } else {
        isExpected =
          hasErrorIdentity(error, { name: "ForeignKeyError" }) ||
          hasErrorIdentity(error, { name: "UniqueConstraintError" }) ||
          hasErrorIdentity(error, { name: "NotFoundError" }) ||
          hasErrorIdentity(error, {
            name: "NestedWriteError",
            code: VibORMErrorCode.NESTED_WRITE_FAILED,
          });
      }
      if (!isExpected) {
        return {
          outcomes,
          finalSnapshot: await readDbSnapshot(client),
          returnedMismatch,
          failedMutationLeak,
          unexpectedError: observeProductionError(error),
        };
      }
      outcomes.push(false);
      const afterSnap = await readDbSnapshot(client);
      if (JSON.stringify(beforeSnap) !== JSON.stringify(afterSnap)) {
        failedMutationLeak ??= `step ${i} (${cmd.kind}) mutated DB despite throwing`;
      }
    }
  }

  return {
    outcomes,
    finalSnapshot: await readDbSnapshot(client),
    returnedMismatch,
    failedMutationLeak,
  };
}

// =============================================================================
// Environment bootstrap (lazy, reused across runs)
// =============================================================================

let nwPgNamespace = "";
let nwEnvPromise:
  | Promise<{ readonly pgClient: NwClient; readonly sqClient: NwClient }>
  | undefined;

async function ensureNwEnv() {
  if (nwEnvPromise === undefined) {
    nwEnvPromise = (async () => {
      const pg = getPglite();
      const ns = nextNs("nw_oracle");
      nwPgNamespace = ns;
      await pg.exec(`CREATE SCHEMA "${ns}";`);
      const pgClient = createClient({
        schema: nwSchema,
        driver: new PGliteDriver({ client: pg, namespace: ns }),
      });
      const sqClient = createClient({
        schema: nwSchema,
        driver: new SQLite3Driver(),
      });
      await push(pgClient);
      await push(sqClient);
      return { pgClient, sqClient };
    })();
  }
  return nwEnvPromise;
}

// =============================================================================
// Shrinkable Arbitraries (zero .map without unmapper)
// =============================================================================

const orgIdArb = fc.constantFrom<string>(...ORG_IDS);
const personIdArb = fc.constantFrom<string>(...PERSON_IDS);
const tagIdArb = fc.constantFrom<string>(...TAG_IDS);
const noteIdArb = fc.constantFrom<string>(...NOTE_IDS);
const guardedIdArb = fc.constantFrom<string>(...GUARDED_IDS);
const partAArb = fc.constantFrom<string>(...HOSTILE_PART_A);
const partBArb = fc.constantFrom<string>(...HOSTILE_PART_B);
const titleArb = fc.constantFrom(
  "Alpha",
  "Beta|Gamma",
  'Q"u',
  "é✨",
  "",
  "Updated",
  "DeleteOneUpdateOther",
  "ChildOrg",
  "poly",
  "Combined",
  "hello"
);

// Bias compound key selection towards seeded hostile pairs + fresh pairs so
// update/upsert/delete/lead operations have a high success rate (>= 20%).
const kidKeyArb: fc.Arbitrary<KidKey> = fc.oneof(
  fc.record({ a: fc.constant("x|y"), b: fc.constant("z") }),
  fc.record({ a: fc.constant("x"), b: fc.constant("y|z") }),
  fc.record({ a: fc.constant("|"), b: fc.constant("null") }),
  fc.record({ a: fc.constant(""), b: fc.constant("1") }),
  fc.record({ a: partAArb, b: partBArb })
);

const nwCommandArb: fc.Arbitrary<NwCommand> = fc.oneof(
  fc.record({
    kind: fc.constant("createOrgWithKids" as const),
    id: orgIdArb,
    title: titleArb,
    parentOrgId: fc.constantFrom<string | null>(null, "o|1", "o2"),
    kids: fc.array(
      fc.record({
        a: partAArb,
        b: partBArb,
        v: fc.integer({ min: -10, max: 100 }),
      }),
      { minLength: 0, maxLength: 2 }
    ),
    connectTagIds: fc.array(tagIdArb, { minLength: 0, maxLength: 2 }),
    createNoteId: fc.constantFrom<string | null>(null, "n1", "n2", "n3"),
  }),
  fc.record({
    kind: fc.constant("updateOrgCompoundKids" as const),
    orgId: fc.constantFrom<string>("o|1", "o|1", "o2"),
    title: titleArb,
    updates: fc.array(
      fc.oneof(
        fc.record({
          a: fc.constant("x|y"),
          b: fc.constant("z"),
          v: fc.integer({ min: 0, max: 50 }),
        }),
        fc.record({
          a: fc.constant("x"),
          b: fc.constant("y|z"),
          v: fc.integer({ min: 0, max: 50 }),
        }),
        fc.record({
          a: fc.constantFrom<string>("x|y", "x", "|", "null"),
          b: fc.constantFrom<string>("z", "y|z", "null", ""),
          v: fc.integer({ min: 0, max: 50 }),
        })
      ),
      { minLength: 0, maxLength: 2 }
    ),
    deletes: fc.array(
      fc.oneof(
        fc.record({ a: fc.constant("x|y"), b: fc.constant("z") }),
        fc.record({ a: fc.constant("x"), b: fc.constant("y|z") }),
        kidKeyArb
      ),
      { minLength: 0, maxLength: 1 }
    ),
    upserts: fc.array(
      fc.record({
        a: fc.constantFrom<string>("x|y", "x", "|", "a:b", "é✨"),
        b: fc.constantFrom<string>("z", "y|z", "1", 'q"u'),
        createV: fc.integer({ min: 1, max: 20 }),
        updateV: fc.integer({ min: 21, max: 60 }),
      }),
      { minLength: 0, maxLength: 2 }
    ),
  }),
  fc.record({
    kind: fc.constant("updateOrgTags" as const),
    orgId: fc.constantFrom<string>("o|1", "o2"),
    mode: fc.constantFrom(
      "connect" as const,
      "connectOrCreate" as const,
      "disconnect" as const,
      "set" as const
    ),
    tagIds: fc.array(tagIdArb, { minLength: 0, maxLength: 2 }),
  }),
  fc.record({
    kind: fc.constant("updateOrgMembers" as const),
    orgId: fc.constantFrom<string>("o|1", "o|1", "o2"),
    mode: fc.constantFrom(
      "connect" as const,
      "disconnect" as const,
      "set" as const
    ),
    personIds: fc.array(fc.constantFrom<string>("p|1", "p2", "p:3"), {
      minLength: 0,
      maxLength: 2,
    }),
  }),
  fc.record({
    kind: fc.constant("upsertNotePoly" as const),
    noteId: noteIdArb,
    text: titleArb,
    targetKind: fc.constantFrom(
      "org" as const,
      "person" as const,
      "none" as const
    ),
    targetId: fc.constantFrom<string>("o|1", "o2", "p|1", "p2"),
  }),
  fc.oneof(
    fc.record({
      kind: fc.constant("updateKidLead" as const),
      a: fc.constant("x|y"),
      b: fc.constant("z"),
      leadMode: fc.constantFrom(
        "connect" as const,
        "disconnect" as const,
        "create" as const
      ),
      personId: personIdArb,
    }),
    fc.record({
      kind: fc.constant("updateKidLead" as const),
      a: fc.constant("x"),
      b: fc.constant("y|z"),
      leadMode: fc.constantFrom(
        "connect" as const,
        "disconnect" as const,
        "create" as const
      ),
      personId: personIdArb,
    })
  ),
  fc.record({
    kind: fc.constant("createGuarded" as const),
    id: guardedIdArb,
    ownerId: personIdArb,
  }),
  fc.record({
    kind: fc.constant("deleteOrg" as const),
    id: orgIdArb,
  }),
  fc.record({
    kind: fc.constant("deletePerson" as const),
    id: personIdArb,
  })
);

const restrictDeletePairArb: fc.Arbitrary<NwCommand[]> = fc
  .tuple(guardedIdArb, fc.constantFrom<string>("p|1", "p2"))
  .map(([id, ownerId]) => [
    { kind: "createGuarded" as const, id, ownerId },
    { kind: "deletePerson" as const, id: ownerId },
  ]);

const nwHistoryArb: fc.Arbitrary<NwCommand[]> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.array(nwCommandArb, { minLength: 1, maxLength: 8 }),
  },
  {
    weight: 1,
    arbitrary: fc
      .tuple(
        fc.array(nwCommandArb, { minLength: 0, maxLength: 3 }),
        restrictDeletePairArb,
        fc.array(nwCommandArb, { minLength: 0, maxLength: 3 })
      )
      .map(([pre, pair, post]) => [...pre, ...pair, ...post].slice(0, 8)),
  }
);

// =============================================================================
// Property 1: Nested Writes Differential (PGlite === SQLite3 === JS Model)
// =============================================================================

oracleProperty<NwCommand[], ModelHistoryResult>({
  id: "viborm.write.nested-writes-differential",
  law: {
    statement:
      "For any history of nested writes over compound hostile keys, required/optional FKs, self-relations, implicit M2M, through junctions, polymorphic relations, and cascade/setNull/restrict actions, PGlite and SQLite3 produce identical final tables matching the pure JS model, every returned row matches a fresh findUnique re-read, and any failing call leaves all tables unchanged.",
    authority:
      "docs/content/docs/client/nested-writes.mdx — atomic nested writes and connection management",
    limits:
      "Error classes are compared as boolean accept/refuse parity against the relational model rather than raw SQL message strings.",
  },
  owns: [
    "src/query-engine/raptor3/write/index.ts",
    "src/query-engine/raptor3/write/store.ts",
    "src/query-engine/raptor3/write/verbs.ts",
    "src/query-engine/raptor3/write/statements.ts",
    "src/query-engine/raptor3/shared/identifier.ts",
    "src/query-engine/raptor3/shared/parse-boundary.ts",
    "src/query-engine/raptor3/shared/schema.ts",
    "src/query-engine/raptor3/shared/storage.ts",
  ],
  histories: {
    fixed: [
      {
        name: "bug-a-compound-key-pipe-collision-update-and-delete",
        history: [
          {
            kind: "updateOrgCompoundKids",
            orgId: "o|1",
            title: "Updated",
            updates: [
              { a: "x|y", b: "z", v: 10 },
              { a: "x", b: "y|z", v: 20 },
            ],
            deletes: [],
            upserts: [],
          },
          {
            kind: "updateOrgCompoundKids",
            orgId: "o|1",
            title: "DeleteOneUpdateOther",
            updates: [{ a: "x", b: "y|z", v: 30 }],
            deletes: [{ a: "x|y", b: "z" }],
            upserts: [],
          },
        ],
      },
      {
        name: "all-relation-topologies-and-ondelete-actions",
        history: [
          {
            kind: "createOrgWithKids",
            id: "o2",
            title: "ChildOrg",
            parentOrgId: "o|1",
            kids: [{ a: "|", b: "null", v: 7 }],
            connectTagIds: ["t|1"],
            createNoteId: "n1",
          },
          {
            kind: "updateOrgTags",
            orgId: "o2",
            mode: "connectOrCreate",
            tagIds: ["t:3"],
          },
          {
            kind: "updateOrgMembers",
            orgId: "o2",
            mode: "connect",
            personIds: ["p|1", "p2"],
          },
          {
            kind: "upsertNotePoly",
            noteId: "n2",
            text: "poly",
            targetKind: "person",
            targetId: "p|1",
          },
          {
            kind: "createGuarded",
            id: "g1",
            ownerId: "p|1",
          },
          {
            kind: "deletePerson",
            id: "p|1",
          },
          {
            kind: "deleteOrg",
            id: "o|1",
          },
          {
            kind: "deletePerson",
            id: "p2",
          },
        ],
      },
    ],
    arbitrary: nwHistoryArb,
    fixedSeeds: [20_260_901],
    runs: 25,
    bases: 2,
    states: [
      "compoundKeyPipeCollision",
      "selfRelationSetNullCascade",
      "implicitM2mConnectOrCreate",
      "throughJunctionWrite",
      "polymorphicUpsert",
      "restrictDeleteRefused",
    ],
    measured: ["failedWritePreservedTables"],
    constructed: [
      {
        name: "compound-pipe-collision-on-base",
        enters: ["compoundKeyPipeCollision"],
        build: (base) => [
          {
            kind: "updateOrgCompoundKids",
            orgId: "o|1",
            title: "Updated",
            updates: [
              { a: "x|y", b: "z", v: 10 },
              { a: "x", b: "y|z", v: 20 },
            ],
            deletes: [],
            upserts: [],
          },
          ...base.slice(0, 7),
        ],
      },
      {
        name: "self-relation-setnull-and-m2m-on-base",
        enters: [
          "selfRelationSetNullCascade",
          "implicitM2mConnectOrCreate",
          "throughJunctionWrite",
        ],
        build: (base) => [
          {
            kind: "createOrgWithKids",
            id: "o2",
            title: "ChildOrg",
            parentOrgId: "o|1",
            kids: [],
            connectTagIds: ["t|1", "t2"],
            createNoteId: null,
          },
          {
            kind: "updateOrgTags",
            orgId: "o2",
            mode: "connectOrCreate",
            tagIds: ["t:3"],
          },
          {
            kind: "updateOrgMembers",
            orgId: "o2",
            mode: "connect",
            personIds: ["p|1", "p2"],
          },
          {
            kind: "deleteOrg",
            id: "o|1",
          },
          ...base.slice(0, 4),
        ],
      },
      {
        name: "polymorphic-and-restrict-refusal-on-base",
        enters: ["polymorphicUpsert", "restrictDeleteRefused"],
        build: (base) => [
          {
            kind: "upsertNotePoly",
            noteId: "n2",
            text: "poly",
            targetKind: "person",
            targetId: "p|1",
          },
          {
            kind: "createGuarded",
            id: "g1",
            ownerId: "p|1",
          },
          {
            kind: "deletePerson",
            id: "p|1",
          },
          ...base.slice(0, 5),
        ],
      },
    ],
  },
  model: runModelHistory,
  driver: async (commands, observe) => {
    const { pgClient, sqClient } = await ensureNwEnv();
    const pgRes = await runLiveHistory(pgClient, commands);
    const sqRes = await runLiveHistory(sqClient, commands);
    if (!(pgRes.unexpectedError || sqRes.unexpectedError)) {
      let modelSt = createInitialModelState();
      for (let i = 0; i < commands.length; i++) {
        const cmd = commands[i]!;
        const ok = pgRes.outcomes[i] === true;
        const isRestrictBlocked =
          cmd.kind === "deletePerson" &&
          modelSt.persons.has(cmd.id) &&
          [...modelSt.guarded.values()].some((g) => g.ownerId === cmd.id);
        const modelStep = applyCommandToModel(modelSt, cmd);
        modelSt = modelStep.state;
        if (
          ok !== modelStep.ok ||
          sqRes.outcomes[i] !== ok ||
          pgRes.failedMutationLeak !== null ||
          sqRes.failedMutationLeak !== null
        )
          continue;
        if (!ok) {
          observe("reach", "failedWritePreservedTables");
        }
        if (
          ok &&
          cmd.kind === "updateOrgCompoundKids" &&
          cmd.updates.some((u) => u.a === "x|y" && u.b === "z") &&
          cmd.updates.some((u) => u.a === "x" && u.b === "y|z")
        ) {
          observe("reach", "compoundKeyPipeCollision");
        }
        if (ok && cmd.kind === "deleteOrg" && cmd.id === "o|1") {
          observe("reach", "selfRelationSetNullCascade");
        }
        if (
          ok &&
          cmd.kind === "updateOrgTags" &&
          cmd.mode === "connectOrCreate"
        ) {
          observe("reach", "implicitM2mConnectOrCreate");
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
    }
    observe("pglite", pgRes);
    observe("sqlite3", sqRes);
  },
  check: (_commands, observations, expected) => {
    for (const dialect of ["pglite", "sqlite3"] as const) {
      const actual = observations.find((o) => o.checkpoint === dialect)
        ?.value as ExecResult | undefined;
      if (!actual) {
        return violation(
          dialect,
          `missing observation for ${dialect}`,
          `${dialect} matches pure nested-writes model`
        );
      }
      if (actual.unexpectedError !== undefined) {
        return violation(
          dialect,
          `${dialect} ${formatObservedProductionError(actual.unexpectedError)}`,
          "nested writes match JS model without unexpected error"
        );
      }
      if (actual.returnedMismatch !== null) {
        return violation(
          dialect,
          `${dialect} returned row differs from fresh re-read: ${actual.returnedMismatch}`,
          "returned row equals fresh findUnique re-read"
        );
      }
      if (actual.failedMutationLeak !== null) {
        return violation(
          dialect,
          `${dialect} failed write leaked changes: ${actual.failedMutationLeak}`,
          "failed write leaves every table unchanged"
        );
      }
      const diff = differs(
        dialect,
        `${dialect} matches pure nested-writes model`,
        { outcomes: actual.outcomes, finalSnapshot: actual.finalSnapshot },
        expected
      );
      if (diff) return diff;
    }
    return pass;
  },
  calibrations: [
    {
      name: "rejects unexpected production error during nested writes",
      law: "nested writes match JS model without unexpected error",
      history: {
        fixed: "bug-a-compound-key-pipe-collision-update-and-delete",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "pglite"
            ? {
                ...o,
                value: {
                  ...(o.value as ExecResult),
                  unexpectedError: {
                    kind: "unexpected-error",
                    name: "QueryError",
                    code: VibORMErrorCode.QUERY_FAILED,
                    statementIndex: null,
                  },
                },
              }
            : o
        ),
    },
    {
      name: "rejects swapped target row on compound key update",
      law: "pglite matches pure nested-writes model",
      history: {
        fixed: "bug-a-compound-key-pipe-collision-update-and-delete",
      },
      corrupt: (trace) =>
        trace.map((o) => {
          if (o.checkpoint !== "pglite") return o;
          const val = o.value as ExecResult;
          return {
            ...o,
            value: {
              ...val,
              finalSnapshot: {
                ...val.finalSnapshot,
                kids: val.finalSnapshot.kids.map((k) => ({ ...k, v: 999 })),
              },
            },
          };
        }),
    },
    {
      name: "rejects returned row differing from fresh re-read",
      law: "returned row equals fresh findUnique re-read",
      history: {
        fixed: "bug-a-compound-key-pipe-collision-update-and-delete",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "sqlite3"
            ? {
                ...o,
                value: {
                  ...(o.value as ExecResult),
                  returnedMismatch: "synthetic returned != reread",
                },
              }
            : o
        ),
    },
    {
      name: "rejects half-applied failed write leaking mutations",
      law: "failed write leaves every table unchanged",
      history: {
        fixed: "all-relation-topologies-and-ondelete-actions",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "sqlite3"
            ? {
                ...o,
                value: {
                  ...(o.value as ExecResult),
                  failedMutationLeak: "synthetic half-applied failure",
                },
              }
            : o
        ),
    },
  ],
});

// =============================================================================
// Property 2: Nested Write === Equivalent Flat Writes in $transaction
// =============================================================================

interface FlatEquivScenario {
  readonly orgTitle: string;
  readonly kid1V: number;
  readonly kid2V: number;
  readonly upsertA: string;
  readonly upsertB: string;
  readonly upsertV: number;
  readonly connectTag: string;
  readonly connectMember: string;
  readonly noteText: string;
}

const flatEquivArb: fc.Arbitrary<FlatEquivScenario> = fc.record({
  orgTitle: titleArb,
  kid1V: fc.integer({ min: 1, max: 100 }),
  kid2V: fc.integer({ min: 1, max: 100 }),
  upsertA: fc.constantFrom<string>("x|y", "|", "a:b", "é✨"),
  upsertB: fc.constantFrom<string>("z", "null", "1", 'q"u'),
  upsertV: fc.integer({ min: 101, max: 200 }),
  connectTag: fc.constantFrom<string>("t|1", "t2"),
  connectMember: fc.constantFrom<string>("p|1", "p2"),
  noteText: titleArb,
});

function expectedFlatEquiv(sc: FlatEquivScenario): DbSnapshot {
  let st = createInitialModelState();
  const s1 = applyCommandToModel(st, {
    kind: "updateOrgCompoundKids",
    orgId: "o|1",
    title: sc.orgTitle,
    updates: [
      { a: "x|y", b: "z", v: sc.kid1V },
      { a: "x", b: "y|z", v: sc.kid2V },
    ],
    upserts: [
      {
        a: sc.upsertA,
        b: sc.upsertB,
        createV: sc.upsertV,
        updateV: sc.upsertV,
      },
    ],
    deletes: [],
  });
  st = s1.state;
  st = applyCommandToModel(st, {
    kind: "updateOrgTags",
    orgId: "o|1",
    mode: "set",
    tagIds: [sc.connectTag],
  }).state;
  st = applyCommandToModel(st, {
    kind: "updateOrgMembers",
    orgId: "o|1",
    mode: "set",
    personIds: [sc.connectMember],
  }).state;
  st = applyCommandToModel(st, {
    kind: "upsertNotePoly",
    noteId: "n1",
    text: sc.noteText,
    targetKind: "org",
    targetId: "o|1",
  }).state;
  return snapshotModel(st);
}

oracleProperty<FlatEquivScenario, DbSnapshot>({
  id: "viborm.write.nested-equals-flat-tx",
  law: {
    statement:
      "A single compound nested write (updating hostile compound-PK kids, upserting a kid, setting M2M tags and through members, and creating a polymorphic note) produces the exact same final database snapshot as executing the equivalent flat statements inside `$transaction` on both PGlite and SQLite3.",
    authority:
      "docs/content/docs/client/nested-writes.mdx — Create Operations, Update Operations and Connection Management",
    limits: "Deterministic seeded starting state with hostile compound keys.",
  },
  owns: [
    "src/query-engine/raptor3/write/store.ts",
    "src/query-engine/raptor3/write/verbs.ts",
  ],
  histories: {
    fixed: [
      {
        name: "nested-vs-flat-hostile-compound-keys",
        history: {
          orgTitle: "Combined",
          kid1V: 11,
          kid2V: 22,
          upsertA: "|",
          upsertB: "null",
          upsertV: 133,
          connectTag: "t|1",
          connectMember: "p|1",
          noteText: "hello",
        },
      },
    ],
    arbitrary: flatEquivArb,
    fixedSeeds: [20_260_902],
    runs: 15,
    bases: 2,
    states: ["upsertCreatesFreshHostileKid", "upsertUpdatesExistingHostileKid"],
    constructed: [
      {
        name: "upsert-fresh-hostile-kid-on-base",
        enters: ["upsertCreatesFreshHostileKid"],
        build: (base) => ({
          ...base,
          upsertA: "|",
          upsertB: "null",
        }),
      },
      {
        name: "upsert-existing-hostile-kid-on-base",
        enters: ["upsertUpdatesExistingHostileKid"],
        build: (base) => ({
          ...base,
          upsertA: "x|y",
          upsertB: "z",
        }),
      },
    ],
  },
  model: expectedFlatEquiv,
  driver: async (sc, observe) => {
    try {
      const { pgClient, sqClient } = await ensureNwEnv();
      if (sc.upsertA === "x|y" && sc.upsertB === "z") {
        observe("reach", "upsertUpdatesExistingHostileKid");
      } else {
        observe("reach", "upsertCreatesFreshHostileKid");
      }

      // Run nested on PG and SQLite
      const runNested = async (client: NwClient) => {
        await resetAndSeedClient(client);
        await client.org.update({
          where: { id: "o|1" },
          data: {
            title: sc.orgTitle,
            kids: {
              update: [
                { where: { a_b: { a: "x|y", b: "z" } }, data: { v: sc.kid1V } },
                { where: { a_b: { a: "x", b: "y|z" } }, data: { v: sc.kid2V } },
              ],
              upsert: [
                {
                  where: { a_b: { a: sc.upsertA, b: sc.upsertB } },
                  create: { a: sc.upsertA, b: sc.upsertB, v: sc.upsertV },
                  update: { v: sc.upsertV },
                },
              ],
            },
            tags: { set: [{ id: sc.connectTag }] },
            members: { set: [{ id: sc.connectMember }] },
            notes: { create: { id: "n1", text: sc.noteText } },
          },
        });
        return readDbSnapshot(client);
      };

      // Run equivalent flat sequence inside $transaction on SQLite
      const runFlat = async (client: NwClient) => {
        await resetAndSeedClient(client);
        await client.$transaction(async (tx) => {
          await tx.org.update({
            where: { id: "o|1" },
            data: { title: sc.orgTitle },
          });
          await tx.kid.update({
            where: { a_b: { a: "x|y", b: "z" } },
            data: { v: sc.kid1V },
          });
          await tx.kid.update({
            where: { a_b: { a: "x", b: "y|z" } },
            data: { v: sc.kid2V },
          });
          await tx.kid.upsert({
            where: { a_b: { a: sc.upsertA, b: sc.upsertB } },
            create: {
              a: sc.upsertA,
              b: sc.upsertB,
              orgId: "o|1",
              v: sc.upsertV,
            },
            update: { v: sc.upsertV },
          });
          await tx.org.update({
            where: { id: "o|1" },
            data: { tags: { set: [{ id: sc.connectTag }] } },
          });
          await tx.membership.deleteMany({ where: { orgId: "o|1" } });
          await tx.membership.create({
            data: { orgId: "o|1", personId: sc.connectMember, role: "member" },
          });
          await tx.note.create({
            data: {
              id: "n1",
              text: sc.noteText,
              target: { connect: { type: "org", where: { id: "o|1" } } },
            },
          });
        });
        return readDbSnapshot(client);
      };

      observe("pgNested", await runNested(pgClient));
      observe("sqNested", await runNested(sqClient));
      observe("sqFlatTx", await runFlat(sqClient));
    } catch (error) {
      observe(
        "error",
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error)
      );
    }
  },
  check: (_sc, observations, expected) => {
    const err = observations.find((o) => o.checkpoint === "error")?.value;
    if (err !== undefined) {
      return violation(
        "error",
        `nested-vs-flat oracle failed: ${String(err)}`,
        "nested write matches flat tx and JS model"
      );
    }
    for (const cp of ["pgNested", "sqNested", "sqFlatTx"] as const) {
      const actual = observations.find((o) => o.checkpoint === cp)?.value;
      const diff = differs(
        cp,
        `${cp} matches pure model and flat transaction`,
        actual,
        expected
      );
      if (diff) return diff;
    }
    return pass;
  },
  calibrations: [
    {
      name: "rejects lost update in nested write vs flat tx",
      law: "sqNested matches pure model and flat transaction",
      history: { fixed: "nested-vs-flat-hostile-compound-keys" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "sqNested"
            ? {
                ...o,
                value: {
                  ...(o.value as DbSnapshot),
                  kids: (o.value as DbSnapshot).kids.slice(1),
                },
              }
            : o
        ),
    },
  ],
});

test("viborm.write.nested-writes-differential: every command kind succeeds in >= 20% of generated attempts", () => {
  const samples = fc.sample(nwHistoryArb, { seed: 20_260_901, numRuns: 200 });
  const counts = new Map<string, { attempts: number; ok: number }>();
  for (const history of samples) {
    let st = createInitialModelState();
    for (const cmd of history) {
      const bucket =
        cmd.kind === "updateOrgTags"
          ? `tags:${cmd.mode}`
          : cmd.kind === "updateOrgMembers"
            ? `members:${cmd.mode}`
            : cmd.kind === "updateKidLead"
              ? `lead:${cmd.leadMode}`
              : cmd.kind;
      const step = applyCommandToModel(st, cmd);
      st = step.state;
      const cur = counts.get(bucket) ?? { attempts: 0, ok: 0 };
      cur.attempts += 1;
      if (step.ok) cur.ok += 1;
      counts.set(bucket, cur);
    }
  }
  for (const [verb, { attempts, ok }] of counts) {
    expect(attempts, `verb ${verb} never sampled`).toBeGreaterThan(0);
    expect(
      ok / attempts,
      `verb ${verb} success rate ${(ok / attempts).toFixed(2)} (${ok}/${attempts}) < 0.20`
    ).toBeGreaterThanOrEqual(0.2);
  }
});

test("viborm.write.nested-writes: auto-increment parent Pending ID and BigInt[]/string[] compound PKs stay injective", async () => {
  const ns = nextNs("nw_listpk");
  const pg = getPglite();
  await pg.exec(`CREATE SCHEMA IF NOT EXISTS "${ns}"`);

  const batchParent = s
    .model({
      id: s.int().id().increment(),
      name: s.string(),
      items: s.toMany(() => batchItem),
    })
    .map("batch_parent");

  const batchItem = s
    .model({
      label: s.string(),
      codes: s.bigInt().array(),
      tags: s.string().array(),
      parentId: s.int(),
      parent: s
        .toOne(() => batchParent)
        .fields("parentId")
        .references("id")
        .onDelete("cascade"),
    })
    .id(["label", "codes", "tags"])
    .map("batch_item");

  const listSchema = { batchParent, batchItem };
  const driver = new PGliteDriver({ client: pg, namespace: ns });
  const client = createClient({
    driver,
    schema: listSchema,
  } satisfies VibORMConfig<typeof listSchema>);

  try {
    await push(client);

    const created = await client.batchParent.create({
      data: {
        name: "root",
        items: {
          create: [
            { label: "part", codes: [1n, 2n], tags: ["a,b", "c"] },
            { label: "part", codes: [1n, 2n], tags: ["a", "b,c"] },
          ],
        },
      },
      select: {
        id: true,
        name: true,
        items: {
          select: { label: true, codes: true, tags: true },
          orderBy: { tags: "asc" },
        },
      },
    });

    expect(created.id).toBeGreaterThan(0);
    expect(created.items).toEqual([
      { label: "part", codes: [1n, 2n], tags: ["a", "b,c"] },
      { label: "part", codes: [1n, 2n], tags: ["a,b", "c"] },
    ]);
  } finally {
    await pg.exec(`DROP SCHEMA IF EXISTS "${ns}" CASCADE`);
  }
});

// =============================================================================
// 3. Nested Per-Field Write Permissions Oracle (`verbs.ts` #writes propagation)
// =============================================================================

type NestedFieldPermCase =
  | "nested-update-locked-field-enforced"
  | "nested-upsert-locked-field-enforced"
  | "nested-updateMany-locked-field-enforced";

const NESTED_FIELD_PERM_CASES: readonly NestedFieldPermCase[] = [
  "nested-update-locked-field-enforced",
  "nested-upsert-locked-field-enforced",
  "nested-updateMany-locked-field-enforced",
];

interface NestedFieldPermOutcome {
  readonly memberLockedBlockedOrUnchanged: boolean;
  readonly memberUnlockedAllowed?: boolean;
  readonly adminLockedAllowed: boolean;
  readonly finalV: number;
}

function expectedNestedFieldPerm(
  kind: NestedFieldPermCase
): NestedFieldPermOutcome {
  switch (kind) {
    case "nested-update-locked-field-enforced":
      return {
        memberLockedBlockedOrUnchanged: true,
        memberUnlockedAllowed: true,
        adminLockedAllowed: true,
        finalV: 42,
      };
    case "nested-upsert-locked-field-enforced":
      return {
        memberLockedBlockedOrUnchanged: true,
        adminLockedAllowed: true,
        finalV: 77,
      };
    case "nested-updateMany-locked-field-enforced":
      return {
        memberLockedBlockedOrUnchanged: true,
        adminLockedAllowed: true,
        finalV: 88,
      };
    default: {
      const exhaustive: never = kind;
      return exhaustive;
    }
  }
}

function buildNestedFieldPermExt() {
  return permissions({
    actor: v.object({ admin: v.boolean() }),
    models: {
      org: {
        actions: { read: [], update: [], admin: ["read", "update"] },
        read: true,
        update: true,
        admin: { actor: { admin: true } },
      },
      kid: {
        actions: {
          read: [],
          create: [],
          update: [],
          admin: ["read", "create", "update"],
        },
        read: true,
        create: true,
        update: true,
        admin: { actor: { admin: true } },
        fields: {
          v: { write: "admin" },
        },
      },
      person: {
        actions: { read: [], admin: ["read"] },
        read: true,
        admin: { actor: { admin: true } },
      },
    },
  });
}

oracleProperty<
  NestedFieldPermCase,
  {
    readonly pglite: NestedFieldPermOutcome;
    readonly sqlite3: NestedFieldPermOutcome;
  }
>({
  id: "viborm.write.nested-field-write-permissions",
  law: {
    statement:
      "Nested relation update, upsert, and updateMany propagate written field lists to permission admission on both PGlite and SQLite3: non-admin attempts to modify a write-restricted child field never mutate that field, while unlocked fields and admin callers succeed.",
    authority:
      "docs/content/docs/extensions/permissions.mdx — Protecting fields and Writes, in detail",
    limits:
      "Tested on live PGlite and SQLite3 over the compound-key `org -> kid` relation.",
  },
  owns: [
    "src/query-engine/raptor3/write/verbs.ts",
    "src/permissions/compile.ts",
  ],
  histories: {
    enumerated: NESTED_FIELD_PERM_CASES,
    states: [
      "nestedUpdateFieldGate",
      "nestedUpsertFieldGate",
      "nestedUpdateManyFieldGate",
    ],
  },
  label: (c) => c,
  model: (kind) => {
    const exp = expectedNestedFieldPerm(kind);
    return { pglite: exp, sqlite3: exp };
  },
  driver: async (kind, observe) => {
    try {
      const { pgClient, sqClient } = await ensureNwEnv();
      const runOn = async (base: NwClient): Promise<NestedFieldPermOutcome> => {
        await resetAndSeedClient(base);
        const ext = base.$extends(buildNestedFieldPermExt()) as unknown as {
          $as(actor: { admin: boolean }): NwClient;
        };
        const member = ext.$as({ admin: false });
        const admin = ext.$as({ admin: true });

        if (kind === "nested-update-locked-field-enforced") {
          let memberRefused = false;
          try {
            await member.org.update({
              where: { id: "o|1" },
              data: {
                kids: {
                  update: {
                    where: { a_b: { a: "x|y", b: "z" } },
                    data: { v: 999 },
                  },
                },
              },
            });
          } catch (error) {
            if (
              !(
                error instanceof NestedWriteError &&
                error.code === VibORMErrorCode.NESTED_WRITE_FAILED &&
                error.meta.relation === "kids"
              )
            )
              throw error;
            memberRefused = true;
          }
          const afterMemberLocked = await base.kid.findUnique({
            where: { a_b: { a: "x|y", b: "z" } },
          });

          await member.org.update({
            where: { id: "o|1" },
            data: {
              kids: {
                update: {
                  where: { a_b: { a: "x|y", b: "z" } },
                  data: { leadId: "p2" },
                },
              },
            },
          });
          const afterMemberUnlocked = await base.kid.findUnique({
            where: { a_b: { a: "x|y", b: "z" } },
          });

          await admin.org.update({
            where: { id: "o|1" },
            data: {
              kids: {
                update: {
                  where: { a_b: { a: "x|y", b: "z" } },
                  data: { v: 42 },
                },
              },
            },
          });
          const afterAdmin = await base.kid.findUnique({
            where: { a_b: { a: "x|y", b: "z" } },
          });

          return {
            memberLockedBlockedOrUnchanged:
              memberRefused && afterMemberLocked?.v === 1,
            memberUnlockedAllowed: afterMemberUnlocked?.leadId === "p2",
            adminLockedAllowed: afterAdmin?.v === 42,
            finalV: afterAdmin?.v ?? -1,
          };
        }

        if (kind === "nested-upsert-locked-field-enforced") {
          let memberRefused = false;
          try {
            await member.org.update({
              where: { id: "o|1" },
              data: {
                kids: {
                  upsert: {
                    where: { a_b: { a: "x|y", b: "z" } },
                    create: { a: "x|y", b: "z", v: 5 },
                    update: { v: 888 },
                  },
                },
              },
            });
          } catch (error) {
            if (!(error instanceof UniqueConstraintError)) throw error;
            memberRefused = true;
          }
          const afterMember = await base.kid.findUnique({
            where: { a_b: { a: "x|y", b: "z" } },
          });

          await admin.org.update({
            where: { id: "o|1" },
            data: {
              kids: {
                upsert: {
                  where: { a_b: { a: "x|y", b: "z" } },
                  create: { a: "x|y", b: "z", v: 5 },
                  update: { v: 77 },
                },
              },
            },
          });
          const afterAdmin = await base.kid.findUnique({
            where: { a_b: { a: "x|y", b: "z" } },
          });

          return {
            memberLockedBlockedOrUnchanged:
              memberRefused && afterMember?.v === 1,
            adminLockedAllowed: afterAdmin?.v === 77,
            finalV: afterAdmin?.v ?? -1,
          };
        }

        // updateMany filters out the protected row and must succeed.
        await member.org.update({
          where: { id: "o|1" },
          data: {
            kids: {
              updateMany: {
                where: { a: "x|y" },
                data: { v: 777 },
              },
            },
          },
        });
        const afterMember = await base.kid.findUnique({
          where: { a_b: { a: "x|y", b: "z" } },
        });

        await admin.org.update({
          where: { id: "o|1" },
          data: {
            kids: {
              updateMany: {
                where: { a: "x|y" },
                data: { v: 88 },
              },
            },
          },
        });
        const afterAdmin = await base.kid.findUnique({
          where: { a_b: { a: "x|y", b: "z" } },
        });

        return {
          memberLockedBlockedOrUnchanged: afterMember?.v === 1,
          adminLockedAllowed: afterAdmin?.v === 88,
          finalV: afterAdmin?.v ?? -1,
        };
      };

      observe("pglite", await runOn(pgClient));
      observe("sqlite3", await runOn(sqClient));
    } catch (error) {
      observe(
        "error",
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error)
      );
    }
  },
  check: (_kind, observations, expected) => {
    const err = observations.find((o) => o.checkpoint === "error")?.value;
    if (err !== undefined) {
      return violation(
        "error",
        `nested field permissions oracle threw: ${String(err)}`,
        "nested per-field write permissions match on PGlite and SQLite3"
      );
    }
    for (const dialect of ["pglite", "sqlite3"] as const) {
      const actual = observations.find((o) => o.checkpoint === dialect)?.value;
      const diff = differs(
        dialect,
        `${dialect} enforces nested per-field write permissions`,
        actual,
        expected[dialect]
      );
      if (diff) return diff;
    }
    return pass;
  },
  reached: (kind, obs) => {
    const pg = obs.find((o) => o.checkpoint === "pglite")?.value as
      | NestedFieldPermOutcome
      | undefined;
    const sq = obs.find((o) => o.checkpoint === "sqlite3")?.value as
      | NestedFieldPermOutcome
      | undefined;
    if (
      !(
        pg?.memberLockedBlockedOrUnchanged &&
        sq?.memberLockedBlockedOrUnchanged &&
        pg.adminLockedAllowed &&
        sq.adminLockedAllowed
      )
    ) {
      return [];
    }
    switch (kind) {
      case "nested-update-locked-field-enforced":
        return ["nestedUpdateFieldGate"];
      case "nested-upsert-locked-field-enforced":
        return ["nestedUpsertFieldGate"];
      case "nested-updateMany-locked-field-enforced":
        return ["nestedUpdateManyFieldGate"];
      default: {
        const exhaustive: never = kind;
        return exhaustive;
      }
    }
  },
  calibrations: [
    {
      name: "rejects nested update bypassing locked field permission on pglite",
      law: "pglite enforces nested per-field write permissions",
      history: { enumerated: "nested-update-locked-field-enforced" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "pglite"
            ? {
                ...o,
                value: {
                  ...(o.value as NestedFieldPermOutcome),
                  memberLockedBlockedOrUnchanged: false,
                },
              }
            : o
        ),
    },
  ],
});

const invalidChild = {
  operation: "update",
  model: "kid",
  paths: ["data.v"],
  changed: false,
};
oracleProperty<"sqlite" | "postgres", typeof invalidChild>({
  id: "viborm.write.invalid-child-attribution",
  law: {
    statement:
      "An invalid update on a child reports the operation, model and offending input path, leaving the row unchanged.",
    authority:
      "src/errors/validation.ts — ValidationError. src/query-engine/raptor3/AGENTS.md — validation.",
    limits: "One invalid integer on a compound-key child, PGlite and SQLite3.",
  },
  owns: ["src/query-engine/raptor3/shared/parse-boundary.ts"],
  histories: {
    enumerated: ["sqlite", "postgres"],
    states: ["invalidChildRefused"],
  },
  label: (dialect) => dialect,
  model: () => invalidChild,
  driver: async (dialect, observe) => {
    const { pgClient, sqClient } = await ensureNwEnv();
    const db = dialect === "sqlite" ? sqClient : pgClient;
    await resetAndSeedClient(db);
    const where = { a_b: { a: "x|y", b: "z" } };
    const read = () => db.kid.findUniqueOrThrow({ where, select: { v: true } });
    const before = await read();
    try {
      await db.kid.update({ where, data: { v: 1.5 } });
      observe("refusal", "unexpected success");
    } catch (error) {
      if (
        !(
          error instanceof ValidationError &&
          error.code === VibORMErrorCode.VALIDATION_FAILED
        )
      ) {
        observe("refusal", observeProductionError(error));
        return;
      }
      observe("refusal", {
        operation: error.operation,
        model: error.meta.model,
        paths: error.issues.map((issue) => issue.path),
        changed: before.v !== (await read()).v,
      });
    }
  },
  check: (_, trace, expected) => {
    const actual = trace[0]?.value;
    if (isObservedProductionError(actual)) {
      return violation(
        "refusal",
        formatObservedProductionError(actual),
        "invalid update attribution"
      );
    }
    return (
      differs("refusal", "invalid update attribution", actual, expected) ?? pass
    );
  },
  reached: (_, trace) =>
    isObservedProductionError(trace[0]?.value) ||
    differs(
      "refusal",
      "invalid update attribution",
      trace[0]?.value,
      invalidChild
    )
      ? []
      : ["invalidChildRefused"],
  calibrations: [
    {
      name: "missing validation path",
      law: "invalid update attribution",
      history: { enumerated: "sqlite" },
      corrupt: (trace) =>
        trace.map((o) => ({ ...o, value: { ...invalidChild, paths: [] } })),
    },
    {
      name: "rejects unexpected production error on invalid child update",
      law: "invalid update attribution",
      history: { enumerated: "sqlite" },
      corrupt: (trace) =>
        trace.map((o) => ({
          ...o,
          value: {
            kind: "unexpected-error",
            name: "QueryError",
            code: VibORMErrorCode.QUERY_FAILED,
            statementIndex: null,
          },
        })),
    },
  ],
});

// The write store invalidates a prepared lookup when an earlier link touched
// the physical table in its read set. Neither endpoint has to change.
const memberPlans = {
  child: { target: "org", kind: "reference", reads: ["org"] },
  members: {
    target: "person",
    kind: "junction",
    reads: ["nw_memberships", "person"],
  },
  inverse: {
    target: "org",
    kind: "junction",
    reads: ["nw_memberships", "org"],
  },
  nested: {
    target: "org",
    kind: "reference",
    reads: ["nw_memberships", "org", "person"],
  },
};

function membershipDifference(
  trace: readonly Observation[],
  expected: typeof memberPlans.child
) {
  return (
    differs(
      "membership",
      "canonical oriented membership",
      trace.find((o) => o.checkpoint === "membership")?.value,
      {
        canonical: true,
        source: true,
        target: expected.target,
        kind: expected.kind,
      }
    ) ??
    differs(
      "reads",
      "junction lookup dependencies",
      trace.find((o) => o.checkpoint === "reads")?.value,
      expected.reads
    )
  );
}

oracleProperty<keyof typeof memberPlans, typeof memberPlans.child>({
  id: "viborm.write.membership-plan",
  law: {
    statement:
      "A prepared write lookup binds the schema's oriented membership and depends on every other model and physical junction table that its filter reads, including inside a negation.",
    authority:
      "AGENTS.md — one contextual ResolvedSlot, src/query-engine/raptor3/AGENTS.md — lookup placement after an earlier link",
    limits:
      "Observes the plan supplied to the write store on a required reference and both directions of a declared junction. No provider dispatch or client cache.",
  },
  owns: [
    "src/query-engine/raptor3/shared/storage.ts",
    "src/query-engine/raptor3/shared/query.ts",
  ],
  histories: {
    enumerated: ["child", "members", "inverse", "nested"],
    states: ["child", "members", "inverse", "nested"],
  },
  label: (shape) => shape,
  model: (shape) => memberPlans[shape],
  driver: (shape, observe) => {
    const schema = new EngineSchema(nwSchema);
    const queries = new SqlQueries(schema, new SQLiteAdapter());
    const source =
      shape === "members" ? org : shape === "inverse" ? person : kid;
    const relation =
      shape === "members" ? "members" : shape === "inverse" ? "orgs" : "org";
    const edge = bindMembership(schema, source, relation);
    observe("membership", {
      canonical: edge === schema.membership(source, relation),
      source: edge?.source === source,
      target: edge?.target["~"].names.ts,
      kind: edge?.kind,
    });
    const filter =
      shape === "nested"
        ? { NOT: { org: { is: { members: { some: { id: "p2" } } } } } }
        : shape === "child"
          ? { org: { is: { id: "o|1" } } }
          : {
              [relation]: { some: { id: shape === "members" ? "p2" : "o|1" } },
            };
    const { facts } = queries.prepareSelector(source, filter);
    observe(
      "reads",
      Array.from(facts.reads, (read) =>
        typeof read === "string" ? read : read["~"].names.ts
      ).sort()
    );
  },
  check: (_, trace, expected) => membershipDifference(trace, expected) ?? pass,
  reached: (shape, trace, expected) =>
    membershipDifference(trace, expected) ? [] : [shape],
  calibrations: [
    {
      name: "reverses the referenced endpoint",
      law: "canonical oriented membership",
      history: { enumerated: "child" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "membership"
            ? {
                ...o,
                value: {
                  canonical: true,
                  source: true,
                  target: "kid",
                  kind: "reference",
                },
              }
            : o
        ),
    },
    {
      name: "forgets the link table under NOT",
      law: "junction lookup dependencies",
      history: { enumerated: "nested" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "reads" ? { ...o, value: ["org", "person"] } : o
        ),
    },
  ],
});

// Connecting from the list or from the child writes the same foreign key.
// The two children collide if their compound keys are joined with "|".
async function linkMoves(base: NwClient) {
  await resetAndSeedClient(base);
  await base.org.create({ data: { id: "0-other", title: "Other" } });
  const guarded = base.$extends(
    permissions({
      actor: v.object({ parent: v.boolean(), child: v.boolean() }),
      models: {
        org: { read: true, update: { actor: { parent: true } } },
        kid: { read: true, update: { actor: { child: true } } },
      },
    })
  );
  const rows = () =>
    base.kid.findMany({
      orderBy: [{ org: { id: "asc" } }, { a: "asc" }],
      select: { a: true, b: true, orgId: true },
    });
  const where = { a_b: { a: "x|y", b: "z" } };
  const connect = (child: boolean) =>
    guarded.$as({ parent: true, child }).org.update({
      where: { id: "0-other" },
      data: { kids: { connect: where } },
      select: { id: true },
    });
  const missingKid = (error: unknown) =>
    error instanceof NotFoundError &&
    error.code === VibORMErrorCode.RECORD_NOT_FOUND &&
    error.meta.model === "kid" &&
    error.meta.operation === "update";
  let refused = false;
  try {
    await connect(false);
  } catch (error) {
    if (missingKid(error)) return { wrongRefusal: "missing child" };
    if (
      !hasErrorIdentity(error, {
        name: "NestedWriteError",
        code: VibORMErrorCode.NESTED_WRITE_FAILED,
      })
    )
      return observeProductionError(error);
    refused = true;
  }
  const afterRefusal = await rows();
  try {
    await connect(true);
  } catch (error) {
    if (missingKid(error)) return { failedParentLink: "missing child" };
    return observeProductionError(error);
  }
  const fromParent = await rows();
  let childLinked = false;
  try {
    await guarded.$as({ parent: false, child: true }).kid.update({
      where,
      data: { org: { connect: { id: "o|1" } } },
      select: { a: true },
    });
    childLinked = true;
  } catch (error) {
    if (missingKid(error)) return { failedChildLink: "missing child" };
    if (
      !hasErrorIdentity(error, {
        name: "NestedWriteError",
        code: VibORMErrorCode.NESTED_WRITE_FAILED,
      })
    )
      return observeProductionError(error);
  }
  return {
    refused,
    afterRefusal,
    fromParent,
    childLinked,
    fromChild: await rows(),
  };
}

const originalLinks = [
  { a: "x", b: "y|z", orgId: "o|1" },
  { a: "x|y", b: "z", orgId: "o|1" },
];
const expectedLinks = {
  refused: true,
  childLinked: true,
  afterRefusal: originalLinks,
  fromParent: [{ a: "x|y", b: "z", orgId: "0-other" }, originalLinks[0]],
  fromChild: originalLinks,
};
oracleProperty<"sqlite" | "postgres", typeof expectedLinks>({
  id: "viborm.write.connection-key-holder",
  law: {
    statement:
      "Connecting through a parent requires permission to change the child's foreign key. Connecting from the child requires only read access on the destination.",
    authority:
      "src/query-engine/raptor3/AGENTS.md — linkJudgement and write lookups. docs/content/docs/extensions/permissions.mdx — Writes.",
    limits:
      "One required to-one foreign key on a compound-key child, SQLite3 and PGlite.",
  },
  owns: [
    "src/query-engine/raptor3/shared/storage.ts",
    "src/query-engine/raptor3/write/verbs.ts",
  ],
  histories: { enumerated: ["sqlite", "postgres"], states: ["childKeyGate"] },
  label: (dialect) => dialect,
  model: () => expectedLinks,
  driver: async (dialect, observe) => {
    const { pgClient, sqClient } = await ensureNwEnv();
    observe(
      "links",
      await linkMoves(dialect === "sqlite" ? sqClient : pgClient)
    );
  },
  check: (_, trace, expected) => {
    const actual = trace[0]?.value;
    if (isObservedProductionError(actual)) {
      return violation(
        "links",
        formatObservedProductionError(actual),
        "only authorized foreign keys move"
      );
    }
    return (
      differs("links", "only authorized foreign keys move", actual, expected) ??
      pass
    );
  },
  reached: (_, trace) =>
    isObservedProductionError(trace[0]?.value) ||
    differs(
      "links",
      "only authorized foreign keys move",
      trace[0]?.value,
      expectedLinks
    )
      ? []
      : ["childKeyGate"],
  calibrations: [
    {
      name: "detects a link moved despite the refusal",
      law: "only authorized foreign keys move",
      history: { enumerated: "sqlite" },
      corrupt: (trace) =>
        trace.map((o) => ({
          ...o,
          value: { ...expectedLinks, afterRefusal: expectedLinks.fromParent },
        })),
    },
    {
      name: "rejects unexpected production error on key-holder check",
      law: "only authorized foreign keys move",
      history: { enumerated: "sqlite" },
      corrupt: (trace) =>
        trace.map((o) => ({
          ...o,
          value: {
            kind: "unexpected-error",
            name: "QueryError",
            code: VibORMErrorCode.QUERY_FAILED,
            statementIndex: null,
          },
        })),
    },
  ],
});

type IdentityDialect = "postgres" | "sqlite";

function selectors(dialect: IdentityDialect) {
  const keys = [
    1,
    "1",
    false,
    "false",
    { a: 1 },
    { a: 2 },
    { toString: 42 },
    Object.assign(Object.create(null), { a: 3 }),
    { equals: 2 },
    adversarialDocument(),
    "é",
    "e\u0301",
    // The following two physical TEXT keys coincide under PostgreSQL JSONB.
    ...(dialect === "sqlite"
      ? [
          { a: 1, b: 2 },
          { b: 2, a: 1 },
        ]
      : []),
  ];
  const bytes = [
    adversarialBytes(),
    new Uint8Array([1]),
    new Uint8Array([2]),
    new Uint8Array([5]),
    Buffer.from([3]),
    Buffer.from([4]),
  ];
  return {
    docs: keys.map((key, slot) => ({ key, label: "x", slot })),
    blobs: bytes.map((key, slot) => ({ key, label: "x", slot })),
  };
}

async function connectIdentities(dialect: IdentityDialect) {
  const parent = s.model({
    id: s.string().id(),
    docs: s.toMany(() => doc),
    blobs: s.toMany(() => blob),
  });
  const doc = s
    .model({
      key: s.json(),
      label: s.string(),
      slot: s.int(),
      parentId: s.string().nullable(),
      parent: s
        .toOne(() => parent)
        .fields("parentId")
        .references("id"),
    })
    .id(["key", "label"]);
  const blob = s
    .model({
      key: s.blob(),
      label: s.string(),
      slot: s.int(),
      parentId: s.string().nullable(),
      parent: s
        .toOne(() => parent)
        .fields("parentId")
        .references("id"),
    })
    .id(["key", "label"]);
  const ns = nextNs("nw_identity");
  const pg = dialect === "postgres" ? getPglite() : undefined;
  await pg?.exec(`CREATE SCHEMA "${ns}"`);
  const driver = pg
    ? new PGliteDriver({ client: pg, namespace: ns })
    : new SQLite3Driver();
  const client = createClient({ schema: { parent, doc, blob }, driver });
  try {
    await push(client);
    const { docs, blobs } = selectors(dialect);
    // A row sharing the first key part must never be picked up by either verb.
    await client.doc.createMany({
      data: [...docs, { ...docs[0]!, label: "other", slot: -1 }],
    });
    await client.blob.createMany({
      data: [...blobs, { ...blobs[0]!, label: "other", slot: -1 }],
    });
    for (const { key } of blobs.slice(1)) {
      Object.defineProperty(key, "toJSON", { value: () => "collision" });
    }
    Object.defineProperty(blobs[0]!.key, Symbol.iterator, {
      value: () => {
        throw new Error("custom iterator");
      },
    });
    const docSelectors = docs.map(({ key, label }) => ({
      key_label: { key, label },
    }));
    const blobSelectors = blobs.map(({ key, label }) => ({
      key_label: { key, label },
    }));
    const read = async () => {
      const bySlot = {
        where: { parentId: "p" },
        orderBy: { slot: "asc" },
        select: { slot: true },
      } satisfies Parameters<typeof client.doc.findMany>[0];
      return {
        docs: (await client.doc.findMany(bySlot)).map((r) => r.slot),
        blobs: (await client.blob.findMany(bySlot)).map((r) => r.slot),
      };
    };
    const created = await runObserved(() =>
      client.parent.create({
        data: {
          id: "p",
          docs: { connect: docSelectors },
          blobs: { connect: blobSelectors },
        },
      })
    );
    if (!created.ok) return created.error;
    const connected = await read();
    const updated = await runObserved(() =>
      client.parent.update({
        where: { id: "p" },
        data: {
          docs: { set: docSelectors.slice(-1) },
          blobs: { set: blobSelectors.slice(-1) },
        },
      })
    );
    if (!updated.ok) return updated.error;
    return { connected, retained: await read() };
  } finally {
    await client.$disconnect();
    await pg?.exec(`DROP SCHEMA "${ns}" CASCADE`);
  }
}

oracleProperty<IdentityDialect, unknown>({
  id: "viborm.write.composite-key-membership",
  law: {
    statement:
      "Connecting typed composite keys links exactly the selected rows. Replacing the links with one key retains only that physical row.",
    authority:
      "docs/content/docs/client/nested-writes.mdx — connect and set. AGENTS.md — admission of byte views.",
    limits:
      "SQLite TEXT preserves JSON member order. PGlite JSONB treats reordered objects as the same key. Single writer, nullable foreign keys.",
  },
  owns: [
    "src/query-engine/raptor3/write/verbs.ts",
    "src/query-engine/raptor3/write/store.ts",
    "src/query-engine/raptor3/shared/query.ts",
  ],
  histories: {
    enumerated: ["postgres", "sqlite"],
    states: ["pgKeys", "sqliteTextKeys"],
  },
  label: (dialect) => dialect,
  model: (dialect) => {
    const { docs, blobs } = selectors(dialect);
    return {
      connected: {
        docs: docs.map((row) => row.slot),
        blobs: blobs.map((row) => row.slot),
      },
      retained: { docs: [docs.length - 1], blobs: [blobs.length - 1] },
    };
  },
  driver: async (dialect, observe) => {
    observe("links", await connectIdentities(dialect));
  },
  check: (_, trace, expected) => {
    const actual = trace[0]?.value;
    if (isObservedProductionError(actual)) {
      return violation(
        "links",
        formatObservedProductionError(actual),
        "exact composite membership"
      );
    }
    return (
      differs("links", "exact composite membership", actual, expected) ?? pass
    );
  },
  reached: (dialect, trace) =>
    trace[0]?.checkpoint === "links" &&
    !isObservedProductionError(trace[0]?.value)
      ? [dialect === "postgres" ? "pgKeys" : "sqliteTextKeys"]
      : [],
  calibrations: [
    {
      name: "rejects selecting both orderings of a SQLite JSON key",
      law: "exact composite membership",
      history: { enumerated: "sqlite" },
      corrupt: (trace) =>
        trace.map((o) => {
          const { docs } = selectors("sqlite");
          if (
            !(
              o.value &&
              typeof o.value === "object" &&
              "retained" in o.value &&
              o.value.retained &&
              typeof o.value.retained === "object"
            )
          )
            return o;
          return {
            ...o,
            value: {
              ...o.value,
              retained: {
                ...o.value.retained,
                docs: [docs.length - 2, docs.length - 1],
              },
            },
          };
        }),
    },
    {
      name: "rejects unexpected production error on composite-key connect/set",
      law: "exact composite membership",
      history: { enumerated: "sqlite" },
      corrupt: (trace) =>
        trace.map((o) => ({
          ...o,
          value: {
            kind: "unexpected-error",
            name: "NestedWriteError",
            code: VibORMErrorCode.RECORD_NOT_FOUND,
            statementIndex: null,
          },
        })),
    },
  ],
});

// =============================================================================
// 6. Store Nested Lifecycle Oracle (`keyChanged`, `#spoiled`, `d` create+delete, `#rows`)
// =============================================================================

type StoreLifecycleCase =
  | "parent-pk-rename-and-child-key-move"
  | "create-and-delete-same-child-executes-both"
  | "same-call-spoiled-stale-and-relation-reads"
  | "same-call-rows-push-splice-late-and-presumed";

const STORE_LIFECYCLE_CASES: readonly StoreLifecycleCase[] = [
  "parent-pk-rename-and-child-key-move",
  "create-and-delete-same-child-executes-both",
  "same-call-spoiled-stale-and-relation-reads",
  "same-call-rows-push-splice-late-and-presumed",
];

function expectedStoreLifecycle(kind: StoreLifecycleCase): unknown {
  switch (kind) {
    case "parent-pk-rename-and-child-key-move":
      return {
        renamedId: "p1-new",
        cascadedChildren: [
          { id: "c1", parentId: "p1-new", v: 99, subCount: 1 },
          { id: "c2", parentId: "p1-new", v: 5, subCount: 0 },
        ],
        sameKeyStillMatches: [{ id: "c1", v: 100 }],
        noCascadeOccupiedRefused: true,
        noCascadeAfterClearRenamed: {
          parentId: "p2-new",
          createdPinnedParentId: "p2-new",
        },
        movedChildAndRecreatedOldKey: [
          { id: "c1", v: 55 },
          { id: "c1-moved", v: 100 },
          { id: "c2", v: 5 },
        ],
        intParentIncremented: {
          id: 11,
          childParentId: 11,
          childV: 1,
        },
      };
    case "create-and-delete-same-child-executes-both":
      return {
        soloAuditInserts: 1,
        soloRemainingIds: [],
        pairAuditInserts: 3,
        pairRemainingIds: ["k-keep"],
        deletedCascadeSubs: 0,
      };
    case "same-call-spoiled-stale-and-relation-reads":
      return {
        staleFieldUpdatedThenDeleted: [{ id: "i2", v: 60 }],
        relationFilterSeesNewParentTitle: [
          { id: "i1", v: 77 },
          { id: "i2", v: 77 },
        ],
        fkSpoiledThenRead: {
          srcRemaining: [],
          dstItems: ["m1"],
        },
        deletedAllSpoilsSubsequentUpsert: [{ id: "i1", v: 500 }],
      };
    case "same-call-rows-push-splice-late-and-presumed":
      return {
        pushSpliceTags: [
          { id: "r1", v: 100, tag: "high", subCount: 1 },
          { id: "r2", v: 1, tag: "orig", subCount: 0 },
          { id: "r3", v: 80, tag: "high", subCount: 1 },
        ],
        latePendingFilterTags: [
          { id: "r1", v: 60, tag: "promoted" },
          { id: "r2", v: 15, tag: "orig" },
        ],
        presumedRowKeepsLocalWrite: {
          id: "b1",
          title: "LocalTitle",
          code: "CODE-1",
          itemTags: ["seen-local"],
        },
        junctionLinkedUpdate: [
          { id: "t1", label: "untouched" },
          { id: "t2", label: "linked-updated" },
        ],
        twoLateReadFlushes: {
          id: "r4",
          tag: "after-flush-1",
          v: 777,
          subs: ["sub-flush-1", "sub-flush-2"],
        },
        boundaryFoldAudit: {
          preFlushOnlyAudit: [
            "INSERT:r_fold:init",
            "UPDATE:r_fold:folded-before-flush",
          ],
          preFlushOnlyStoredTag: "folded-before-flush",
          bothSidesAudit: [
            "INSERT:r_both:init",
            "UPDATE:r_both:pre-flush",
            "UPDATE:r_both:post-flush",
          ],
          bothSidesStored: {
            id: "r_both",
            tag: "post-flush",
            subs: ["sub-both"],
          },
        },
        deferredRenameCascadesChild: {
          oldPresent: false,
          renamed: {
            id: "r_renamed",
            tag: "new-child",
            subs: [{ rowId: "r_renamed", label: "sub-cascaded" }],
          },
        },
        cascadeThenReassignChild: {
          parent1Code: 11,
          childParentCode: 30,
          mixedParent: { code: 21, counter: 6, note: "after" },
          mixedChildParentCode: 21,
          autoParentReassignPg: {
            boardId: "ab1",
            kidCounter: 1,
            movedToExisting: true,
          },
          bulkBeforeRenameKid: { parentCode: 41, counter: 1 },
          autoRenameByUniqueSlug: {
            pg: [{ id: 50, slug: "new", note: "renamed" }],
            sqlite: [{ id: 50, slug: "new", note: "renamed" }],
          },
        },
      };
    default: {
      const _never: never = kind;
      throw new Error(String(_never));
    }
  }
}

async function runStoreLifecycleCase(
  kind: StoreLifecycleCase
): Promise<unknown> {
  if (kind === "parent-pk-rename-and-child-key-move") {
    const parent = s.model({
      id: s.string().id(),
      title: s.string(),
      cascaded: s.toMany(() => cascadedChild),
      pinned: s.toMany(() => pinnedChild),
    });
    const cascadedChild = s.model({
      id: s.string().id(),
      parentId: s.string(),
      v: s.int(),
      parent: s
        .toOne(() => parent)
        .fields("parentId")
        .references("id")
        .onUpdate("cascade")
        .onDelete("cascade"),
      subs: s.toMany(() => cascadedSub),
    });
    const cascadedSub = s.model({
      id: s.string().id(),
      childId: s.string(),
      child: s
        .toOne(() => cascadedChild)
        .fields("childId")
        .references("id")
        .onUpdate("cascade")
        .onDelete("cascade"),
    });
    const pinnedChild = s.model({
      id: s.string().id(),
      parentId: s.string(),
      v: s.int(),
      parent: s
        .toOne(() => parent)
        .fields("parentId")
        .references("id")
        .onUpdate("noAction")
        .onDelete("cascade"),
    });
    const intParent = s.model({
      id: s.int().id(),
      label: s.string(),
      kids: s.toMany(() => intKid),
    });
    const intKid = s.model({
      id: s.string().id(),
      parentId: s.int(),
      v: s.int(),
      parent: s
        .toOne(() => intParent)
        .fields("parentId")
        .references("id")
        .onUpdate("cascade")
        .onDelete("cascade"),
    });

    const driver = new SQLite3Driver();
    const client = createClient({
      schema: {
        parent,
        cascadedChild,
        cascadedSub,
        pinnedChild,
        intParent,
        intKid,
      },
      driver,
    });
    try {
      await push(client);
      await client.parent.create({
        data: {
          id: "p1",
          title: "One",
          cascaded: {
            create: [
              { id: "c1", v: 10 },
              { id: "c2", v: 5 },
            ],
          },
        },
      });
      await client.parent.create({
        data: {
          id: "p2",
          title: "Two",
          pinned: { create: [{ id: "pk1", v: 10 }] },
        },
      });
      await client.intParent.create({
        data: {
          id: 1,
          label: "One",
          kids: { create: [{ id: "ik1", v: 1 }] },
        },
      });

      // 1a: Parent PK rename with onUpdate("cascade") + non-plain nested updateMany on children
      // (non-plain forces `rs()` -> `#spoiled()` -> `meta.v` at store.ts L801)
      const renamed = await runObserved(() =>
        client.parent.update({
          where: { id: "p1" },
          data: {
            id: "p1-new",
            cascaded: {
              updateMany: {
                where: { v: { gte: 10 } },
                data: { v: 99, subs: { create: [{ id: "cs1" }] } },
              },
            },
          },
          select: {
            id: true,
            cascaded: {
              select: {
                id: true,
                parentId: true,
                v: true,
                subs: { select: { id: true } },
              },
              orderBy: { id: "asc" },
            },
          },
        })
      );
      if (!renamed.ok) return renamed.error;

      // 1b: Parent PK same-value write (keyMoved && !keyChanged)
      const sameKey = await runObserved(() =>
        client.parent.update({
          where: { id: "p1-new" },
          data: {
            id: "p1-new",
            cascaded: {
              updateMany: {
                where: { v: { gte: 50 } },
                data: { v: 100 },
              },
            },
          },
          select: {
            cascaded: {
              where: { v: { gte: 50 } },
              select: { id: true, v: true },
              orderBy: { id: "asc" },
            },
          },
        })
      );
      if (!sameKey.ok) return sameKey.error;

      // 1c: Parent PK rename with non-cascading child is refused while occupied,
      // then succeeds once vacant (exercising `meta.s` lookup on non-cascading edge)
      const occupiedRefusal = await runObserved(() =>
        client.parent.update({
          where: { id: "p2" },
          data: {
            id: "p2-new",
            pinned: { updateMany: { where: { v: 10 }, data: { v: 20 } } },
          },
        })
      );
      if (
        occupiedRefusal.ok ||
        !hasErrorIdentity(occupiedRefusal.raw, { name: "NestedWriteError" })
      ) {
        return occupiedRefusal.ok
          ? "occupied-no-cascade-unexpectedly-succeeded"
          : occupiedRefusal.error;
      }
      await client.pinnedChild.delete({ where: { id: "pk1" } });
      const noCascade = await runObserved(() =>
        client.parent.update({
          where: { id: "p2" },
          data: {
            id: "p2-new",
            pinned: {
              updateMany: { where: { v: 10 }, data: { v: 20 } },
              create: [{ id: "pk2", v: 7 }],
            },
          },
          select: {
            id: true,
            pinned: { select: { parentId: true } },
          },
        })
      );
      if (!noCascade.ok) return noCascade.error;

      // 1d: Child PK rename + upsert targeting the OLD key in the same call (#left)
      const movedChild = await runObserved(() =>
        client.parent.update({
          where: { id: "p1-new" },
          data: {
            cascaded: {
              update: {
                where: { id: "c1" },
                data: { id: "c1-moved" },
              },
              upsert: {
                where: { id: "c1" },
                create: { id: "c1", v: 55 },
                update: { v: 999 },
              },
            },
          },
          select: {
            cascaded: {
              select: { id: true, v: true },
              orderBy: { id: "asc" },
            },
          },
        })
      );
      if (!movedChild.ok) return movedChild.error;

      // 1e: Arithmetic (Pending) PK update on intParent with cascaded child
      const incParent = await runObserved(() =>
        client.intParent.update({
          where: { id: 1 },
          data: {
            id: { increment: 10 },
          },
          select: {
            id: true,
            kids: { select: { parentId: true, v: true } },
          },
        })
      );
      if (!incParent.ok) return incParent.error;

      return {
        renamedId: renamed.value.id,
        cascadedChildren: renamed.value.cascaded.map((c) => ({
          id: c.id,
          parentId: c.parentId,
          v: c.v,
          subCount: c.subs.length,
        })),
        sameKeyStillMatches: sameKey.value.cascaded,
        noCascadeOccupiedRefused: !occupiedRefusal.ok,
        noCascadeAfterClearRenamed: {
          parentId: noCascade.value.id,
          createdPinnedParentId: noCascade.value.pinned[0]?.parentId ?? null,
        },
        movedChildAndRecreatedOldKey: movedChild.value.cascaded,
        intParentIncremented: {
          id: incParent.value.id,
          childParentId: incParent.value.kids[0]?.parentId ?? null,
          childV: incParent.value.kids[0]?.v ?? null,
        },
      };
    } finally {
      await client.$disconnect();
    }
  }

  if (kind === "create-and-delete-same-child-executes-both") {
    const holder = s
      .model({
        id: s.string().id(),
        name: s.string(),
        drafts: s.toMany(() => ephem).name("drafts"),
        cleanup: s.toMany(() => ephem).name("cleanup"),
      })
      .map("sl_holder");
    const ephem = s
      .model({
        id: s.string().id(),
        draftHolderId: s.string(),
        cleanHolderId: s.string(),
        label: s.string(),
        draftHolder: s
          .toOne(() => holder)
          .name("drafts")
          .fields("draftHolderId")
          .references("id")
          .onDelete("cascade"),
        cleanHolder: s
          .toOne(() => holder)
          .name("cleanup")
          .fields("cleanHolderId")
          .references("id")
          .onDelete("cascade"),
        subs: s.toMany(() => ephemSub),
      })
      .map("sl_ephem");
    const ephemSub = s
      .model({
        id: s.string().id(),
        ephemId: s.string(),
        ephem: s
          .toOne(() => ephem)
          .fields("ephemId")
          .references("id")
          .onDelete("cascade"),
      })
      .map("sl_ephem_sub");

    const driver = new SQLite3Driver();
    const client = createClient({
      schema: { holder, ephem, ephemSub },
      driver,
    });
    try {
      await push(client);
      await client.$executeRaw(
        sql`CREATE TABLE sl_insert_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, ephem_id TEXT NOT NULL)`
      );
      await client.$executeRaw(
        sql`CREATE TRIGGER sl_ephem_audit AFTER INSERT ON sl_ephem BEGIN INSERT INTO sl_insert_audit(ephem_id) VALUES (NEW.id); END`
      );
      await client.holder.create({ data: { id: "h1", name: "Holder" } });

      const countAudits = async () => {
        const res = await client.$queryRaw<{ c: number }>(
          sql`SELECT COUNT(*) AS c FROM sl_insert_audit`
        );
        return Number(res[0]?.c ?? 0);
      };

      // 2a: Single row created then deleted in the same call still executes physical INSERT + DELETE
      const solo = await runObserved(() =>
        client.holder.update({
          where: { id: "h1" },
          data: {
            drafts: {
              create: [{ id: "e-temp", cleanHolderId: "h1", label: "tmp" }],
            },
            cleanup: {
              delete: [{ id: "e-temp" }],
            },
          },
        })
      );
      if (!solo.ok) return solo.error;
      const soloAuditInserts = await countAudits();
      const soloRemainingIds = (
        await client.ephem.findMany({ orderBy: { id: "asc" } })
      ).map((r) => r.id);

      // 2b: Create two rows and delete only the second; both physically insert, only first persists
      const pair = await runObserved(() =>
        client.holder.update({
          where: { id: "h1" },
          data: {
            drafts: {
              create: [
                {
                  id: "k-keep",
                  cleanHolderId: "h1",
                  label: "keep",
                  subs: { create: [{ id: "sub1" }] },
                },
                { id: "k-drop", cleanHolderId: "h1", label: "drop" },
              ],
            },
            cleanup: {
              delete: [{ id: "k-drop" }],
            },
          },
        })
      );
      if (!pair.ok) return pair.error;
      const pairAuditInserts = await countAudits();
      const pairRemainingIds = (
        await client.ephem.findMany({ orderBy: { id: "asc" } })
      ).map((r) => r.id);

      // 2c: Deleting a persisted ephem cascades its sub and spoils dependent reads (#cascades)
      const del = await runObserved(() =>
        client.holder.update({
          where: { id: "h1" },
          data: {
            drafts: { delete: [{ id: "k-keep" }] },
          },
        })
      );
      if (!del.ok) return del.error;
      const deletedCascadeSubs = await client.ephemSub.count();

      return {
        soloAuditInserts,
        soloRemainingIds,
        pairAuditInserts,
        pairRemainingIds,
        deletedCascadeSubs,
      };
    } finally {
      await client.$disconnect();
    }
  }

  if (kind === "same-call-spoiled-stale-and-relation-reads") {
    const bucket = s.model({
      id: s.string().id(),
      title: s.string(),
      items: s.toMany(() => item),
      asDst: s.toMany(() => hub),
    });
    const grp = s.model({
      id: s.string().id(),
      items: s.toMany(() => item),
      hubs: s.toMany(() => hub),
    });
    const item = s.model({
      id: s.string().id(),
      bucketId: s.string(),
      grpId: s.string().nullable(),
      v: s.int(),
      bucket: s
        .toOne(() => bucket)
        .fields("bucketId")
        .references("id")
        .onDelete("cascade"),
      grp: s
        .toOne(() => grp)
        .fields("grpId")
        .references("id")
        .onDelete("setNull"),
    });
    const hub = s.model({
      id: s.string().id(),
      grpId: s.string(),
      dstId: s.string(),
      grp: s
        .toOne(() => grp)
        .fields("grpId")
        .references("id"),
      dst: s
        .toOne(() => bucket)
        .fields("dstId")
        .references("id"),
    });

    const driver = new SQLite3Driver();
    const client = createClient({ schema: { bucket, grp, item, hub }, driver });
    try {
      await push(client);
      await client.bucket.create({
        data: {
          id: "b1",
          title: "Old",
          items: {
            create: [
              { id: "i1", v: 10 },
              { id: "i2", v: 60 },
            ],
          },
        },
      });

      // 3a: updateMany spoils `v` (stale Set{"v"}), then deleteMany filters on `v >= 100`
      const staleField = await runObserved(() =>
        client.bucket.update({
          where: { id: "b1" },
          data: {
            items: {
              updateMany: { where: { v: { lt: 50 } }, data: { v: 100 } },
              deleteMany: { v: { gte: 100 } },
            },
          },
          select: {
            items: { select: { id: true, v: true }, orderBy: { id: "asc" } },
          },
        })
      );
      if (!staleField.ok) return staleField.error;

      // 3b: Parent title mutated + relation filter `bucket: { title: "Fresh" }` in same call
      await client.item.create({ data: { id: "i1", bucketId: "b1", v: 10 } });
      const relFilter = await runObserved(() =>
        client.bucket.update({
          where: { id: "b1" },
          data: {
            title: "Fresh",
            items: {
              updateMany: {
                where: { bucket: { title: "Fresh" } },
                data: { v: 77 },
              },
            },
          },
          select: {
            items: { select: { id: true, v: true }, orderBy: { id: "asc" } },
          },
        })
      );
      if (!relFilter.ok) return relFilter.error;

      // 3c: updateMany via `grp` moves FK `bucketId` on item (stale has reference pair target),
      // then sibling relation `dst` reads dst's items in the same call
      await client.grp.create({ data: { id: "g1" } });
      await client.bucket.create({
        data: {
          id: "src",
          title: "Src",
          items: { create: [{ id: "m1", grpId: "g1", v: 1 }] },
        },
      });
      await client.bucket.create({ data: { id: "dst", title: "Dst" } });
      await client.hub.create({
        data: { id: "h1", grpId: "g1", dstId: "dst" },
      });
      const fkMove = await runObserved(() =>
        client.hub.update({
          where: { id: "h1" },
          data: {
            grp: {
              update: {
                items: {
                  updateMany: {
                    where: { id: "m1" },
                    data: { bucketId: "dst" },
                  },
                },
              },
            },
            dst: {
              update: {
                items: {
                  updateMany: { where: { v: 1 }, data: { v: 2 } },
                },
              },
            },
          },
          select: {
            dst: {
              select: {
                items: {
                  where: { v: 2 },
                  select: { id: true },
                  orderBy: { id: "asc" },
                },
              },
            },
          },
        })
      );
      if (!fkMove.ok) return fkMove.error;
      const srcRemaining = (
        await client.item.findMany({ where: { bucketId: "src" } })
      ).map((r) => r.id);

      // 3d: deleteMany spoils whole model (stale === true), then upsert in same call must create fresh row
      const delAllUpsert = await runObserved(() =>
        client.bucket.update({
          where: { id: "b1" },
          data: {
            items: {
              deleteMany: {},
              upsert: {
                where: { id: "i1" },
                create: { id: "i1", v: 500 },
                update: { v: 999 },
              },
            },
          },
          select: {
            items: { select: { id: true, v: true }, orderBy: { id: "asc" } },
          },
        })
      );
      if (!delAllUpsert.ok) return delAllUpsert.error;

      return {
        staleFieldUpdatedThenDeleted: staleField.value.items,
        relationFilterSeesNewParentTitle: relFilter.value.items,
        fkSpoiledThenRead: {
          srcRemaining,
          dstItems: fkMove.value.dst.items.map((r) => r.id),
        },
        deletedAllSpoilsSubsequentUpsert: delAllUpsert.value.items,
      };
    } finally {
      await client.$disconnect();
    }
  }

  // same-call-rows-push-splice-late-and-presumed
  const board = s.model({
    id: s.string().id(),
    title: s.string(),
    code: s.string(),
    first: s.toMany(() => row).name("first"),
    second: s.toMany(() => row).name("second"),
    third: s.toMany(() => row).name("third"),
    tags: s.toMany(() => jtag),
  });
  const row = s.model({
    id: s.string().id(),
    firstBoardId: s.string(),
    secondBoardId: s.string(),
    thirdBoardId: s.string().nullable(),
    v: s.int(),
    tag: s.string(),
    firstBoard: s
      .toOne(() => board)
      .name("first")
      .fields("firstBoardId")
      .references("id")
      .onDelete("cascade"),
    secondBoard: s
      .toOne(() => board)
      .name("second")
      .fields("secondBoardId")
      .references("id")
      .onDelete("cascade"),
    thirdBoard: s
      .toOne(() => board)
      .name("third")
      .fields("thirdBoardId")
      .references("id")
      .onDelete("setNull"),
    subs: s.toMany(() => rowSub),
  });
  const rowSub = s.model({
    id: s.int().id().increment(),
    label: s.string(),
    rowId: s.string(),
    row: s
      .toOne(() => row)
      .fields("rowId")
      .references("id")
      .onUpdate("cascade")
      .onDelete("cascade"),
  });
  const jtag = s.model({
    id: s.string().id(),
    label: s.string(),
    boards: s.toMany(() => board),
    notes: s.toMany(() => jtagNote),
  });
  const jtagNote = s.model({
    id: s.string().id(),
    jtagId: s.string(),
    jtag: s
      .toOne(() => jtag)
      .fields("jtagId")
      .references("id")
      .onDelete("cascade"),
  });

  const driver = new SQLite3Driver();
  const client = createClient({
    schema: { board, row, rowSub, jtag, jtagNote },
    driver,
  });
  try {
    await push(client);
    await client.jtag.createMany({
      data: [
        { id: "t1", label: "untouched" },
        { id: "t2", label: "before" },
      ],
    });
    await client.board.create({
      data: {
        id: "b1",
        title: "Initial",
        code: "CODE-1",
        tags: { connect: [{ id: "t1" }, { id: "t2" }] },
        first: {
          create: [
            {
              id: "r1",
              secondBoardId: "b1",
              thirdBoardId: "b1",
              v: 1,
              tag: "orig",
            },
            {
              id: "r2",
              secondBoardId: "b1",
              thirdBoardId: "b1",
              v: 100,
              tag: "orig",
            },
          ],
        },
      },
    });

    // 4a: First relation creates r3 with `v: 80` (not in DB -> `rows.push` L943!),
    // updates r1 into `v >= 50`, and moves r2 out of `v >= 50` (`rows.splice` L944!),
    // then second relation runs a nested (non-plain) updateMany with `where: { v: { gte: 50 } }`.
    const pushSplice = await runObserved(() =>
      client.board.update({
        where: { id: "b1" },
        data: {
          first: {
            create: [{ id: "r3", secondBoardId: "b1", v: 80, tag: "orig" }],
            update: [
              { where: { id: "r1" }, data: { v: 100 } },
              { where: { id: "r2" }, data: { v: 1 } },
            ],
          },
          second: {
            updateMany: {
              where: { v: { gte: 50 } },
              data: {
                tag: "high",
                subs: { create: [{ label: "sub-high" }] },
              },
            },
          },
        },
        select: {
          first: {
            select: {
              id: true,
              v: true,
              tag: true,
              subs: { select: { id: true } },
            },
            orderBy: { id: "asc" },
          },
        },
      })
    );
    if (!pushSplice.ok) return pushSplice.error;

    // 4b: Pending arithmetic increment in first relation forces `#holds === undefined` -> `#rows(q, true)` (late)
    await client.row.delete({ where: { id: "r3" } });
    await client.row.update({
      where: { id: "r1" },
      data: { v: 10, tag: "orig" },
    });
    await client.row.update({
      where: { id: "r2" },
      data: { v: 15, tag: "orig" },
    });
    const latePending = await runObserved(() =>
      client.board.update({
        where: { id: "b1" },
        data: {
          first: {
            update: { where: { id: "r1" }, data: { v: { increment: 50 } } },
          },
          second: {
            updateMany: {
              where: { v: { gte: 50 } },
              data: {
                tag: "promoted",
                subs: { create: [{ label: "sub-promoted" }] },
              },
            },
          },
        },
        select: {
          first: {
            select: { id: true, v: true, tag: true },
            orderBy: { id: "asc" },
          },
        },
      })
    );
    if (!latePending.ok) return latePending.error;

    // 4c: Presumed root row (`meta.p`) updated locally, then read back via nested relation filter
    const presumed = await runObserved(() =>
      client.board.update({
        where: { id: "b1" },
        data: {
          title: "LocalTitle",
          first: {
            updateMany: {
              where: { firstBoard: { title: "LocalTitle" } },
              data: { tag: "seen-local" },
            },
          },
        },
        select: {
          id: true,
          title: true,
          code: true,
          first: { select: { tag: true }, take: 1 },
        },
      })
    );
    if (!presumed.ok) return presumed.error;

    // 4d: Junction disconnect combined with nested non-plain updateMany (#linked in #rows)
    const junc = await runObserved(() =>
      client.board.update({
        where: { id: "b1" },
        data: {
          tags: {
            disconnect: [{ id: "t1" }],
            updateMany: {
              where: { label: { not: "" } },
              data: {
                label: "linked-updated",
                notes: { create: [{ id: "jn1" }] },
              },
            },
          },
        },
      })
    );
    if (!junc.ok) return junc.error;
    const allTags = await client.jtag.findMany({
      select: { id: true, label: true },
      orderBy: { id: "asc" },
    });

    // 4e: Two late-read flushes in a single nested write on a newly created row:
    // First late read flushes [board update, r4 insert]; second late read flushes
    // [r4 tag update, sub-flush-1 insert]; replay must preserve log slots so the
    // second post-flush scalar update (`v: 777`) and `sub-flush-2` both execute.
    const twoFlush = await runObserved(() =>
      client.board.update({
        where: { id: "b1" },
        data: {
          title: "TwoFlush",
          first: {
            create: [{ id: "r4", secondBoardId: "b1", v: 1, tag: "init" }],
          },
          second: {
            updateMany: [
              {
                where: {
                  id: "r4",
                  firstBoard: { title: "TwoFlush" },
                },
                data: {
                  tag: "after-flush-1",
                  subs: { create: [{ label: "sub-flush-1" }] },
                },
              },
              {
                where: {
                  id: "r4",
                  firstBoard: { title: "TwoFlush" },
                  subs: { some: { label: "sub-flush-1" } },
                },
                data: {
                  v: 777,
                  subs: { create: [{ label: "sub-flush-2" }] },
                },
              },
            ],
          },
        },
      })
    );
    if (!twoFlush.ok) return twoFlush.error;
    const r4Fresh = await client.row.findUnique({
      where: { id: "r4" },
      select: {
        id: true,
        tag: true,
        v: true,
        subs: { select: { label: true }, orderBy: { label: "asc" } },
      },
    });

    // 4f: Folded scalar write sitting at the flush boundary vs genuine post-flush
    // update, verified with SQLite AFTER INSERT / AFTER UPDATE audit triggers.
    await client.$executeRawUnsafe(
      'CREATE TABLE "_row_audit" ("seq" INTEGER PRIMARY KEY AUTOINCREMENT, "entry" TEXT NOT NULL)'
    );
    await client.$executeRawUnsafe(
      `CREATE TRIGGER "_row_audit_ins" AFTER INSERT ON "row" BEGIN INSERT INTO "_row_audit"("entry") VALUES ('INSERT:' || NEW."id" || ':' || NEW."tag"); END`
    );
    await client.$executeRawUnsafe(
      `CREATE TRIGGER "_row_audit_upd" AFTER UPDATE ON "row" BEGIN INSERT INTO "_row_audit"("entry") VALUES ('UPDATE:' || NEW."id" || ':' || NEW."tag"); END`
    );
    const readAuditFor = async (rowId: string) => {
      const rows = await client.$queryRawUnsafe<{ entry: string }>(
        `SELECT "entry" FROM "_row_audit" WHERE "entry" LIKE '%:${rowId}:%' ORDER BY "seq" ASC`
      );
      return rows.map((r) => r.entry);
    };

    // Part 1: Pre-flush folded write only (`second.update` runs BEFORE `third.updateMany`
    // late read) — followed by a late read that touches another row (`r1`). Replay must
    // NOT emit a spurious UPDATE on `r_fold`.
    const preFlushOnly = await runObserved(() =>
      client.board.update({
        where: { id: "b1" },
        data: {
          title: "BoundaryPreOnly",
          first: {
            create: [
              {
                id: "r_fold",
                secondBoardId: "b1",
                thirdBoardId: "b1",
                v: 1,
                tag: "init",
              },
            ],
          },
          second: {
            update: [
              {
                where: { id: "r_fold" },
                data: { tag: "folded-before-flush" },
              },
            ],
          },
          third: {
            updateMany: {
              where: { id: "r1", firstBoard: { title: "BoundaryPreOnly" } },
              data: {
                tag: "r1-boundary",
                subs: { create: [{ label: "sub-r1-boundary" }] },
              },
            },
          },
        },
      })
    );
    if (!preFlushOnly.ok) return preFlushOnly.error;
    const preFlushOnlyAudit = await readAuditFor("r_fold");
    const rFoldFresh = await client.row.findUnique({
      where: { id: "r_fold" },
      select: { tag: true },
    });

    // Part 2: Both sides of the flush boundary on one newly created row —
    // `second.update` folds `pre-flush` into INSERT, then `third.updateMany`
    // forces a late read and applies `post-flush` in exactly one UPDATE.
    const bothSides = await runObserved(() =>
      client.board.update({
        where: { id: "b1" },
        data: {
          title: "BoundaryBoth",
          first: {
            create: [
              {
                id: "r_both",
                secondBoardId: "b1",
                thirdBoardId: "b1",
                v: 1,
                tag: "init",
              },
            ],
          },
          second: {
            update: [{ where: { id: "r_both" }, data: { tag: "pre-flush" } }],
          },
          third: {
            updateMany: {
              where: { id: "r_both", firstBoard: { title: "BoundaryBoth" } },
              data: {
                tag: "post-flush",
                subs: { create: [{ label: "sub-both" }] },
              },
            },
          },
        },
      })
    );
    if (!bothSides.ok) return bothSides.error;
    const bothSidesAudit = await readAuditFor("r_both");
    const rBothFresh = await client.row.findUnique({
      where: { id: "r_both" },
      select: {
        id: true,
        tag: true,
        subs: { select: { label: true }, orderBy: { label: "asc" } },
      },
    });

    // 4g: Deferred PK rename on a newly created row with a cascading child after
    // a late read (`first` creates `r_new` + `sub-cascaded`, `second.updateMany`
    // triggers a late read on `r1`, `third.update` renames `r_new` -> `r_renamed`).
    // Both prefix INSERTs must carry `r_new` so FK validation succeeds, then the
    // queued UPDATE renames `r_new` and cascades `rowSub.rowId` to `r_renamed`.
    const deferredRename = await runObserved(() =>
      client.board.update({
        where: { id: "b1" },
        data: {
          title: "DeferredCascade",
          first: {
            create: [
              {
                id: "r_new",
                secondBoardId: "b1",
                thirdBoardId: "b1",
                v: 1,
                tag: "new-child",
                subs: { create: [{ label: "sub-cascaded" }] },
              },
            ],
          },
          second: {
            updateMany: {
              where: { id: "r1", firstBoard: { title: "DeferredCascade" } },
              data: {
                tag: "r1-deferred-cascade",
                subs: { create: [{ label: "sub-r1-deferred" }] },
              },
            },
          },
          third: {
            update: [{ where: { id: "r_new" }, data: { id: "r_renamed" } }],
          },
        },
      })
    );
    if (!deferredRename.ok) return deferredRename.error;
    const oldNewRow = await client.row.findUnique({ where: { id: "r_new" } });
    const renamedRow = await client.row.findUnique({
      where: { id: "r_renamed" },
      select: {
        id: true,
        tag: true,
        subs: {
          select: { rowId: true, label: true },
          orderBy: { label: "asc" },
        },
      },
    });

    // 4h: Queued cascade on a newly created parent (`code: 10` -> `{ increment: 1 }`)
    // followed by a literal reassignment of the newly created child's cascading FK
    // to another parent (`code: 30`). Because `child.parentCode` was saved in `meta.b`
    // for the prefix INSERT (`10`), the later literal write (`30`) must NOT fold away
    // into the INSERT — it must queue an UPDATE after the cascade so `30` persists.
    const cBoard = s.model({
      id: s.string().id(),
      pCreate: s.toMany(() => cParent).name("pCreate"),
      kCreate: s.toMany(() => cKid).name("kCreate"),
      pBump: s.toMany(() => cParent).name("pBump"),
      kMove: s.toMany(() => cKid).name("kMove"),
      pMixed: s.toMany(() => cParent).name("pMixed"),
    });
    const cParent = s.model({
      id: s.string().id(),
      code: s.int().unique(),
      counter: s.int().default(0),
      note: s.string().nullable(),
      createBoardId: s.string(),
      bumpBoardId: s.string(),
      mixedBoardId: s.string().nullable(),
      createBoard: s
        .toOne(() => cBoard)
        .name("pCreate")
        .fields("createBoardId")
        .references("id")
        .onDelete("cascade"),
      bumpBoard: s
        .toOne(() => cBoard)
        .name("pBump")
        .fields("bumpBoardId")
        .references("id")
        .onDelete("cascade"),
      mixedBoard: s
        .toOne(() => cBoard)
        .name("pMixed")
        .fields("mixedBoardId")
        .references("id")
        .onDelete("setNull"),
      kids: s.toMany(() => cKid),
    });
    const cKid = s.model({
      id: s.string().id(),
      parentCode: s.int(),
      counter: s.int().default(0),
      createBoardId: s.string(),
      moveBoardId: s.string(),
      createBoard: s
        .toOne(() => cBoard)
        .name("kCreate")
        .fields("createBoardId")
        .references("id")
        .onDelete("cascade"),
      moveBoard: s
        .toOne(() => cBoard)
        .name("kMove")
        .fields("moveBoardId")
        .references("id")
        .onDelete("cascade"),
      parent: s
        .toOne(() => cParent)
        .fields("parentCode")
        .references("code")
        .onUpdate("cascade")
        .onDelete("cascade"),
    });
    const cClient = createClient({
      schema: { cBoard, cParent, cKid },
      driver: new SQLite3Driver(),
    });
    let cascadeThenReassignChild: {
      parent1Code: number | null;
      childParentCode: number | null;
      mixedParent: {
        code: number;
        counter: number;
        note: string | null;
      } | null;
      mixedChildParentCode: number | null;
      autoParentReassignPg: {
        boardId: string;
        kidCounter: number | null;
        movedToExisting: boolean;
      };
      bulkBeforeRenameKid: {
        parentCode: number;
        counter: number;
      } | null;
      autoRenameByUniqueSlug: {
        pg: { id: number; slug: string; note: string | null }[];
        sqlite: { id: number; slug: string; note: string | null }[];
      };
    };
    try {
      await push(cClient);
      await cClient.cBoard.create({
        data: {
          id: "cb1",
          pCreate: {
            create: [
              {
                id: "cp-existing",
                code: 30,
                counter: 0,
                note: null,
                bumpBoardId: "cb1",
              },
            ],
          },
        },
      });
      const cascadeReassign = await runObserved(() =>
        cClient.cBoard.update({
          where: { id: "cb1" },
          data: {
            pCreate: {
              create: [
                {
                  id: "cp-new",
                  code: 10,
                  counter: 0,
                  note: null,
                  bumpBoardId: "cb1",
                },
                {
                  id: "cp-mixed",
                  code: 20,
                  counter: 5,
                  note: null,
                  bumpBoardId: "cb1",
                  mixedBoardId: "cb1",
                },
              ],
            },
            kCreate: {
              create: [
                { id: "ck-new", parentCode: 10, moveBoardId: "cb1" },
                { id: "ck-mixed", parentCode: 20, moveBoardId: "cb1" },
              ],
            },
            pBump: {
              update: [
                { where: { id: "cp-new" }, data: { code: { increment: 1 } } },
                {
                  where: { id: "cp-mixed" },
                  data: { counter: { increment: 1 } },
                },
              ],
            },
            kMove: {
              update: [{ where: { id: "ck-new" }, data: { parentCode: 30 } }],
            },
            // Mixed queued update on cp-mixed: sets already-saved `counter` AND
            // renames cascading key `code` (20 -> 21) AND updates nullable `note`
            // (null -> "after"). Both cp-mixed and ck-mixed INSERTs must use 20,
            // then the queued UPDATE moves both to 21 cleanly.
            pMixed: {
              update: [
                {
                  where: { id: "cp-mixed" },
                  data: { counter: 6, code: 21, note: "after" },
                },
              ],
            },
          },
        })
      );
      if (!cascadeReassign.ok) return cascadeReassign.error;
      const freshParent = await cClient.cParent.findUnique({
        where: { id: "cp-new" },
        select: { code: true },
      });
      const freshKid = await cClient.cKid.findUnique({
        where: { id: "ck-new" },
        select: { parentCode: true },
      });
      const freshMixedParent = await cClient.cParent.findUnique({
        where: { id: "cp-mixed" },
        select: { code: true, counter: true, note: true },
      });
      const freshMixedKid = await cClient.cKid.findUnique({
        where: { id: "ck-mixed" },
        select: { parentCode: true },
      });
      // 4j. Bulk updateMany on a newly created parent's children followed by a
      //     cascading rename of the parent's referenced key in the same call:
      //     Store.a must snapshot the membership key (`40`) before the rename (`41`)
      //     mutates the live parent row so the bulk update hits the child first.
      const bulkBeforeRename = await runObserved(() =>
        cClient.cBoard.update({
          where: { id: "cb1" },
          data: {
            pCreate: {
              create: [
                {
                  id: "cp-bulk",
                  code: 40,
                  bumpBoardId: "cb1",
                  kids: {
                    create: [
                      {
                        id: "ck-bulk",
                        counter: 0,
                        createBoardId: "cb1",
                        moveBoardId: "cb1",
                      },
                    ],
                  },
                },
              ],
            },
            pBump: {
              update: [
                {
                  where: { id: "cp-bulk" },
                  data: {
                    kids: {
                      updateMany: {
                        where: {},
                        data: { counter: { increment: 1 } },
                      },
                    },
                  },
                },
                {
                  where: { id: "cp-bulk" },
                  data: { code: 41 },
                },
              ],
            },
          },
        })
      );
      if (!bulkBeforeRename.ok) return bulkBeforeRename.error;
      const freshBulkKid = await cClient.cKid.findUnique({
        where: { id: "ck-bulk" },
        select: { parentCode: true, counter: true },
      });

      // 4i & 4k. PostgreSQL (PGlite) & SQLite3:
      //     4i: auto-increment parent created with a child whose mixed queued
      //         update increments a counter and reassigns parentId to an existing
      //         parent while selecting ONLY the root key.
      //     4k: auto-increment child created with unique `slug: "new"`, then
      //         renamed (`id: 50`) in a sibling relation selected by `slug: "new"`.
      //         The captured Pending key must resolve to the generated INSERT ID
      //         even after Store.u overwrites live `row.id = 50`.
      const aBoard = s.model({
        id: s.string().id(),
        parents: s.toMany(() => aParent),
        kids: s.toMany(() => aKid),
        nCreate: s.toMany(() => aNamed).name("aNamedCreate"),
        nRename: s.toMany(() => aNamed).name("aNamedRename"),
      });
      const aParent = s.model({
        id: s.int().id().increment(),
        boardId: s.string(),
        board: s
          .toOne(() => aBoard)
          .fields("boardId")
          .references("id")
          .onDelete("cascade"),
        kids: s.toMany(() => aKid),
      });
      const aKid = s.model({
        id: s.string().id(),
        counter: s.int().default(0),
        parentId: s.int(),
        boardId: s.string(),
        parent: s
          .toOne(() => aParent)
          .fields("parentId")
          .references("id")
          .onDelete("cascade"),
        board: s
          .toOne(() => aBoard)
          .fields("boardId")
          .references("id")
          .onDelete("cascade"),
      });
      const aNamed = s.model({
        id: s.int().id().increment(),
        slug: s.string().unique(),
        note: s.string().nullable(),
        createBoardId: s.string(),
        renameBoardId: s.string(),
        createBoard: s
          .toOne(() => aBoard)
          .name("aNamedCreate")
          .fields("createBoardId")
          .references("id")
          .onDelete("cascade"),
        renameBoard: s
          .toOne(() => aBoard)
          .name("aNamedRename")
          .fields("renameBoardId")
          .references("id")
          .onDelete("cascade"),
      });
      const pg = getPglite();
      const autoNs = nextNs("store_autoparent");
      await pg.exec(`CREATE SCHEMA "${autoNs}";`);
      const pgAutoClient = createClient({
        schema: { aBoard, aParent, aKid, aNamed },
        driver: new PGliteDriver({ client: pg, namespace: autoNs }),
      });
      const sqAutoClient = createClient({
        schema: { aBoard, aParent, aKid, aNamed },
        driver: new SQLite3Driver(),
      });
      let autoParentReassignPg: {
        boardId: string;
        kidCounter: number | null;
        movedToExisting: boolean;
      };
      let autoRenameByUniqueSlug: {
        pg: { id: number; slug: string; note: string | null }[];
        sqlite: { id: number; slug: string; note: string | null }[];
      };
      try {
        await push(pgAutoClient);
        await push(sqAutoClient);
        await pgAutoClient.aBoard.create({
          data: { id: "ab1" },
        });
        await sqAutoClient.aBoard.create({
          data: { id: "ab1" },
        });
        const existingParent = await pgAutoClient.aParent.create({
          data: { boardId: "ab1" },
          select: { id: true },
        });
        const updatedBoard = await runObserved(() =>
          pgAutoClient.aBoard.update({
            where: { id: "ab1" },
            select: { id: true },
            data: {
              parents: {
                create: [
                  {
                    kids: {
                      create: [{ id: "ak-auto", counter: 0, boardId: "ab1" }],
                    },
                  },
                ],
              },
              kids: {
                update: [
                  {
                    where: { id: "ak-auto" },
                    data: {
                      counter: { increment: 1 },
                      parentId: existingParent.id,
                    },
                  },
                ],
              },
              nCreate: {
                create: [{ slug: "new", note: "init", renameBoardId: "ab1" }],
              },
              nRename: {
                update: [
                  {
                    where: { slug: "new" },
                    data: { id: 50, note: "renamed" },
                  },
                ],
              },
            },
          })
        );
        if (!updatedBoard.ok) return updatedBoard.error;
        const sqRenamed = await runObserved(() =>
          sqAutoClient.aBoard.update({
            where: { id: "ab1" },
            select: { id: true },
            data: {
              nCreate: {
                create: [{ slug: "new", note: "init", renameBoardId: "ab1" }],
              },
              nRename: {
                update: [
                  {
                    where: { slug: "new" },
                    data: { id: 50, note: "renamed" },
                  },
                ],
              },
            },
          })
        );
        if (!sqRenamed.ok) return sqRenamed.error;
        const freshAutoKid = await pgAutoClient.aKid.findUnique({
          where: { id: "ak-auto" },
          select: { counter: true, parentId: true },
        });
        autoParentReassignPg = {
          boardId: updatedBoard.value.id,
          kidCounter: freshAutoKid?.counter ?? null,
          movedToExisting: freshAutoKid?.parentId === existingParent.id,
        };
        autoRenameByUniqueSlug = {
          pg: await pgAutoClient.aNamed.findMany({
            select: { id: true, slug: true, note: true },
            orderBy: { id: "asc" },
          }),
          sqlite: await sqAutoClient.aNamed.findMany({
            select: { id: true, slug: true, note: true },
            orderBy: { id: "asc" },
          }),
        };
      } finally {
        await pgAutoClient.$disconnect();
        await sqAutoClient.$disconnect();
        await pg.exec(`DROP SCHEMA IF EXISTS "${autoNs}" CASCADE;`);
      }

      cascadeThenReassignChild = {
        parent1Code: freshParent?.code ?? null,
        childParentCode: freshKid?.parentCode ?? null,
        mixedParent: freshMixedParent,
        mixedChildParentCode: freshMixedKid?.parentCode ?? null,
        autoParentReassignPg,
        bulkBeforeRenameKid: freshBulkKid,
        autoRenameByUniqueSlug,
      };
    } finally {
      await cClient.$disconnect();
    }

    return {
      pushSpliceTags: pushSplice.value.first.map((r) => ({
        id: r.id,
        v: r.v,
        tag: r.tag,
        subCount: r.subs.length,
      })),
      latePendingFilterTags: latePending.value.first,
      presumedRowKeepsLocalWrite: {
        id: presumed.value.id,
        title: presumed.value.title,
        code: presumed.value.code,
        itemTags: presumed.value.first.map((r) => r.tag),
      },
      junctionLinkedUpdate: allTags,
      twoLateReadFlushes: r4Fresh
        ? {
            id: r4Fresh.id,
            tag: r4Fresh.tag,
            v: r4Fresh.v,
            subs: r4Fresh.subs.map((s) => s.label),
          }
        : null,
      boundaryFoldAudit: {
        preFlushOnlyAudit,
        preFlushOnlyStoredTag: rFoldFresh?.tag ?? null,
        bothSidesAudit,
        bothSidesStored: rBothFresh
          ? {
              id: rBothFresh.id,
              tag: rBothFresh.tag,
              subs: rBothFresh.subs.map((s) => s.label),
            }
          : null,
      },
      deferredRenameCascadesChild: {
        oldPresent: oldNewRow !== null,
        renamed: renamedRow,
      },
      cascadeThenReassignChild,
    };
  } finally {
    await client.$disconnect();
  }
}

oracleProperty<StoreLifecycleCase, unknown>({
  id: "viborm.write.store-nested-lifecycle",
  law: {
    statement:
      "Within a single nested write, primary-key updates propagate through cascade and non-cascade lookups and retire moved keys, creating and deleting the same child executes both statements in order without bypassing constraints or triggers, spoiled fields/relations invalidate earlier snapshots for subsequent nested predicates, and in-memory row changes (including pending arithmetic, presumed root merges, and junction membership changes) stay coherent with subsequent nested filters.",
    authority:
      "docs/content/docs/client/nested-writes.mdx and src/query-engine/raptor3/AGENTS.md — store write lifecycle.",
    limits:
      "SQLite3 controlled scenarios exercising multi-step single-call nested writes.",
  },
  owns: [
    "src/query-engine/raptor3/write/store.ts",
    "src/query-engine/raptor3/write/verbs.ts",
  ],
  histories: {
    enumerated: STORE_LIFECYCLE_CASES,
    states: [
      "parentPkRenameAndChildKeyMove",
      "createAndDeleteSameChildExecutesBoth",
      "sameCallSpoiledStaleAndRelationReads",
      "sameCallRowsPushSpliceLateAndPresumed",
    ],
  },
  label: (kind) => kind,
  model: expectedStoreLifecycle,
  driver: async (kind, observe) => {
    observe("result", await runStoreLifecycleCase(kind));
  },
  check: (_kind, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "result")?.value;
    if (isObservedProductionError(actual)) {
      return violation(
        "result",
        formatObservedProductionError(actual),
        "store nested lifecycle contract"
      );
    }
    return (
      differs("result", "store nested lifecycle contract", actual, expected) ??
      pass
    );
  },
  reached: (kind, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "result")?.value;
    if (
      isObservedProductionError(actual) ||
      differs("result", "store nested lifecycle contract", actual, expected)
    )
      return [];
    switch (kind) {
      case "parent-pk-rename-and-child-key-move":
        return ["parentPkRenameAndChildKeyMove"];
      case "create-and-delete-same-child-executes-both":
        return ["createAndDeleteSameChildExecutesBoth"];
      case "same-call-spoiled-stale-and-relation-reads":
        return ["sameCallSpoiledStaleAndRelationReads"];
      case "same-call-rows-push-splice-late-and-presumed":
        return ["sameCallRowsPushSpliceLateAndPresumed"];
      default:
        return [];
    }
  },
  calibrations: [
    {
      name: "rejects skipped physical insert on create-then-delete",
      law: "store nested lifecycle contract",
      history: { enumerated: "create-and-delete-same-child-executes-both" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result"
            ? {
                ...o,
                value: {
                  ...(expectedStoreLifecycle(
                    "create-and-delete-same-child-executes-both"
                  ) as Record<string, unknown>),
                  soloAuditInserts: 0,
                },
              }
            : o
        ),
    },
    {
      name: "rejects stale nested filter missing in-call push/splice",
      law: "store nested lifecycle contract",
      history: { enumerated: "same-call-rows-push-splice-late-and-presumed" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result"
            ? {
                ...o,
                value: {
                  ...(expectedStoreLifecycle(
                    "same-call-rows-push-splice-late-and-presumed"
                  ) as Record<string, unknown>),
                  pushSpliceTags: [
                    { id: "r1", v: 100, tag: "orig", subCount: 0 },
                    { id: "r2", v: 1, tag: "high", subCount: 1 },
                  ],
                },
              }
            : o
        ),
    },
    {
      name: "rejects unexpected production error on store lifecycle",
      law: "store nested lifecycle contract",
      history: { enumerated: "parent-pk-rename-and-child-key-move" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result"
            ? {
                ...o,
                value: {
                  kind: "unexpected-error",
                  name: "QueryError",
                  code: VibORMErrorCode.QUERY_FAILED,
                  statementIndex: null,
                },
              }
            : o
        ),
    },
  ],
});

// =============================================================================
// 10. Single-Call Nested Write Graph Fuzzer
//     (`PGlite === SQLite3 === Flat Sequential $transaction`)
//
// Fuzzes deep (3-level) single-call `fgBoard.update(...)` graphs combining
// ordered sibling stages over the same rows:
// - Stage 1 (`s1Parents`): creates/upserts parents with nested kids & grandkids
// - Stage 2 (`s2Kids`):    updates (literal, increment, mixed, FK reassign,
//                          null toggle), updateMany (1st late-read flush),
//                          deletes, and nested grandkid writes
// - Stage 3 (`s3Parents`): revisits newly created or seeded parents AFTER
//                          Stage 2 with cascading code renames, increments,
//                          mixed updates, updateMany (2nd flush), or deletes
//                          (create-then-delete + cascading child deletion)
// - Stage 4 (`s4Kids`):    final kid FK reassignment / PK rename / update / delete
//                          after Stage 3 cascades & flushes
// - Stage 5 (`s5Grandkids`): level-3 grandkid sibling stage with cascading PK
//                          renames into level-4 leaves, kidId reassignments,
//                          updateMany flushes, deletes, and nested level-4 leaf ops
// - Stages 6-7 (`s5AutoParents` / `s6AutoKids`): auto-increment parent created
//                          with a child whose mixed update reassigns `parentId`
//                          under `select: { id: true }` (PostgreSQL RETURNING)
// =============================================================================

const fgBoard = s.model({
  id: s.string().id(),
  s1Parents: s.toMany(() => fgParent).name("fgS1p"),
  s2Kids: s.toMany(() => fgKid).name("fgS2k"),
  s3Parents: s.toMany(() => fgParent).name("fgS3p"),
  s4Kids: s.toMany(() => fgKid).name("fgS4k"),
  s5Grandkids: s.toMany(() => fgGrandkid).name("fgS5gk"),
  s5AutoParents: s.toMany(() => fgAutoParent).name("fgS5ap"),
  s6AutoKids: s.toMany(() => fgAutoKid).name("fgS6ak"),
});

const fgParent = s.model({
  id: s.string().id(),
  code: s.int().unique(),
  counter: s.int().default(0),
  note: s.string().nullable(),
  s1BoardId: s.string(),
  s3BoardId: s.string(),
  s1Board: s
    .toOne(() => fgBoard)
    .name("fgS1p")
    .fields("s1BoardId")
    .references("id")
    .onDelete("cascade"),
  s3Board: s
    .toOne(() => fgBoard)
    .name("fgS3p")
    .fields("s3BoardId")
    .references("id")
    .onDelete("cascade"),
  kids: s.toMany(() => fgKid),
});

const fgKid = s.model({
  id: s.string().id(),
  parentCode: s.int(),
  counter: s.int().default(0),
  note: s.string().nullable(),
  s2BoardId: s.string(),
  s4BoardId: s.string(),
  parent: s
    .toOne(() => fgParent)
    .fields("parentCode")
    .references("code")
    .onUpdate("cascade")
    .onDelete("cascade"),
  s2Board: s
    .toOne(() => fgBoard)
    .name("fgS2k")
    .fields("s2BoardId")
    .references("id")
    .onDelete("cascade"),
  s4Board: s
    .toOne(() => fgBoard)
    .name("fgS4k")
    .fields("s4BoardId")
    .references("id")
    .onDelete("cascade"),
  grandkids: s.toMany(() => fgGrandkid),
});

const fgGrandkid = s.model({
  id: s.string().id(),
  kidId: s.string(),
  label: s.string(),
  s5BoardId: s.string(),
  kid: s
    .toOne(() => fgKid)
    .fields("kidId")
    .references("id")
    .onUpdate("cascade")
    .onDelete("cascade"),
  s5Board: s
    .toOne(() => fgBoard)
    .name("fgS5gk")
    .fields("s5BoardId")
    .references("id")
    .onDelete("cascade"),
  leaves: s.toMany(() => fgLeaf),
});

const fgLeaf = s.model({
  id: s.string().id(),
  grandkidId: s.string(),
  score: s.int().default(0),
  tag: s.string().nullable(),
  grandkid: s
    .toOne(() => fgGrandkid)
    .fields("grandkidId")
    .references("id")
    .onUpdate("cascade")
    .onDelete("cascade"),
});

const fgAutoParent = s.model({
  id: s.int().id().increment(),
  tag: s.string(),
  boardId: s.string(),
  board: s
    .toOne(() => fgBoard)
    .name("fgS5ap")
    .fields("boardId")
    .references("id")
    .onDelete("cascade"),
  autoKids: s.toMany(() => fgAutoKid),
});

const fgAutoKid = s.model({
  id: s.string().id(),
  parentId: s.int(),
  counter: s.int().default(0),
  note: s.string().nullable(),
  boardId: s.string(),
  parent: s
    .toOne(() => fgAutoParent)
    .fields("parentId")
    .references("id")
    .onDelete("cascade"),
  board: s
    .toOne(() => fgBoard)
    .name("fgS6ak")
    .fields("boardId")
    .references("id")
    .onDelete("cascade"),
});

const fgSchema = {
  fgBoard,
  fgParent,
  fgKid,
  fgGrandkid,
  fgLeaf,
  fgAutoParent,
  fgAutoKid,
};

type FgClient = VibORMClient<VibORMConfig<typeof fgSchema>>;

type NoteChoice = "omit" | "null" | "a" | "b";

interface FgCreateLeafSpec {
  readonly id: string;
  readonly score: number;
  readonly tag: NoteChoice;
}

interface FgCreateGrandkidSpec {
  readonly id: string;
  readonly label: string;
  readonly leaves: readonly FgCreateLeafSpec[];
}

interface FgCreateKidSpec {
  readonly id: string;
  readonly counter: number;
  readonly note: NoteChoice;
  readonly grandkids: readonly FgCreateGrandkidSpec[];
}

interface FgCreateParentSpec {
  readonly id: string;
  readonly code: number;
  readonly counter: number;
  readonly note: NoteChoice;
  readonly kids: readonly FgCreateKidSpec[];
}

type FgKidStageOp =
  | {
      readonly verb: "update";
      readonly id: string;
      readonly renameId: string | null;
      readonly counterMode: "omit" | "set" | "inc";
      readonly counterVal: number;
      readonly note: NoteChoice;
      readonly reassignCode: number | null;
      readonly addGrandkid: FgCreateGrandkidSpec | null;
      readonly deleteGrandkidId: string | null;
    }
  | {
      readonly verb: "updateMany";
      readonly minCounter: number;
      readonly incCounter: number;
      readonly setNote: "keep" | "null" | "flushed";
    }
  | {
      readonly verb: "delete";
      readonly id: string;
    }
  | {
      readonly verb: "deleteMany";
      readonly minCounter: number;
    }
  | {
      readonly verb: "create";
      readonly id: string;
      readonly parentCode: number;
      readonly counter: number;
      readonly note: NoteChoice;
    };

interface FgNestedKidUpdateSpec {
  readonly id: string;
  readonly counterInc: number;
  readonly addGrandkid: FgCreateGrandkidSpec | null;
}

type FgParentStageOp =
  | {
      readonly verb: "update";
      readonly id: string;
      readonly counterMode: "omit" | "set" | "inc";
      readonly counterVal: number;
      readonly codeMode: "omit" | "set" | "inc";
      readonly codeVal: number;
      readonly note: NoteChoice;
      readonly addKid: FgCreateKidSpec | null;
      readonly updateKid: FgNestedKidUpdateSpec | null;
    }
  | {
      readonly verb: "updateMany";
      readonly minCounter: number;
      readonly incCounter: number;
      readonly setNote: "keep" | "null" | "pflush";
    }
  | {
      readonly verb: "upsert";
      readonly id: string;
      readonly createCode: number;
      readonly createCounter: number;
      readonly updateCounterInc: number;
      readonly updateNote: "null" | "upserted";
    }
  | {
      readonly verb: "delete";
      readonly id: string;
    };

type FgGrandkidStageOp =
  | {
      readonly verb: "update";
      readonly id: string;
      readonly renameId: string | null;
      readonly reassignKidId: string | null;
      readonly label: "keep" | "gkUpdA" | "gkUpdB";
      readonly addLeaf: FgCreateLeafSpec | null;
      readonly updateLeafScoreInc: {
        readonly id: string;
        readonly inc: number;
      } | null;
      readonly deleteLeafId: string | null;
    }
  | {
      readonly verb: "updateMany";
      readonly matchLabel: "deep1" | "gseed0" | "gl1";
      readonly newLabel: "gkFlushed";
    }
  | {
      readonly verb: "delete";
      readonly id: string;
    };

interface FgAutoStagePlan {
  readonly enabled: boolean;
  readonly kidOp:
    | "none"
    | "mixedReassign"
    | "literalReassign"
    | "incrementOnly"
    | "delete";
}

interface FuzzGraphPlan {
  readonly rootSelectMode: "idOnly" | "withRelations";
  readonly stage1Parents: readonly FgCreateParentSpec[];
  readonly stage2Kids: readonly FgKidStageOp[];
  readonly stage3Parents: readonly FgParentStageOp[];
  readonly stage4Kids: readonly FgKidStageOp[];
  readonly stage5Grandkids: readonly FgGrandkidStageOp[];
  readonly autoStage: FgAutoStagePlan;
}

interface FgDbSnapshot {
  readonly boards: readonly { readonly id: string }[];
  readonly parents: readonly {
    readonly id: string;
    readonly code: number;
    readonly counter: number;
    readonly note: string | null;
  }[];
  readonly kids: readonly {
    readonly id: string;
    readonly parentCode: number;
    readonly counter: number;
    readonly note: string | null;
  }[];
  readonly grandkids: readonly {
    readonly id: string;
    readonly kidId: string;
    readonly label: string;
  }[];
  readonly leaves: readonly {
    readonly id: string;
    readonly grandkidId: string;
    readonly score: number;
    readonly tag: string | null;
  }[];
  readonly autoParents: readonly {
    readonly normId: number;
    readonly tag: string;
  }[];
  readonly autoKids: readonly {
    readonly id: string;
    readonly parentNormId: number;
    readonly counter: number;
    readonly note: string | null;
  }[];
}

interface FgRunOutcome {
  readonly ok: boolean;
  readonly expectedErrorName: string | null;
  readonly unexpectedError: ObservedProductionError | null;
  readonly returned: unknown;
  readonly snapshot: FgDbSnapshot;
  readonly rolledBackCleanly: boolean;
}

const FG_EXPECTED_ERROR_NAMES = new Set([
  "UniqueConstraintError",
  "ForeignKeyError",
  "NotFoundError",
  "NestedWriteError",
]);

function noteToCreateField(note: NoteChoice): { note?: string | null } {
  if (note === "omit") return {};
  if (note === "null") return { note: null };
  return { note };
}

function noteToUpdateField(note: NoteChoice): { note?: string | null } {
  if (note === "omit") return {};
  if (note === "null") return { note: null };
  return { note };
}

function isExpectedFgError(error: ObservedProductionError): boolean {
  return FG_EXPECTED_ERROR_NAMES.has(error.name);
}

let fgEnvPromise:
  | Promise<{
      readonly pgClient: FgClient;
      readonly sqClient: FgClient;
      readonly flatClient: FgClient;
    }>
  | undefined;

async function ensureFgEnv() {
  if (fgEnvPromise === undefined) {
    fgEnvPromise = (async () => {
      const pg = getPglite();
      const ns = nextNs("fg_oracle");
      await pg.exec(`CREATE SCHEMA "${ns}";`);
      const pgClient = createClient({
        schema: fgSchema,
        driver: new PGliteDriver({ client: pg, namespace: ns }),
      });
      const sqClient = createClient({
        schema: fgSchema,
        driver: new SQLite3Driver(),
      });
      const flatClient = createClient({
        schema: fgSchema,
        driver: new SQLite3Driver(),
      });
      await push(pgClient);
      await push(sqClient);
      await push(flatClient);
      return { pgClient, sqClient, flatClient };
    })();
  }
  return fgEnvPromise;
}

async function resetAndSeedFg(client: FgClient): Promise<number> {
  await client.fgLeaf.deleteMany();
  await client.fgGrandkid.deleteMany();
  await client.fgKid.deleteMany();
  await client.fgParent.deleteMany();
  await client.fgAutoKid.deleteMany();
  await client.fgAutoParent.deleteMany();
  await client.fgBoard.deleteMany();

  await client.fgBoard.create({ data: { id: "b1" } });
  await client.fgParent.create({
    data: {
      id: "p0",
      code: 100,
      counter: 10,
      note: "seed0",
      s1BoardId: "b1",
      s3BoardId: "b1",
    },
  });
  await client.fgParent.create({
    data: {
      id: "p1",
      code: 200,
      counter: 20,
      note: null,
      s1BoardId: "b1",
      s3BoardId: "b1",
    },
  });
  await client.fgKid.create({
    data: {
      id: "k0",
      parentCode: 100,
      counter: 1,
      note: "kseed0",
      s2BoardId: "b1",
      s4BoardId: "b1",
    },
  });
  await client.fgKid.create({
    data: {
      id: "k1",
      parentCode: 200,
      counter: 2,
      note: null,
      s2BoardId: "b1",
      s4BoardId: "b1",
    },
  });
  await client.fgGrandkid.create({
    data: {
      id: "g0",
      kidId: "k0",
      label: "gseed0",
      s5BoardId: "b1",
    },
  });
  await client.fgLeaf.create({
    data: {
      id: "l0",
      grandkidId: "g0",
      score: 5,
      tag: "lseed0",
    },
  });
  const existingAuto = await client.fgAutoParent.create({
    data: { tag: "existing", boardId: "b1" },
    select: { id: true },
  });
  return existingAuto.id;
}

async function dumpFgSnapshot(
  client: FgClient,
  existingAutoId: number
): Promise<FgDbSnapshot> {
  const [
    boards,
    parents,
    kids,
    grandkids,
    leaves,
    autoParentsRaw,
    autoKidsRaw,
  ] = await Promise.all([
    client.fgBoard.findMany({
      select: { id: true },
      orderBy: { id: "asc" },
    }),
    client.fgParent.findMany({
      select: { id: true, code: true, counter: true, note: true },
      orderBy: { id: "asc" },
    }),
    client.fgKid.findMany({
      select: { id: true, parentCode: true, counter: true, note: true },
      orderBy: { id: "asc" },
    }),
    client.fgGrandkid.findMany({
      select: { id: true, kidId: true, label: true },
      orderBy: { id: "asc" },
    }),
    client.fgLeaf.findMany({
      select: { id: true, grandkidId: true, score: true, tag: true },
      orderBy: { id: "asc" },
    }),
    client.fgAutoParent.findMany({
      select: { id: true, tag: true },
      orderBy: { id: "asc" },
    }),
    client.fgAutoKid.findMany({
      select: { id: true, parentId: true, counter: true, note: true },
      orderBy: { id: "asc" },
    }),
  ]);

  const idMap = new Map<number, number>();
  idMap.set(existingAutoId, 0);
  let nextNorm = 1;
  for (const ap of autoParentsRaw) {
    if (!idMap.has(ap.id)) {
      idMap.set(ap.id, nextNorm++);
    }
  }
  const autoParents = autoParentsRaw
    .map((ap) => ({ normId: idMap.get(ap.id) ?? -1, tag: ap.tag }))
    .sort((a, b) => a.normId - b.normId);
  const autoKids = autoKidsRaw.map((ak) => ({
    id: ak.id,
    parentNormId: idMap.get(ak.parentId) ?? -1,
    counter: ak.counter,
    note: ak.note,
  }));

  return { boards, parents, kids, grandkids, leaves, autoParents, autoKids };
}

function tagToCreateField(tag: NoteChoice): { tag?: string | null } {
  if (tag === "omit") return {};
  if (tag === "null") return { tag: null };
  return { tag };
}

function buildGrandkidCreatePayload(
  g: FgCreateGrandkidSpec
): Record<string, unknown> {
  return {
    id: g.id,
    label: g.label,
    s5BoardId: "b1",
    ...(g.leaves.length > 0
      ? {
          leaves: {
            create: g.leaves.map((l) => ({
              id: l.id,
              score: l.score,
              ...tagToCreateField(l.tag),
            })),
          },
        }
      : {}),
  };
}

function buildKidStageNestedPayload(
  ops: readonly FgKidStageOp[],
  otherBoardKey: "s4BoardId" | "s2BoardId"
): Record<string, unknown> | undefined {
  if (ops.length === 0) return undefined;
  const deletes: Array<{ id: string }> = [];
  const updateManys: Array<{
    where: { counter: { gte: number } };
    data: Record<string, unknown>;
  }> = [];
  const deleteManys: Array<{ counter: { gte: number } }> = [];
  const updates: Array<{
    where: { id: string };
    data: Record<string, unknown>;
  }> = [];
  const creates: Record<string, unknown>[] = [];

  for (const op of ops) {
    if (op.verb === "delete") {
      deletes.push({ id: op.id });
    } else if (op.verb === "updateMany") {
      const data: Record<string, unknown> = {
        counter: { increment: op.incCounter },
      };
      if (op.setNote === "null") data.note = null;
      else if (op.setNote === "flushed") data.note = "flushed";
      updateManys.push({
        where: { counter: { gte: op.minCounter } },
        data,
      });
    } else if (op.verb === "deleteMany") {
      deleteManys.push({ counter: { gte: op.minCounter } });
    } else if (op.verb === "update") {
      const data: Record<string, unknown> = {
        ...noteToUpdateField(op.note),
      };
      if (op.renameId !== null) data.id = op.renameId;
      if (op.counterMode === "set") data.counter = op.counterVal;
      else if (op.counterMode === "inc")
        data.counter = { increment: op.counterVal };
      if (op.reassignCode !== null) data.parentCode = op.reassignCode;
      if (op.addGrandkid !== null || op.deleteGrandkidId !== null) {
        const gk: Record<string, unknown> = {};
        if (op.deleteGrandkidId !== null)
          gk.delete = [{ id: op.deleteGrandkidId }];
        if (op.addGrandkid !== null)
          gk.create = [buildGrandkidCreatePayload(op.addGrandkid)];
        data.grandkids = gk;
      }
      if (Object.keys(data).length > 0) {
        updates.push({ where: { id: op.id }, data });
      }
    } else if (op.verb === "create") {
      creates.push({
        id: op.id,
        parentCode: op.parentCode,
        counter: op.counter,
        ...noteToCreateField(op.note),
        [otherBoardKey]: "b1",
      });
    }
  }

  const payload: Record<string, unknown> = {};
  if (deletes.length > 0) payload.delete = deletes;
  if (updateManys.length > 0) payload.updateMany = updateManys;
  if (deleteManys.length > 0) payload.deleteMany = deleteManys;
  if (updates.length > 0) payload.update = updates;
  if (creates.length > 0) payload.create = creates;
  return Object.keys(payload).length > 0 ? payload : undefined;
}

function buildParentStage3NestedPayload(
  ops: readonly FgParentStageOp[]
): Record<string, unknown> | undefined {
  if (ops.length === 0) return undefined;
  const deletes: Array<{ id: string }> = [];
  const updateManys: Array<{
    where: { counter: { gte: number } };
    data: Record<string, unknown>;
  }> = [];
  const updates: Array<{
    where: { id: string };
    data: Record<string, unknown>;
  }> = [];
  const upserts: Array<{
    where: { id: string };
    create: Record<string, unknown>;
    update: Record<string, unknown>;
  }> = [];

  for (const op of ops) {
    if (op.verb === "delete") {
      deletes.push({ id: op.id });
    } else if (op.verb === "updateMany") {
      const data: Record<string, unknown> = {
        counter: { increment: op.incCounter },
      };
      if (op.setNote === "null") data.note = null;
      else if (op.setNote === "pflush") data.note = "pflush";
      updateManys.push({
        where: { counter: { gte: op.minCounter } },
        data,
      });
    } else if (op.verb === "update") {
      const data: Record<string, unknown> = {
        ...noteToUpdateField(op.note),
      };
      if (op.counterMode === "set") data.counter = op.counterVal;
      else if (op.counterMode === "inc")
        data.counter = { increment: op.counterVal };
      if (op.codeMode === "set") data.code = op.codeVal;
      else if (op.codeMode === "inc") data.code = { increment: op.codeVal };
      if (op.addKid !== null || op.updateKid !== null) {
        const kidsPayload: Record<string, unknown> = {};
        if (op.updateKid !== null) {
          const kidUpdData: Record<string, unknown> = {
            counter: { increment: op.updateKid.counterInc },
          };
          if (op.updateKid.addGrandkid !== null) {
            kidUpdData.grandkids = {
              create: [buildGrandkidCreatePayload(op.updateKid.addGrandkid)],
            };
          }
          kidsPayload.update = [
            { where: { id: op.updateKid.id }, data: kidUpdData },
          ];
        }
        if (op.addKid !== null) {
          kidsPayload.create = [
            {
              id: op.addKid.id,
              counter: op.addKid.counter,
              ...noteToCreateField(op.addKid.note),
              s2BoardId: "b1",
              s4BoardId: "b1",
              ...(op.addKid.grandkids.length > 0
                ? {
                    grandkids: {
                      create: op.addKid.grandkids.map(
                        buildGrandkidCreatePayload
                      ),
                    },
                  }
                : {}),
            },
          ];
        }
        data.kids = kidsPayload;
      }
      if (Object.keys(data).length > 0) {
        updates.push({ where: { id: op.id }, data });
      }
    } else if (op.verb === "upsert") {
      upserts.push({
        where: { id: op.id },
        create: {
          id: op.id,
          code: op.createCode,
          counter: op.createCounter,
          note: "upserted-new",
          s1BoardId: "b1",
        },
        update: {
          counter: { increment: op.updateCounterInc },
          note: op.updateNote === "null" ? null : "upserted",
        },
      });
    }
  }

  const payload: Record<string, unknown> = {};
  if (deletes.length > 0) payload.delete = deletes;
  if (updateManys.length > 0) payload.updateMany = updateManys;
  if (updates.length > 0) payload.update = updates;
  if (upserts.length > 0) payload.upsert = upserts;
  return Object.keys(payload).length > 0 ? payload : undefined;
}

function buildGrandkidStage5NestedPayload(
  ops: readonly FgGrandkidStageOp[]
): Record<string, unknown> | undefined {
  if (ops.length === 0) return undefined;
  const deletes: { id: string }[] = [];
  const updateManys: {
    where: { label: string };
    data: { label: string };
  }[] = [];
  const updates: {
    where: { id: string };
    data: Record<string, unknown>;
  }[] = [];

  for (const op of ops) {
    if (op.verb === "delete") {
      deletes.push({ id: op.id });
    } else if (op.verb === "updateMany") {
      updateManys.push({
        where: { label: op.matchLabel },
        data: { label: op.newLabel },
      });
    } else if (op.verb === "update") {
      const data: Record<string, unknown> = {};
      if (op.renameId !== null) data.id = op.renameId;
      if (op.reassignKidId !== null) data.kidId = op.reassignKidId;
      if (op.label !== "keep") data.label = op.label;
      if (
        op.addLeaf !== null ||
        op.updateLeafScoreInc !== null ||
        op.deleteLeafId !== null
      ) {
        const leavesPayload: Record<string, unknown> = {};
        if (op.deleteLeafId !== null)
          leavesPayload.delete = [{ id: op.deleteLeafId }];
        if (op.updateLeafScoreInc !== null) {
          leavesPayload.update = [
            {
              where: { id: op.updateLeafScoreInc.id },
              data: { score: { increment: op.updateLeafScoreInc.inc } },
            },
          ];
        }
        if (op.addLeaf !== null) {
          leavesPayload.create = [
            {
              id: op.addLeaf.id,
              score: op.addLeaf.score,
              ...tagToCreateField(op.addLeaf.tag),
            },
          ];
        }
        data.leaves = leavesPayload;
      }
      if (Object.keys(data).length > 0) {
        updates.push({ where: { id: op.id }, data });
      }
    }
  }

  const payload: Record<string, unknown> = {};
  if (deletes.length > 0) payload.delete = deletes;
  if (updateManys.length > 0) payload.updateMany = updateManys;
  if (updates.length > 0) payload.update = updates;
  return Object.keys(payload).length > 0 ? payload : undefined;
}

function buildFgBoardUpdateData(
  plan: FuzzGraphPlan,
  existingAutoId: number
): Record<string, unknown> {
  const data: Record<string, unknown> = {};

  if (plan.stage1Parents.length > 0) {
    data.s1Parents = {
      create: plan.stage1Parents.map((p) => ({
        id: p.id,
        code: p.code,
        counter: p.counter,
        ...noteToCreateField(p.note),
        s3BoardId: "b1",
        ...(p.kids.length > 0
          ? {
              kids: {
                create: p.kids.map((k) => ({
                  id: k.id,
                  counter: k.counter,
                  ...noteToCreateField(k.note),
                  s2BoardId: "b1",
                  s4BoardId: "b1",
                  ...(k.grandkids.length > 0
                    ? {
                        grandkids: {
                          create: k.grandkids.map(buildGrandkidCreatePayload),
                        },
                      }
                    : {}),
                })),
              },
            }
          : {}),
      })),
    };
  }

  const s2 = buildKidStageNestedPayload(plan.stage2Kids, "s4BoardId");
  if (s2) data.s2Kids = s2;

  const s3 = buildParentStage3NestedPayload(plan.stage3Parents);
  if (s3) data.s3Parents = s3;

  const s4 = buildKidStageNestedPayload(plan.stage4Kids, "s2BoardId");
  if (s4) data.s4Kids = s4;

  const s5 = buildGrandkidStage5NestedPayload(plan.stage5Grandkids);
  if (s5) data.s5Grandkids = s5;

  if (plan.autoStage.enabled) {
    data.s5AutoParents = {
      create: [
        {
          tag: "created",
          autoKids: {
            create: [
              {
                id: "akNew",
                counter: 0,
                note: null,
                boardId: "b1",
              },
            ],
          },
        },
      ],
    };

    if (plan.autoStage.kidOp === "mixedReassign") {
      data.s6AutoKids = {
        update: [
          {
            where: { id: "akNew" },
            data: {
              counter: { increment: 1 },
              parentId: existingAutoId,
              note: "moved",
            },
          },
        ],
      };
    } else if (plan.autoStage.kidOp === "literalReassign") {
      data.s6AutoKids = {
        update: [
          {
            where: { id: "akNew" },
            data: {
              parentId: existingAutoId,
              note: "moved-lit",
            },
          },
        ],
      };
    } else if (plan.autoStage.kidOp === "incrementOnly") {
      data.s6AutoKids = {
        update: [
          {
            where: { id: "akNew" },
            data: { counter: { increment: 2 } },
          },
        ],
      };
    } else if (plan.autoStage.kidOp === "delete") {
      data.s6AutoKids = {
        delete: [{ id: "akNew" }],
      };
    }
  }

  return data;
}

const FG_RELATIONS_SELECT = {
  id: true,
  s1Parents: {
    orderBy: { id: "asc" as const },
    select: {
      id: true,
      code: true,
      counter: true,
      note: true,
      kids: {
        orderBy: { id: "asc" as const },
        select: {
          id: true,
          parentCode: true,
          counter: true,
          note: true,
          grandkids: {
            orderBy: { id: "asc" as const },
            select: {
              id: true,
              kidId: true,
              label: true,
              leaves: {
                orderBy: { id: "asc" as const },
                select: { id: true, grandkidId: true, score: true, tag: true },
              },
            },
          },
        },
      },
    },
  },
} as const;

async function runFgNested(
  client: FgClient,
  plan: FuzzGraphPlan
): Promise<FgRunOutcome> {
  const existingAutoId = await resetAndSeedFg(client);
  const preSnapshot = await dumpFgSnapshot(client, existingAutoId);
  const data = buildFgBoardUpdateData(plan, existingAutoId);

  const call = await runObserved(() =>
    client.fgBoard.update({
      where: { id: "b1" },
      select:
        plan.rootSelectMode === "idOnly" ? { id: true } : FG_RELATIONS_SELECT,
      data: data as never,
    })
  );
  const postSnapshot = await dumpFgSnapshot(client, existingAutoId);
  if (call.ok) {
    return {
      ok: true,
      expectedErrorName: null,
      unexpectedError: null,
      returned: call.value,
      snapshot: postSnapshot,
      rolledBackCleanly: true,
    };
  }
  const expected = isExpectedFgError(call.error);
  return {
    ok: false,
    expectedErrorName: expected ? call.error.name : null,
    unexpectedError: expected ? null : call.error,
    returned: null,
    snapshot: postSnapshot,
    rolledBackCleanly:
      JSON.stringify(postSnapshot) === JSON.stringify(preSnapshot),
  };
}

/**
 * Authoritative sequential flat `$transaction` executor mirroring the exact
 * schema stage order (`s1Parents` → `s2Kids` → `s3Parents` → `s4Kids` →
 * `s5AutoParents` → `s6AutoKids`) and `Verbs.#nested` verb order within each
 * stage (`delete` → `updateMany` → `deleteMany` → `update` → `upsert` → `create`).
 */
async function runFgFlatReference(
  client: FgClient,
  plan: FuzzGraphPlan
): Promise<FgRunOutcome> {
  const existingAutoId = await resetAndSeedFg(client);
  const preSnapshot = await dumpFgSnapshot(client, existingAutoId);

  const createGrandkidFlat = async (
    tx: FgClient,
    kidId: string,
    g: FgCreateGrandkidSpec
  ) => {
    await tx.fgGrandkid.create({
      data: { id: g.id, kidId, label: g.label, s5BoardId: "b1" },
    });
    for (const l of g.leaves) {
      await tx.fgLeaf.create({
        data: {
          id: l.id,
          grandkidId: g.id,
          score: l.score,
          ...tagToCreateField(l.tag),
        },
      });
    }
  };

  const runKidStageFlat = async (
    tx: FgClient,
    ops: readonly FgKidStageOp[]
  ) => {
    // 1. delete
    for (const op of ops) {
      if (op.verb === "delete") {
        await tx.fgKid.delete({ where: { id: op.id } });
      }
    }
    // 2. updateMany
    for (const op of ops) {
      if (op.verb === "updateMany") {
        const data: Record<string, unknown> = {
          counter: { increment: op.incCounter },
        };
        if (op.setNote === "null") data.note = null;
        else if (op.setNote === "flushed") data.note = "flushed";
        await tx.fgKid.updateMany({
          where: { counter: { gte: op.minCounter } },
          data: data as never,
        });
      }
    }
    // 3. deleteMany
    for (const op of ops) {
      if (op.verb === "deleteMany") {
        await tx.fgKid.deleteMany({
          where: { counter: { gte: op.minCounter } },
        });
      }
    }
    // 4. update
    for (const op of ops) {
      if (op.verb !== "update") continue;
      const data: Record<string, unknown> = {
        ...noteToUpdateField(op.note),
      };
      if (op.renameId !== null) data.id = op.renameId;
      if (op.counterMode === "set") data.counter = op.counterVal;
      else if (op.counterMode === "inc")
        data.counter = { increment: op.counterVal };
      if (op.reassignCode !== null) data.parentCode = op.reassignCode;
      if (
        Object.keys(data).length === 0 &&
        op.addGrandkid === null &&
        op.deleteGrandkidId === null
      ) {
        continue;
      }
      if (Object.keys(data).length > 0) {
        await tx.fgKid.update({
          where: { id: op.id },
          data: data as never,
        });
      } else {
        // Verify kid exists before nested grandkid ops, matching nested update
        const found = await tx.fgKid.findUnique({ where: { id: op.id } });
        if (!found) {
          throw new NotFoundError("fgKid", "update");
        }
      }
      const currentKidId = op.renameId ?? op.id;
      if (op.deleteGrandkidId !== null) {
        const gk = await tx.fgGrandkid.findUnique({
          where: { id: op.deleteGrandkidId },
        });
        if (!gk || gk.kidId !== currentKidId) {
          throw new NotFoundError("fgGrandkid", "delete");
        }
        await tx.fgGrandkid.delete({ where: { id: op.deleteGrandkidId } });
      }
      if (op.addGrandkid !== null) {
        await createGrandkidFlat(tx, currentKidId, op.addGrandkid);
      }
    }
    // 5. create
    for (const op of ops) {
      if (op.verb === "create") {
        await tx.fgKid.create({
          data: {
            id: op.id,
            parentCode: op.parentCode,
            counter: op.counter,
            ...noteToCreateField(op.note),
            s2BoardId: "b1",
            s4BoardId: "b1",
          },
        });
      }
    }
  };

  const call = await runObserved(() =>
    client.$transaction(async (tx) => {
      const ftx = tx as unknown as FgClient;
      // Stage 1: s1Parents.create
      for (const p of plan.stage1Parents) {
        await ftx.fgParent.create({
          data: {
            id: p.id,
            code: p.code,
            counter: p.counter,
            ...noteToCreateField(p.note),
            s1BoardId: "b1",
            s3BoardId: "b1",
          },
        });
        for (const k of p.kids) {
          await ftx.fgKid.create({
            data: {
              id: k.id,
              parentCode: p.code,
              counter: k.counter,
              ...noteToCreateField(k.note),
              s2BoardId: "b1",
              s4BoardId: "b1",
            },
          });
          for (const g of k.grandkids) {
            await createGrandkidFlat(ftx, k.id, g);
          }
        }
      }

      // Stage 2: s2Kids
      await runKidStageFlat(ftx, plan.stage2Kids);

      // Stage 3: s3Parents (delete → updateMany → update → upsert)
      for (const op of plan.stage3Parents) {
        if (op.verb === "delete") {
          await ftx.fgParent.delete({ where: { id: op.id } });
        }
      }
      for (const op of plan.stage3Parents) {
        if (op.verb === "updateMany") {
          const data: Record<string, unknown> = {
            counter: { increment: op.incCounter },
          };
          if (op.setNote === "null") data.note = null;
          else if (op.setNote === "pflush") data.note = "pflush";
          await ftx.fgParent.updateMany({
            where: { counter: { gte: op.minCounter } },
            data: data as never,
          });
        }
      }
      for (const op of plan.stage3Parents) {
        if (op.verb !== "update") continue;
        const data: Record<string, unknown> = {
          ...noteToUpdateField(op.note),
        };
        if (op.counterMode === "set") data.counter = op.counterVal;
        else if (op.counterMode === "inc")
          data.counter = { increment: op.counterVal };
        if (op.codeMode === "set") data.code = op.codeVal;
        else if (op.codeMode === "inc") data.code = { increment: op.codeVal };
        if (
          Object.keys(data).length === 0 &&
          op.addKid === null &&
          op.updateKid === null
        )
          continue;
        // Mirrors VibORM's documented computedKey refusal (`verbs.ts:755`):
        // non-literal update on a referenced key alongside a nested write on
        // that relation is refused with NestedWriteError.
        if (
          op.codeMode === "inc" &&
          (op.addKid !== null || op.updateKid !== null)
        ) {
          throw new NestedWriteError(
            "Non-literal key 'code' update during 'fgParent.kids'.",
            "fgParent.kids"
          );
        }
        const updatedParent =
          Object.keys(data).length > 0
            ? await ftx.fgParent.update({
                where: { id: op.id },
                data: data as never,
                select: { code: true },
              })
            : await ftx.fgParent.findUnique({
                where: { id: op.id },
                select: { code: true },
              });
        if (!updatedParent) {
          throw new NotFoundError("fgParent", "update");
        }
        // Verbs.#nested order inside kids: update -> create
        if (op.updateKid !== null) {
          const foundKid = await ftx.fgKid.findUnique({
            where: { id: op.updateKid.id },
            select: { id: true, parentCode: true },
          });
          if (!foundKid || foundKid.parentCode !== updatedParent.code) {
            throw new NotFoundError("fgKid", "update");
          }
          await ftx.fgKid.update({
            where: { id: op.updateKid.id },
            data: { counter: { increment: op.updateKid.counterInc } },
          });
          if (op.updateKid.addGrandkid !== null) {
            await createGrandkidFlat(
              ftx,
              op.updateKid.id,
              op.updateKid.addGrandkid
            );
          }
        }
        if (op.addKid !== null) {
          await ftx.fgKid.create({
            data: {
              id: op.addKid.id,
              parentCode: updatedParent.code,
              counter: op.addKid.counter,
              ...noteToCreateField(op.addKid.note),
              s2BoardId: "b1",
              s4BoardId: "b1",
            },
          });
          for (const g of op.addKid.grandkids) {
            await createGrandkidFlat(ftx, op.addKid.id, g);
          }
        }
      }
      for (const op of plan.stage3Parents) {
        if (op.verb === "upsert") {
          const found = await ftx.fgParent.findUnique({
            where: { id: op.id },
          });
          if (found) {
            await ftx.fgParent.update({
              where: { id: op.id },
              data: {
                counter: { increment: op.updateCounterInc },
                note: op.updateNote === "null" ? null : "upserted",
              },
            });
          } else {
            await ftx.fgParent.create({
              data: {
                id: op.id,
                code: op.createCode,
                counter: op.createCounter,
                note: "upserted-new",
                s1BoardId: "b1",
                s3BoardId: "b1",
              },
            });
          }
        }
      }

      // Stage 4: s4Kids
      await runKidStageFlat(ftx, plan.stage4Kids);

      // Stage 5: s5Grandkids (delete -> updateMany -> update)
      for (const op of plan.stage5Grandkids) {
        if (op.verb === "delete") {
          await ftx.fgGrandkid.delete({ where: { id: op.id } });
        }
      }
      for (const op of plan.stage5Grandkids) {
        if (op.verb === "updateMany") {
          await ftx.fgGrandkid.updateMany({
            where: { label: op.matchLabel },
            data: { label: op.newLabel },
          });
        }
      }
      for (const op of plan.stage5Grandkids) {
        if (op.verb !== "update") continue;
        const data: Record<string, unknown> = {};
        if (op.renameId !== null) data.id = op.renameId;
        if (op.reassignKidId !== null) data.kidId = op.reassignKidId;
        if (op.label !== "keep") data.label = op.label;
        if (
          Object.keys(data).length === 0 &&
          op.addLeaf === null &&
          op.updateLeafScoreInc === null &&
          op.deleteLeafId === null
        ) {
          continue;
        }
        if (Object.keys(data).length > 0) {
          await ftx.fgGrandkid.update({
            where: { id: op.id },
            data: data as never,
          });
        } else {
          const foundGk = await ftx.fgGrandkid.findUnique({
            where: { id: op.id },
          });
          if (!foundGk) {
            throw new NotFoundError("fgGrandkid", "update");
          }
        }
        const currentGkId = op.renameId ?? op.id;
        // Verbs.#nested order inside leaves: delete -> update -> create
        if (op.deleteLeafId !== null) {
          const leaf = await ftx.fgLeaf.findUnique({
            where: { id: op.deleteLeafId },
          });
          if (!leaf || leaf.grandkidId !== currentGkId) {
            throw new NotFoundError("fgLeaf", "delete");
          }
          await ftx.fgLeaf.delete({ where: { id: op.deleteLeafId } });
        }
        if (op.updateLeafScoreInc !== null) {
          const leaf = await ftx.fgLeaf.findUnique({
            where: { id: op.updateLeafScoreInc.id },
          });
          if (!leaf || leaf.grandkidId !== currentGkId) {
            throw new NotFoundError("fgLeaf", "update");
          }
          await ftx.fgLeaf.update({
            where: { id: op.updateLeafScoreInc.id },
            data: { score: { increment: op.updateLeafScoreInc.inc } },
          });
        }
        if (op.addLeaf !== null) {
          await ftx.fgLeaf.create({
            data: {
              id: op.addLeaf.id,
              grandkidId: currentGkId,
              score: op.addLeaf.score,
              ...tagToCreateField(op.addLeaf.tag),
            },
          });
        }
      }

      // Stages 5 & 6: auto-increment parent + autoKid
      if (plan.autoStage.enabled) {
        const createdAuto = await ftx.fgAutoParent.create({
          data: { tag: "created", boardId: "b1" },
          select: { id: true },
        });
        await ftx.fgAutoKid.create({
          data: {
            id: "akNew",
            parentId: createdAuto.id,
            counter: 0,
            note: null,
            boardId: "b1",
          },
        });
        if (plan.autoStage.kidOp === "mixedReassign") {
          await ftx.fgAutoKid.update({
            where: { id: "akNew" },
            data: {
              counter: { increment: 1 },
              parentId: existingAutoId,
              note: "moved",
            },
          });
        } else if (plan.autoStage.kidOp === "literalReassign") {
          await ftx.fgAutoKid.update({
            where: { id: "akNew" },
            data: {
              parentId: existingAutoId,
              note: "moved-lit",
            },
          });
        } else if (plan.autoStage.kidOp === "incrementOnly") {
          await ftx.fgAutoKid.update({
            where: { id: "akNew" },
            data: { counter: { increment: 2 } },
          });
        } else if (plan.autoStage.kidOp === "delete") {
          await ftx.fgAutoKid.delete({ where: { id: "akNew" } });
        }
      }

      return true;
    })
  );

  const postSnapshot = await dumpFgSnapshot(client, existingAutoId);
  if (call.ok) {
    return {
      ok: true,
      expectedErrorName: null,
      unexpectedError: null,
      returned: null,
      snapshot: postSnapshot,
      rolledBackCleanly: true,
    };
  }
  const expected = isExpectedFgError(call.error);
  return {
    ok: false,
    expectedErrorName: expected ? call.error.name : null,
    unexpectedError: expected ? null : call.error,
    returned: null,
    snapshot: postSnapshot,
    rolledBackCleanly:
      JSON.stringify(postSnapshot) === JSON.stringify(preSnapshot),
  };
}

const fgNoteArb: fc.Arbitrary<NoteChoice> = fc.constantFrom(
  "omit",
  "null",
  "a",
  "b"
);

const fgLeafIdArb = fc.constantFrom("lNewA", "lNewB", "lNewC");

const fgCreateLeafArb = (id?: string): fc.Arbitrary<FgCreateLeafSpec> =>
  fc.record({
    id: id !== undefined ? fc.constant(id) : fgLeafIdArb,
    score: fc.integer({ min: 0, max: 10 }),
    tag: fgNoteArb,
  });

const fgGrandkidIdArb = fc.constantFrom("gNewA", "gNewB", "gNewC");

const fgCreateGrandkidArb: fc.Arbitrary<FgCreateGrandkidSpec> = fc.record({
  id: fgGrandkidIdArb,
  label: fc.constantFrom("gl1", "gl2", "gl3"),
  leaves: fc.oneof(
    { weight: 2, arbitrary: fc.tuple() },
    { weight: 2, arbitrary: fc.tuple(fgCreateLeafArb("l_gk_1")) }
  ),
});

const fgCreateKidSpecArb = (id: string): fc.Arbitrary<FgCreateKidSpec> =>
  fc.record({
    id: fc.constant(id),
    counter: fc.integer({ min: 0, max: 6 }),
    note: fgNoteArb,
    grandkids: fc.oneof(
      { weight: 1, arbitrary: fc.tuple() },
      {
        weight: 3,
        arbitrary: fc.tuple(
          fc.record({
            id: fc.constant(`g_${id}_1`),
            label: fc.constant("deep1"),
            leaves: fc.oneof(
              { weight: 1, arbitrary: fc.tuple() },
              {
                weight: 2,
                arbitrary: fc.tuple(fgCreateLeafArb(`l_${id}_1`)),
              }
            ),
          })
        ),
      },
      {
        weight: 1,
        arbitrary: fc.tuple(
          fc.record({
            id: fc.constant(`g_${id}_1`),
            label: fc.constant("deep1"),
            leaves: fc.tuple(fgCreateLeafArb(`l_${id}_1`)),
          }),
          fc.record({
            id: fc.constant(`g_${id}_2`),
            label: fc.constant("deep2"),
            leaves: fc.tuple(),
          })
        ),
      }
    ),
  });

const fgStage1ParentsArb: fc.Arbitrary<readonly FgCreateParentSpec[]> =
  fc.oneof(
    {
      weight: 5,
      arbitrary: fc.tuple(
        fc.record({
          id: fc.constant("pNewA"),
          code: fc.constantFrom(10, 10, 15, 20, 100),
          counter: fc.integer({ min: 0, max: 6 }),
          note: fgNoteArb,
          kids: fc.oneof(
            { weight: 1, arbitrary: fc.tuple() },
            { weight: 4, arbitrary: fc.tuple(fgCreateKidSpecArb("kNewA")) }
          ),
        })
      ),
    },
    {
      weight: 4,
      arbitrary: fc.tuple(
        fc.record({
          id: fc.constant("pNewA"),
          code: fc.constantFrom(10, 15),
          counter: fc.integer({ min: 0, max: 6 }),
          note: fgNoteArb,
          kids: fc.oneof(
            { weight: 1, arbitrary: fc.tuple() },
            { weight: 4, arbitrary: fc.tuple(fgCreateKidSpecArb("kNewA")) }
          ),
        }),
        fc.record({
          id: fc.constant("pNewB"),
          code: fc.constantFrom(20, 25, 20, 10),
          counter: fc.integer({ min: 0, max: 6 }),
          note: fgNoteArb,
          kids: fc.tuple(fgCreateKidSpecArb("kNewB")),
        })
      ),
    },
    { weight: 1, arbitrary: fc.tuple() }
  );

const fgKidOpArb: fc.Arbitrary<FgKidStageOp> = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.record({
      verb: fc.constant("update" as const),
      id: fc.constantFrom("k0", "k1", "kNewA", "kNewA", "kNewB"),
      renameId: fc.constantFrom<string | null>(
        null,
        null,
        null,
        null,
        null,
        "kRenamedA",
        "kRenamedB"
      ),
      counterMode: fc.constantFrom<"omit" | "set" | "inc">(
        "omit",
        "set",
        "inc"
      ),
      counterVal: fc.integer({ min: 1, max: 5 }),
      note: fgNoteArb,
      reassignCode: fc.constantFrom<number | null>(
        null,
        null,
        null,
        100,
        200,
        10,
        20
      ),
      addGrandkid: fc.oneof(
        {
          weight: 3,
          arbitrary: fc.constant<FgCreateGrandkidSpec | null>(null),
        },
        { weight: 1, arbitrary: fgCreateGrandkidArb }
      ),
      deleteGrandkidId: fc.constantFrom<string | null>(
        null,
        null,
        null,
        null,
        null,
        null,
        "g0",
        "g_kNewA_1"
      ),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      verb: fc.constant("updateMany" as const),
      minCounter: fc.integer({ min: 0, max: 5 }),
      incCounter: fc.integer({ min: 1, max: 3 }),
      setNote: fc.constantFrom<"keep" | "null" | "flushed">(
        "keep",
        "null",
        "flushed"
      ),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      verb: fc.constant("delete" as const),
      id: fc.constantFrom("k0", "k1", "kNewA", "kNewB"),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      verb: fc.constant("deleteMany" as const),
      minCounter: fc.integer({ min: 4, max: 10 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      verb: fc.constant("create" as const),
      id: fc.constantFrom("kStageA", "kStageB"),
      parentCode: fc.constantFrom(100, 200, 10, 20, 999),
      counter: fc.integer({ min: 0, max: 5 }),
      note: fgNoteArb,
    }),
  }
);

const fgParentStage3OpArb: fc.Arbitrary<FgParentStageOp> = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.record({
      verb: fc.constant("update" as const),
      id: fc.constantFrom("p0", "p1", "pNewA", "pNewA", "pNewB"),
      counterMode: fc.constantFrom<"omit" | "set" | "inc">(
        "omit",
        "set",
        "inc"
      ),
      counterVal: fc.integer({ min: 1, max: 10 }),
      codeMode: fc.constantFrom<"omit" | "set" | "inc">(
        "omit",
        "omit",
        "set",
        "set",
        "inc"
      ),
      codeVal: fc.constantFrom(1, 2, 11, 12, 21, 31, 100),
      note: fgNoteArb,
      addKid: fc.oneof(
        { weight: 4, arbitrary: fc.constant<FgCreateKidSpec | null>(null) },
        { weight: 1, arbitrary: fgCreateKidSpecArb("kFromS3") }
      ),
      updateKid: fc.oneof(
        {
          weight: 5,
          arbitrary: fc.constant<FgNestedKidUpdateSpec | null>(null),
        },
        {
          weight: 1,
          arbitrary: fc.record({
            id: fc.constantFrom("k0", "k1", "kNewA"),
            counterInc: fc.integer({ min: 1, max: 3 }),
            addGrandkid: fc.oneof(
              {
                weight: 1,
                arbitrary: fc.constant<FgCreateGrandkidSpec | null>(null),
              },
              { weight: 2, arbitrary: fgCreateGrandkidArb }
            ),
          }),
        }
      ),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      verb: fc.constant("updateMany" as const),
      minCounter: fc.integer({ min: 0, max: 15 }),
      incCounter: fc.integer({ min: 1, max: 3 }),
      setNote: fc.constantFrom<"keep" | "null" | "pflush">(
        "keep",
        "null",
        "pflush"
      ),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      verb: fc.constant("upsert" as const),
      id: fc.constantFrom("p0", "pNewA", "pUpsert"),
      createCode: fc.constantFrom(55, 65, 100),
      createCounter: fc.integer({ min: 0, max: 5 }),
      updateCounterInc: fc.integer({ min: 1, max: 3 }),
      updateNote: fc.constantFrom<"null" | "upserted">("null", "upserted"),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      verb: fc.constant("delete" as const),
      id: fc.constantFrom("p0", "p1", "pNewA", "pNewB"),
    }),
  }
);

const fgAutoStageArb: fc.Arbitrary<FgAutoStagePlan> = fc.oneof(
  {
    weight: 2,
    arbitrary: fc.record({
      enabled: fc.constant(false),
      kidOp: fc.constant<FgAutoStagePlan["kidOp"]>("none"),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      enabled: fc.constant(true),
      kidOp: fc.constantFrom<FgAutoStagePlan["kidOp"]>(
        "none",
        "mixedReassign",
        "literalReassign",
        "incrementOnly",
        "delete"
      ),
    }),
  }
);

const fgGrandkidStage5OpArb: fc.Arbitrary<FgGrandkidStageOp> = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.record({
      verb: fc.constant("update" as const),
      id: fc.constantFrom("g0", "g_kNewA_1", "g_kNewA_1", "g_kNewB_1"),
      renameId: fc.constantFrom<string | null>(
        null,
        null,
        null,
        "gRenamedA",
        "gRenamedB"
      ),
      reassignKidId: fc.constantFrom<string | null>(
        null,
        null,
        null,
        null,
        "k0",
        "k1",
        "kNewA",
        "kRenamedA"
      ),
      label: fc.constantFrom<"keep" | "gkUpdA" | "gkUpdB">(
        "keep",
        "gkUpdA",
        "gkUpdB"
      ),
      addLeaf: fc.oneof(
        { weight: 2, arbitrary: fc.constant<FgCreateLeafSpec | null>(null) },
        { weight: 2, arbitrary: fgCreateLeafArb() }
      ),
      updateLeafScoreInc: fc.oneof(
        {
          weight: 5,
          arbitrary: fc.constant<{
            readonly id: string;
            readonly inc: number;
          } | null>(null),
        },
        {
          weight: 1,
          arbitrary: fc.record({
            id: fc.constantFrom("l0", "l_kNewA_1"),
            inc: fc.integer({ min: 1, max: 4 }),
          }),
        }
      ),
      deleteLeafId: fc.constantFrom<string | null>(
        null,
        null,
        null,
        null,
        null,
        null,
        "l0",
        "l_kNewA_1"
      ),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      verb: fc.constant("updateMany" as const),
      matchLabel: fc.constantFrom<"deep1" | "gseed0" | "gl1">(
        "deep1",
        "gseed0",
        "gl1"
      ),
      newLabel: fc.constant("gkFlushed" as const),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      verb: fc.constant("delete" as const),
      id: fc.constantFrom("g0", "g_kNewA_1"),
    }),
  }
);

const fuzzGraphPlanArb: fc.Arbitrary<FuzzGraphPlan> = fc.record({
  rootSelectMode: fc.constantFrom<"idOnly" | "withRelations">(
    "idOnly",
    "withRelations"
  ),
  stage1Parents: fgStage1ParentsArb,
  stage2Kids: fc.array(fgKidOpArb, { minLength: 0, maxLength: 2 }),
  stage3Parents: fc.array(fgParentStage3OpArb, { minLength: 0, maxLength: 2 }),
  stage4Kids: fc.array(fgKidOpArb, { minLength: 0, maxLength: 1 }),
  stage5Grandkids: fc.array(fgGrandkidStage5OpArb, {
    minLength: 0,
    maxLength: 2,
  }),
  autoStage: fgAutoStageArb,
});

const CONSTRUCTED_FUZZ_GRAPH_CASCADE_AND_FLUSH: FuzzGraphPlan = {
  rootSelectMode: "idOnly",
  stage1Parents: [
    {
      id: "pNewA",
      code: 10,
      counter: 2,
      note: "omit",
      kids: [
        {
          id: "kNewA",
          counter: 1,
          note: "null",
          grandkids: [
            {
              id: "g_kNewA_1",
              label: "deep1",
              leaves: [{ id: "l_kNewA_1", score: 3, tag: "a" }],
            },
          ],
        },
      ],
    },
  ],
  stage2Kids: [
    {
      verb: "updateMany",
      minCounter: 0,
      incCounter: 1,
      setNote: "flushed",
    },
  ],
  stage3Parents: [
    {
      verb: "update",
      id: "pNewA",
      counterMode: "inc",
      counterVal: 1,
      codeMode: "set",
      codeVal: 11,
      note: "a",
      addKid: null,
      updateKid: null,
    },
    {
      verb: "update",
      id: "pNewA",
      counterMode: "set",
      counterVal: 9,
      codeMode: "set",
      codeVal: 12,
      note: "b",
      addKid: null,
      updateKid: null,
    },
  ],
  stage4Kids: [
    {
      verb: "update",
      id: "kNewA",
      renameId: "kRenamedA",
      counterMode: "set",
      counterVal: 4,
      note: "a",
      reassignCode: 100,
      addGrandkid: {
        id: "gNewB",
        label: "gl2",
        leaves: [{ id: "l_gk_1", score: 7, tag: "b" }],
      },
      deleteGrandkidId: null,
    },
  ],
  stage5Grandkids: [
    {
      verb: "update",
      id: "g_kNewA_1",
      renameId: "gRenamedA",
      reassignKidId: null,
      label: "gkUpdA",
      addLeaf: { id: "lNewA", score: 2, tag: "null" },
      updateLeafScoreInc: { id: "l_kNewA_1", inc: 4 },
      deleteLeafId: null,
    },
  ],
  autoStage: { enabled: true, kidOp: "mixedReassign" },
};

const CONSTRUCTED_FUZZ_GRAPH_CREATE_DELETE_AND_CONFLICT: FuzzGraphPlan = {
  rootSelectMode: "withRelations",
  stage1Parents: [
    {
      id: "pNewA",
      code: 10,
      counter: 1,
      note: "a",
      kids: [
        {
          id: "kNewA",
          counter: 1,
          note: "a",
          grandkids: [
            {
              id: "g_kNewA_1",
              label: "deep1",
              leaves: [{ id: "l_kNewA_1", score: 1, tag: "a" }],
            },
          ],
        },
      ],
    },
  ],
  stage2Kids: [
    {
      verb: "update",
      id: "kNewA",
      renameId: null,
      counterMode: "inc",
      counterVal: 2,
      note: "null",
      reassignCode: null,
      addGrandkid: null,
      deleteGrandkidId: null,
    },
  ],
  stage3Parents: [{ verb: "delete", id: "pNewA" }],
  stage4Kids: [],
  stage5Grandkids: [],
  autoStage: { enabled: true, kidOp: "delete" },
};

const CONSTRUCTED_FUZZ_GRAPH_CONFLICT_ROLLBACK: FuzzGraphPlan = {
  rootSelectMode: "idOnly",
  stage1Parents: [
    {
      id: "pNewA",
      code: 100, // collides with seeded p0.code = 100; later rename must NOT hide it
      counter: 1,
      note: "a",
      kids: [],
    },
  ],
  stage2Kids: [],
  stage3Parents: [
    {
      verb: "update",
      id: "pNewA",
      counterMode: "omit",
      counterVal: 1,
      codeMode: "set",
      codeVal: 1,
      note: "omit",
      addKid: null,
      updateKid: null,
    },
  ],
  stage4Kids: [],
  stage5Grandkids: [],
  autoStage: { enabled: false, kidOp: "none" },
};

const CONSTRUCTED_FUZZ_GRAPH_REASSIGN_TO_LATER_SIBLING_PARENT: FuzzGraphPlan = {
  rootSelectMode: "idOnly",
  stage1Parents: [
    {
      id: "pNewA",
      code: 15,
      counter: 0,
      note: "omit",
      kids: [
        {
          id: "kNewA",
          counter: 0,
          note: "omit",
          grandkids: [
            {
              id: "g_kNewA_1",
              label: "deep1",
              leaves: [{ id: "l_kNewA_1", score: 2, tag: "omit" }],
            },
          ],
        },
      ],
    },
    {
      id: "pNewB",
      code: 10,
      counter: 0,
      note: "omit",
      kids: [
        {
          id: "kNewB",
          counter: 0,
          note: "omit",
          grandkids: [{ id: "g_kNewB_1", label: "deep1", leaves: [] }],
        },
      ],
    },
  ],
  stage2Kids: [
    {
      verb: "update",
      id: "kNewA",
      renameId: null,
      counterMode: "omit",
      counterVal: 1,
      note: "omit",
      reassignCode: 10,
      addGrandkid: { id: "gNewA", label: "gl1", leaves: [] },
      deleteGrandkidId: null,
    },
  ],
  stage3Parents: [],
  stage4Kids: [],
  stage5Grandkids: [],
  autoStage: { enabled: false, kidOp: "none" },
};

interface FgOracleObservation {
  readonly pg: FgRunOutcome;
  readonly sq: FgRunOutcome;
  readonly flat: FgRunOutcome;
}

oracleProperty<FuzzGraphPlan, undefined>({
  id: "viborm.write.nested-graph-fuzzer",
  law: {
    statement:
      "For any single-call 4-level nested write graph combining ordered sibling stages across 5 hierarchy models (board -> parent -> kid -> grandkid -> leaf), cascading PK/unique renames at levels 1-3, arithmetic and mixed updates, late-read flushes, create-then-delete lifecycles, and auto-increment parent/child reassignments, PGlite, SQLite3, and an equivalent flat sequential $transaction agree on outcome, final database state across all 7 tables, rollback atomicity, and returned 4-level root projections.",
    authority:
      "docs/content/docs/client/nested-writes.mdx and src/query-engine/raptor3/AGENTS.md — single-call write-store equivalence.",
    limits:
      "Uses shared PGlite and in-memory SQLite3 with a 7-model 4-level schema and canonicalized auto-increment IDs.",
  },
  owns: [
    "src/query-engine/raptor3/write/store.ts",
    "src/query-engine/raptor3/write/verbs.ts",
    "src/query-engine/raptor3/write/statements.ts",
    "src/query-engine/raptor3/write/send.ts",
  ],
  histories: {
    arbitrary: fuzzGraphPlanArb,
    runs: 40,
    bases: 1,
    fixedSeeds: [20_261_220],
    states: [
      "depth3GraphCommitted",
      "depth4CascadeAndLeafWrite",
      "deferredCascadeAndReassign",
      "lateReadFlushAndPostFlushWrite",
      "createThenDeleteInOneCall",
      "autoIncrementParentWithChildReassign",
      "expectedConstraintOrNotFoundRollback",
    ],
    constructed: [
      {
        name: "cascade-rename-flush-mixed-and-auto-reassign",
        build: () => CONSTRUCTED_FUZZ_GRAPH_CASCADE_AND_FLUSH,
        enters: [
          "depth3GraphCommitted",
          "depth4CascadeAndLeafWrite",
          "deferredCascadeAndReassign",
          "lateReadFlushAndPostFlushWrite",
          "autoIncrementParentWithChildReassign",
        ],
      },
      {
        name: "create-then-delete-depth3-and-auto-kid",
        build: () => CONSTRUCTED_FUZZ_GRAPH_CREATE_DELETE_AND_CONFLICT,
        enters: ["depth3GraphCommitted", "createThenDeleteInOneCall"],
      },
      {
        name: "unique-code-conflict-rollback",
        build: () => CONSTRUCTED_FUZZ_GRAPH_CONFLICT_ROLLBACK,
        enters: ["expectedConstraintOrNotFoundRollback"],
      },
      {
        name: "reassign-kid-to-later-sibling-parent",
        build: () => CONSTRUCTED_FUZZ_GRAPH_REASSIGN_TO_LATER_SIBLING_PARENT,
        enters: [
          "depth3GraphCommitted",
          "depth4CascadeAndLeafWrite",
          "deferredCascadeAndReassign",
        ],
      },
    ],
  },
  label: (plan) =>
    `${plan.rootSelectMode}:s1=${plan.stage1Parents.length}:s2=${plan.stage2Kids.length}:s3=${plan.stage3Parents.length}:s4=${plan.stage4Kids.length}:s5=${plan.stage5Grandkids.length}:auto=${plan.autoStage.enabled ? plan.autoStage.kidOp : "off"}`,
  model: () => undefined,
  driver: async (plan, observe) => {
    const { pgClient, sqClient, flatClient } = await ensureFgEnv();
    const pg = await runFgNested(pgClient, plan);
    const sq = await runFgNested(sqClient, plan);
    const flat = await runFgFlatReference(flatClient, plan);
    observe("graph", { pg, sq, flat } satisfies FgOracleObservation);
  },
  check: (_plan, trace) => {
    const obs = trace.find((o) => o.checkpoint === "graph")?.value as
      | FgOracleObservation
      | undefined;
    if (!obs) {
      return violation("graph", "missing graph observation", "nested-graph");
    }
    const { pg, sq, flat } = obs;
    if (pg.unexpectedError) {
      return violation(
        "graph",
        `PGlite unexpected error: ${formatObservedProductionError(pg.unexpectedError)}`,
        "no unexpected production errors"
      );
    }
    if (sq.unexpectedError) {
      return violation(
        "graph",
        `SQLite3 unexpected error: ${formatObservedProductionError(sq.unexpectedError)}`,
        "no unexpected production errors"
      );
    }
    if (flat.unexpectedError) {
      return violation(
        "graph",
        `Flat reference unexpected error: ${formatObservedProductionError(flat.unexpectedError)}`,
        "no unexpected production errors"
      );
    }
    if (pg.ok !== sq.ok || pg.ok !== flat.ok) {
      return violation(
        "graph",
        `Outcome mismatch: pg.ok=${String(pg.ok)} (${pg.expectedErrorName}), sq.ok=${String(sq.ok)} (${sq.expectedErrorName}), flat.ok=${String(flat.ok)} (${flat.expectedErrorName})`,
        "outcome parity across PGlite, SQLite3, and flat tx"
      );
    }
    if (!pg.ok) {
      if (!(pg.rolledBackCleanly && sq.rolledBackCleanly)) {
        return violation(
          "graph",
          `Rollback atomicity violated: pg=${String(pg.rolledBackCleanly)}, sq=${String(sq.rolledBackCleanly)}`,
          "failed write leaves all tables unchanged"
        );
      }
      return pass;
    }
    const pgVsFlat = differs(
      "graph",
      "PGlite post-state equals flat sequential tx",
      pg.snapshot,
      flat.snapshot
    );
    if (pgVsFlat) return pgVsFlat;
    const sqVsFlat = differs(
      "graph",
      "SQLite3 post-state equals flat sequential tx",
      sq.snapshot,
      flat.snapshot
    );
    if (sqVsFlat) return sqVsFlat;
    const retDiff = differs(
      "graph",
      "PGlite returned root equals SQLite3 returned root",
      pg.returned,
      sq.returned
    );
    if (retDiff) return retDiff;
    return pass;
  },
  reached: (plan, trace) => {
    const obs = trace.find((o) => o.checkpoint === "graph")?.value as
      | FgOracleObservation
      | undefined;
    if (!obs) return [];
    const { pg, sq, flat } = obs;
    if (
      pg.unexpectedError ||
      sq.unexpectedError ||
      flat.unexpectedError ||
      pg.ok !== sq.ok ||
      pg.ok !== flat.ok
    ) {
      return [];
    }
    if (!pg.ok) {
      return pg.rolledBackCleanly && sq.rolledBackCleanly
        ? ["expectedConstraintOrNotFoundRollback"]
        : [];
    }
    const hit: string[] = [];
    const createdParentIds = new Set(plan.stage1Parents.map((p) => p.id));
    const createdKidIds = new Set(
      plan.stage1Parents.flatMap((p) => p.kids.map((k) => k.id))
    );
    const hasDepth3 =
      plan.stage1Parents.some((p) =>
        p.kids.some((k) => k.grandkids.length > 0)
      ) ||
      plan.stage2Kids.some(
        (op) => op.verb === "update" && op.addGrandkid !== null
      ) ||
      plan.stage4Kids.some(
        (op) => op.verb === "update" && op.addGrandkid !== null
      );
    if (hasDepth3 && pg.snapshot.grandkids.length > 0) {
      hit.push("depth3GraphCommitted");
    }

    const hasDepth4OrDeepCascade =
      plan.stage1Parents.some((p) =>
        p.kids.some((k) => k.grandkids.some((g) => g.leaves.length > 0))
      ) ||
      plan.stage2Kids.some(
        (op) =>
          op.verb === "update" &&
          (op.renameId !== null ||
            (op.addGrandkid !== null && op.addGrandkid.leaves.length > 0))
      ) ||
      plan.stage4Kids.some(
        (op) =>
          op.verb === "update" &&
          (op.renameId !== null ||
            (op.addGrandkid !== null && op.addGrandkid.leaves.length > 0))
      ) ||
      plan.stage5Grandkids.some(
        (op) =>
          op.verb === "update" &&
          (op.renameId !== null ||
            op.addLeaf !== null ||
            op.updateLeafScoreInc !== null ||
            op.deleteLeafId !== null)
      );
    if (hasDepth4OrDeepCascade && pg.snapshot.leaves.length > 0) {
      hit.push("depth4CascadeAndLeafWrite");
    }

    const hasCascadeOrReassign =
      plan.stage3Parents.some(
        (op) => op.verb === "update" && op.codeMode !== "omit"
      ) ||
      plan.stage2Kids.some(
        (op) =>
          op.verb === "update" &&
          (op.reassignCode !== null || op.renameId !== null)
      ) ||
      plan.stage4Kids.some(
        (op) =>
          op.verb === "update" &&
          (op.reassignCode !== null || op.renameId !== null)
      ) ||
      plan.stage5Grandkids.some(
        (op) =>
          op.verb === "update" &&
          (op.reassignKidId !== null || op.renameId !== null)
      );
    if (hasCascadeOrReassign) {
      hit.push("deferredCascadeAndReassign");
    }

    const hasFlushAndFollowup =
      (plan.stage2Kids.some((op) => op.verb === "updateMany") &&
        (plan.stage3Parents.length > 0 ||
          plan.stage4Kids.length > 0 ||
          plan.stage5Grandkids.length > 0)) ||
      (plan.stage3Parents.some((op) => op.verb === "updateMany") &&
        (plan.stage4Kids.length > 0 || plan.stage5Grandkids.length > 0)) ||
      (plan.stage4Kids.some((op) => op.verb === "updateMany") &&
        plan.stage5Grandkids.length > 0);
    if (hasFlushAndFollowup) {
      hit.push("lateReadFlushAndPostFlushWrite");
    }

    const createdGrandkidIds = new Set(
      plan.stage1Parents.flatMap((p) =>
        p.kids.flatMap((k) => k.grandkids.map((g) => g.id))
      )
    );
    const createdThenDeleted =
      plan.stage3Parents.some(
        (op) => op.verb === "delete" && createdParentIds.has(op.id)
      ) ||
      plan.stage2Kids.some(
        (op) => op.verb === "delete" && createdKidIds.has(op.id)
      ) ||
      plan.stage4Kids.some(
        (op) => op.verb === "delete" && createdKidIds.has(op.id)
      ) ||
      plan.stage5Grandkids.some(
        (op) => op.verb === "delete" && createdGrandkidIds.has(op.id)
      ) ||
      (plan.autoStage.enabled && plan.autoStage.kidOp === "delete");
    if (createdThenDeleted) {
      hit.push("createThenDeleteInOneCall");
    }

    if (
      plan.autoStage.enabled &&
      (plan.autoStage.kidOp === "mixedReassign" ||
        plan.autoStage.kidOp === "literalReassign")
    ) {
      hit.push("autoIncrementParentWithChildReassign");
    }
    return hit;
  },
  calibrations: [
    {
      name: "rejects PGlite vs flat sequential tx post-state divergence",
      law: "PGlite post-state equals flat sequential tx",
      history: { constructed: "cascade-rename-flush-mixed-and-auto-reassign" },
      corrupt: (trace) =>
        trace.map((o) => {
          if (o.checkpoint !== "graph") return o;
          const obs = o.value as FgOracleObservation;
          return {
            ...o,
            value: {
              ...obs,
              pg: {
                ...obs.pg,
                snapshot: {
                  ...obs.pg.snapshot,
                  kids: obs.pg.snapshot.kids.map((k) => ({
                    ...k,
                    counter: k.counter + 999,
                  })),
                },
              },
            } satisfies FgOracleObservation,
          };
        }),
    },
    {
      name: "rejects unexpected production error in nested graph fuzzer",
      law: "no unexpected production errors",
      history: { constructed: "cascade-rename-flush-mixed-and-auto-reassign" },
      corrupt: (trace) =>
        trace.map((o) => {
          if (o.checkpoint !== "graph") return o;
          const obs = o.value as FgOracleObservation;
          return {
            ...o,
            value: {
              ...obs,
              pg: {
                ...obs.pg,
                ok: false,
                expectedErrorName: null,
                unexpectedError: {
                  kind: "unexpected-error",
                  name: "QueryError",
                  code: VibORMErrorCode.QUERY_FAILED,
                  statementIndex: null,
                },
              },
            } satisfies FgOracleObservation,
          };
        }),
    },
  ],
});
