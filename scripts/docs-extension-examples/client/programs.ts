// biome-ignore-all lint/correctness/noUnusedImports: a preamble's imports serve the page's blocks.
// biome-ignore-all lint/correctness/noUnusedVariables: a preamble's names serve the page's blocks.
import { s } from "viborm";
import { permissions } from "viborm/permissions";
import { createClient } from "viborm/pg";
import { define, type PlanFingerprint } from "viborm/program";
import { v } from "viborm/validation";

const post = s.model({
  id: s.string().id().ulid(),
  title: s.string(),
  published: s.boolean().default(false),
  status: s.enum(["draft", "live"]).default("draft"),
  authorId: s.string(),
  createdAt: s.dateTime().now(),
});
const account = s.model({
  id: s.string().id(),
  ownerId: s.string(),
  balance: s.int(),
});
const ledger = s.model({
  id: s.string().id().ulid(),
  fromId: s.string(),
  toId: s.string(),
  amount: s.int(),
  ownerId: s.string(),
});
const policyVersion = s.model({ id: s.string().id(), version: s.int() });
const db = createClient({ schema: { post, account, ledger, policyVersion } });

const transfer = define(
  db,
  { from: "string", to: "string", amount: "int" },
  ({ from }) => db.account.findMany({ where: { id: from } })
);
declare const session: { userId: string };
declare const previous: Record<string, PlanFingerprint>;
declare const save: (name: string, plan: unknown) => Promise<void>;
