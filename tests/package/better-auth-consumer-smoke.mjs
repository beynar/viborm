/**
 * Regression smoke test for issue #220: verifies that the published build
 * (`dist/better-auth.mjs`) preserves Better Auth's `fieldName` attribute and
 * handles renamed columns across schema rendering, foreign-key references,
 * CRUD, nullable `eq null` filters, and joins.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAuthTables } from "better-auth/db";
import Database from "better-sqlite3";
import { renderVibormSchema, vibormAdapter } from "../../dist/better-auth.mjs";
import { s } from "../../dist/index.mjs";
import { createMigrationClient } from "../../dist/migrations/sqlite.mjs";
import { createClient } from "../../dist/sqlite3.mjs";
import { repositoryRoot } from "./packed-consumer.mjs";

function ensure(condition, message) {
  if (!condition) throw new Error(message);
}

// Guard the emitted bundle directly: `fieldName` must not be mangled.
const builtBundle = readFileSync(
  join(repositoryRoot, "dist/better-auth.mjs"),
  "utf8"
);
ensure(
  builtBundle.includes(".fieldName"),
  "dist/better-auth.mjs must preserve Better Auth's `.fieldName` property reads"
);

const options = {
  user: {
    fields: {
      email: "email_address",
      image: "avatar_url",
    },
  },
  session: {
    fields: {
      userId: "owner_id",
    },
  },
  plugins: [
    {
      id: "renamed-ref-check",
      schema: {
        auditNote: {
          fields: {
            authorEmail: {
              type: "string",
              required: true,
              references: {
                model: "user",
                field: "email",
                onDelete: "cascade",
              },
            },
          },
        },
      },
    },
  ],
};

const tables = getAuthTables(options);
const rendered = renderVibormSchema(tables);

ensure(
  rendered.includes("email_address: s.string().unique()"),
  `expected renamed email_address column in rendered schema:\n${rendered}`
);
ensure(
  rendered.includes("avatar_url: s.string().nullable()"),
  `expected renamed nullable avatar_url column in rendered schema:\n${rendered}`
);
ensure(
  rendered.includes('.fields("owner_id").references("id")'),
  `expected renamed FK owner_id in rendered schema:\n${rendered}`
);
ensure(
  rendered.includes('.fields("authorEmail").references("email_address")'),
  `expected reference to renamed column email_address in rendered schema:\n${rendered}`
);

const stripped = rendered
  .replace(/^\/\/[^\n]*\n+/gm, "")
  .replace(/^import\s+\{[^}]+\}\s+from\s+"viborm";\s*$/m, "")
  .replace(/^export\s+const\s+/gm, "const ");
const schema = new Function("s", `${stripped}\nreturn authSchema;`)(s);

const sqlite = new Database(":memory:");
const db = createClient({ schema, client: sqlite });
try {
  const migrations = createMigrationClient(db);
  const { consent } = await migrations.push({ dryRun: true, forceReset: true });
  await migrations.push({ consent });

  const adapter = vibormAdapter(db)(options);
  const now = new Date();
  const future = new Date(Date.now() + 60_000);

  const created = await adapter.create({
    model: "user",
    data: {
      name: "Ada Lovelace",
      email: "ada@example.com",
      image: null,
      emailVerified: false,
      createdAt: now,
      updatedAt: now,
    },
  });
  ensure(
    created.email === "ada@example.com",
    `expected created.email to be ada@example.com, got ${String(created.email)}`
  );
  ensure(
    created.image === null,
    `expected created.image to be null, got ${String(created.image)}`
  );

  const byEmail = await adapter.findOne({
    model: "user",
    where: [{ field: "email", value: "ada@example.com" }],
  });
  ensure(
    byEmail?.id === created.id,
    `expected findOne by renamed email to match ${created.id}`
  );

  // Nullable renamed column must be tracked so `eq null` matches the row.
  const withoutAvatar = await adapter.findMany({
    model: "user",
    where: [{ field: "image", value: null }],
  });
  ensure(
    withoutAvatar.length === 1 && withoutAvatar[0]?.id === created.id,
    `expected eq null on renamed nullable image column to match ${created.id}`
  );

  const session = await adapter.create({
    model: "session",
    data: {
      userId: created.id,
      token: "tok-renamed-field",
      expiresAt: future,
      createdAt: now,
      updatedAt: now,
    },
  });
  ensure(
    session.userId === created.id,
    `expected session.userId to match ${created.id}`
  );

  const joined = await adapter.findOne({
    model: "session",
    where: [{ field: "userId", value: created.id }],
    join: { user: true },
  });
  ensure(
    joined?.user?.email === "ada@example.com",
    `expected join through renamed owner_id to return user email, got ${String(joined?.user?.email)}`
  );
} finally {
  await db.$disconnect();
  sqlite.close();
}

console.log("better-auth consumer smoke: pass");
