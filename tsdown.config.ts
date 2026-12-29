import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { defineConfig, type Rolldown, type UserConfig } from "tsdown";
import ts from "typescript";

const runtime = {
  // Multiple entry points for tree-shaking
  entry: {
    // Main entry
    index: "./src/index.ts",
    cli: "./src/cli/index.ts",

    // Schema (viborm/schema)
    schema: "./src/schema/exports.ts",

    // JSON-defined schemas (viborm/schema/json)
    "schema/json": "./src/schema/json/index.ts",

    // A schema document from an existing database (viborm/schema/introspect):
    // tooling, never imported by an application. It registers every migration
    // driver and imports the driver a URL names on demand.
    "schema/introspect": "./src/migrations/introspect/index.ts",

    // Driver base (viborm/driver)
    driver: "./src/drivers/exports.ts",

    // Raw SQL helpers (viborm/sql) — also re-exported from the package root
    sql: "./src/sql/sql.ts",

    // PostgreSQL drivers (viborm/pg, viborm/postgres, etc.)
    pg: "./src/drivers/pg/index.ts",
    postgres: "./src/drivers/postgres/index.ts",
    "postgres/tin": "./src/adapters/databases/postgres/fulltext/tin.ts",
    "postgres/tsvector":
      "./src/adapters/databases/postgres/fulltext/tsvector.ts",
    "postgres/lakebase":
      "./src/adapters/databases/postgres/fulltext/lakebase.ts",
    "postgres/pg-textsearch":
      "./src/adapters/databases/postgres/fulltext/pg-textsearch.ts",
    "postgres/paradedb":
      "./src/adapters/databases/postgres/fulltext/paradedb.ts",
    "postgres/stream": "./src/postgres/stream/index.ts",
    pglite: "./src/drivers/pglite/index.ts",
    "neon-http": "./src/drivers/neon-http/index.ts",
    "bun-sql": "./src/drivers/bun-sql/index.ts",

    // MySQL drivers (viborm/mysql2, viborm/planetscale)
    mysql2: "./src/drivers/mysql2/index.ts",
    // SurrealDB (viborm/surrealdb)
    surrealdb: "./src/drivers/surrealdb/index.ts",
    // BigQuery, read-only (viborm/bigquery)
    bigquery: "./src/drivers/bigquery/index.ts",
    // ClickHouse, read-only (viborm/clickhouse)
    clickhouse: "./src/drivers/clickhouse/index.ts",
    // Snowflake, read-only (viborm/snowflake)
    snowflake: "./src/drivers/snowflake/index.ts",
    planetscale: "./src/drivers/planetscale/index.ts",

    // SQLite drivers (viborm/sqlite3, viborm/libsql, etc.)
    sqlite3: "./src/drivers/sqlite3/index.ts",
    libsql: "./src/drivers/libsql/index.ts",
    d1: "./src/drivers/d1/index.ts",
    "durable-object": "./src/drivers/durable-object/index.ts",
    "bun-sqlite": "./src/drivers/bun-sqlite/index.ts",

    // Cache (viborm/cache, viborm/cache/memory, etc.)
    cache: "./src/cache/exports.ts",
    "cache/memory": "./src/cache/drivers/memory.ts",
    "cache/cloudflare-kv": "./src/cache/drivers/cloudflare-kv.ts",

    // Migrations: viborm/migrations registers every dialect's migration
    // driver, viborm/migrations/<dialect> only its own, and
    // viborm/migrations/<dialect>/runtime only the lightweight live executor.
    migrations: "./src/migrations/dialects/all.ts",
    "migrations/postgres": "./src/migrations/dialects/postgres.ts",
    "migrations/postgres/runtime":
      "./src/migrations/dialects/postgres-runtime.ts",
    "migrations/surrealdb": "./src/migrations/dialects/surrealql.ts",
    "migrations/bigquery": "./src/migrations/dialects/bigquery.ts",
    "migrations/clickhouse": "./src/migrations/dialects/clickhouse.ts",
    "migrations/snowflake": "./src/migrations/dialects/snowflake.ts",
    "migrations/sqlite": "./src/migrations/dialects/sqlite.ts",
    "migrations/sqlite/runtime": "./src/migrations/dialects/sqlite-runtime.ts",
    "migrations/mysql": "./src/migrations/dialects/mysql.ts",
    "migrations/mysql/runtime": "./src/migrations/dialects/mysql-runtime.ts",
    "migrations/storage/fs": "./src/migrations/storage/fs.ts",
    "migrations/storage/durable-object":
      "./src/migrations/storage/durable-object.ts",
    "migrations/storage/r2": "./src/migrations/storage/r2.ts",
    "migrations/tenant": "./src/migrations/tenant.ts",

    // Config helper (viborm/config)
    config: "./src/config.ts",

    // Client types (viborm/client)
    client: "./src/client/exports.ts",

    // Validation (viborm/validation)
    validation: "./src/validation/index.ts",

    // Instrumentation (viborm/instrumentation)
    instrumentation: "./src/instrumentation/exports.ts",

    // Soft delete (viborm/soft-delete): an extension built from public
    // capabilities only; the root entry never imports it. It raises the
    // library's own `ClientInitializationError` (a marker that is not a
    // nullable DateTime), so it shares the root's chunks: one class.
    "soft-delete": "./src/soft-delete/index.ts",

    // Guards & slow-query reporting (viborm/guards): two separate builders,
    // each importing only its own extension primitives.
    guards: "./src/guards/index.ts",

    // Permissions (viborm/permissions): an extension built from public capabilities only.
    // It raises the library's own errors, so it shares the root's chunks
    // (one `ClientInitializationError` class), as soft delete does.
    permissions: "./src/permissions/index.ts",

    // Write hooks (viborm/on): the official `on` extension, carried by
    // identity like the cache, so it shares the root's chunks.
    on: "./src/on/index.ts",
    // List order (viborm/ordering): the official ordering extension.
    ordering: "./src/ordering/index.ts",
    // Rank-key helpers alone (viborm/ordering/keys): no client, for browsers.
    "ordering/keys": "./src/ordering/keys.ts",

    // Better Auth adapter (viborm/better-auth): optional better-auth peer.
    "better-auth": "./src/better-auth/index.ts",

    // Programs (viborm/program): compiles an operation once, with its client.
    program: "./src/program/index.ts",
    // Program runner (viborm/program/run): runs a compiled plan with no client,
    // schema, driver or adapter in the bundle.
    "program/run": "./src/program/run-entry.ts",
    // Program store (viborm/program/store): database-backed compiled plan store,
    // Web Crypto envelope, LRU cache, and guarded execution with zero ORM deps.
    "program/store": "./src/program/store-entry.ts",

    // Adapters (internal, but exposed for advanced usage)
    adapters: "./src/adapters/index.ts",

    // Built benchmark friend. Deliberately absent from package.json exports.
    "internal/benchmark-operation": "./benchmarks/internal/operation.ts",
  },

  // Output format - ESM only since you're "type": "module"
  // Add "cjs" if you need CommonJS support for older tooling
  format: ["esm"],

  // Runtime name preservation must not inject JavaScript helpers into declarations.

  // Clean output directory before build
  clean: true,

  // Generate sourcemaps for debugging
  sourcemap: true,

  // Target the oldest runtime promised by package.json.
  target: "node22",

  // Output directory
  outDir: "./dist",

  // Don't bundle dependencies - they should be installed by consumers
  external: [
    // Runtime dependencies
    "commander",
    "pg",
    "@clack/prompts",
    // Peer dependencies
    "@electric-sql/pglite",
    "@cloudflare/workers-types",
    "@opentelemetry/api",
    "@neondatabase/serverless",
    "@planetscale/database",
    "@libsql/client",
    "mysql2",
    "surrealdb",
    "better-auth",
    "better-auth/adapters",
    "better-auth/db",
    "better-sqlite3",
    "postgres",
    // Bun built-ins (only available in Bun runtime). "bun" itself must be
    // listed too: the SQL driver does `await import("bun")`, and an unlisted
    // built-in is a bundler WARNING, which the CI build turns into a failure.
    "bun",
    "bun:sqlite",
    "bun:sql",
  ],

  // Shims for Node.js builtins when targeting edge runtimes
  shims: true,
  minify: true,
  outputOptions: { keepNames: false },
  dts: false,
  // Enable tree-shaking
  treeshake: true,
} satisfies UserConfig;

function namedExports(source: ts.SourceFile) {
  return source.statements.flatMap((statement) =>
    ts.isExportDeclaration(statement) &&
    statement.exportClause &&
    ts.isNamedExports(statement.exportClause)
      ? statement.exportClause.elements.map((member) => ({
          name: member.name.text,
          typeOnly: statement.isTypeOnly || member.isTypeOnly,
          position: member.getStart(source),
        }))
      : []
  );
}

// rolldown-plugin-dts restores type markers by final export name across modules.
// A renamed function can collide with an unrelated type export (defineExtension
// becomes V, also the validation namespace type). Its own declaration proves
// that the shared binding is a value; public entries retain explicit type intent.
function restoreSharedFunctionValues(source: ts.SourceFile, code: string) {
  const functions = new Set(
    source.statements.flatMap((statement) =>
      ts.isFunctionDeclaration(statement) && statement.name
        ? [statement.name.text]
        : []
    )
  );
  const printer = ts.createPrinter();
  let repaired = code;
  for (const statement of [...source.statements].reverse()) {
    if (
      !(
        ts.isExportDeclaration(statement) &&
        !statement.moduleSpecifier &&
        statement.exportClause &&
        ts.isNamedExports(statement.exportClause) &&
        statement.exportClause.elements.some(
          (member) =>
            (statement.isTypeOnly || member.isTypeOnly) &&
            functions.has((member.propertyName ?? member.name).text)
        )
      )
    )
      continue;
    const members = statement.exportClause.elements.map((member) =>
      ts.factory.updateExportSpecifier(
        member,
        (statement.isTypeOnly || member.isTypeOnly) &&
          !functions.has((member.propertyName ?? member.name).text),
        member.propertyName,
        member.name
      )
    );
    const replacement = ts.factory.updateExportDeclaration(
      statement,
      statement.modifiers,
      false,
      ts.factory.updateNamedExports(statement.exportClause, members),
      statement.moduleSpecifier,
      statement.attributes
    );
    repaired = `${repaired.slice(0, statement.getStart(source))}${printer.printNode(ts.EmitHint.Unspecified, replacement, source)}${repaired.slice(statement.end)}`;
  }
  return repaired;
}

const TSDOWN_STAGE = process.env.VIBORM_TSDOWN_STAGE;
const PROTECTED_DTS_MEMBERS_CACHE_PATH = join(
  "node_modules",
  ".cache",
  "viborm-tsdown",
  "protected-dts-members.json"
);

const protectedDtsMembers = new Set<string>();
let resolveDtsReady: (() => void) | undefined;
const dtsReady = new Promise<void>((resolve) => {
  resolveDtsReady = resolve;
});

function collectDtsMembers(
  source: ts.SourceFile,
  target: Set<string>,
  includeAmbientDecls = false
) {
  const isPrivate = (node: ts.Node) =>
    ts.canHaveModifiers(node) &&
    ts
      .getModifiers(node)
      ?.some((modifier) => modifier.kind === ts.SyntaxKind.PrivateKeyword) ===
      true;
  const walk = (node: ts.Node) => {
    if (ts.isPropertySignature(node) || ts.isMethodSignature(node)) {
      if (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))
        target.add(node.name.text);
    } else if (
      ts.isPropertyDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node)
    ) {
      if (
        !isPrivate(node) &&
        (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))
      )
        target.add(node.name.text);
    } else if (ts.isEnumMember(node)) {
      if (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))
        target.add(node.name.text);
    } else if (ts.isExportSpecifier(node)) {
      target.add(node.name.text);
      if (node.propertyName) target.add(node.propertyName.text);
    } else if (ts.isLiteralTypeNode(node) && ts.isStringLiteral(node.literal)) {
      target.add(node.literal.text);
    } else if (includeAmbientDecls) {
      if (
        (ts.isFunctionDeclaration(node) ||
          ts.isClassDeclaration(node) ||
          ts.isModuleDeclaration(node)) &&
        node.name &&
        (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))
      ) {
        target.add(node.name.text);
      } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
        target.add(node.name.text);
      } else if (
        ts.isParameter(node) &&
        ts.isIdentifier(node.name) &&
        ts.canHaveModifiers(node) &&
        ts
          .getModifiers(node)
          ?.some(
            (m) =>
              m.kind === ts.SyntaxKind.PublicKeyword ||
              m.kind === ts.SyntaxKind.ProtectedKeyword ||
              m.kind === ts.SyntaxKind.ReadonlyKeyword
          )
      ) {
        target.add(node.name.text);
      }
    }
    ts.forEachChild(node, walk);
  };
  walk(source);
}

// Shared declaration chunking loses explicit type-only class reexports.
// Recover only each public entry's own source declarations, including aliases.
const declarationExportKinds: Rolldown.Plugin = {
  name: "preserve-public-type-export-kinds",
  generateBundle(_options, bundle) {
    protectedDtsMembers.clear();
    for (const chunk of Object.values(bundle)) {
      if (chunk.type !== "chunk" || !chunk.fileName.endsWith(".d.mts"))
        continue;
      const entry = Object.entries(runtime.entry).find(
        ([name]) => chunk.fileName === `${name}.d.mts`
      );
      const declaration = ts.createSourceFile(
        chunk.fileName,
        chunk.code,
        ts.ScriptTarget.Latest,
        true
      );
      collectDtsMembers(declaration, protectedDtsMembers);
      if (!entry) {
        chunk.code = restoreSharedFunctionValues(declaration, chunk.code);
        continue;
      }
      const source = ts.createSourceFile(
        entry[1],
        readFileSync(entry[1], "utf8"),
        ts.ScriptTarget.Latest,
        true
      );
      const names = new Set(
        namedExports(source)
          .filter((member) => member.typeOnly)
          .map((member) => member.name)
      );
      const positions = namedExports(declaration)
        .filter((member) => !member.typeOnly && names.has(member.name))
        .map((member) => member.position)
        .sort((left, right) => right - left);
      for (const position of positions)
        chunk.code = `${chunk.code.slice(0, position)}type ${chunk.code.slice(position)}`;
    }
    if (TSDOWN_STAGE === "dts") {
      mkdirSync(dirname(PROTECTED_DTS_MEMBERS_CACHE_PATH), { recursive: true });
      writeFileSync(
        PROTECTED_DTS_MEMBERS_CACHE_PATH,
        `${JSON.stringify([...protectedDtsMembers].sort())}\n`
      );
    }
    resolveDtsReady?.();
  },
};

function loadErrorCodeMap(): Map<string, string> {
  const map = new Map<string, string>();
  const source = ts.createSourceFile(
    "src/errors/base.ts",
    readFileSync("src/errors/base.ts", "utf8"),
    ts.ScriptTarget.Latest,
    false
  );
  for (const statement of source.statements) {
    if (
      ts.isEnumDeclaration(statement) &&
      statement.name.text === "VibORMErrorCode"
    ) {
      for (const member of statement.members) {
        if (
          ts.isIdentifier(member.name) &&
          member.initializer &&
          ts.isStringLiteral(member.initializer)
        ) {
          map.set(member.name.text, member.initializer.text);
        }
      }
    }
  }
  return map;
}

const ERROR_CODES = loadErrorCodeMap();

const ALL_CAPS_RE = /^[A-Z0-9]+$/;

// Inline VibORMErrorCode.<KEY> member lookups to their string literals and
// lower the enum declaration itself to a pure object literal so internal call
// sites drop the 25-byte key strings and VibORMErrorCode tree-shakes cleanly
// out of bundles that do not import it. The exported value and `.d.mts` enum
// stay intact for public consumers.
const inlineErrorCodes: Rolldown.Plugin = {
  name: "inline-viborm-error-codes",
  transform(code, id) {
    if (
      !(
        id.endsWith(".ts") &&
        (code.includes("VibORMErrorCode.") ||
          code.includes("enum VibORMErrorCode"))
      )
    )
      return null;
    const source = ts.createSourceFile(id, code, ts.ScriptTarget.Latest, true);
    const edits: [number, number, string][] = [];
    const walk = (node: ts.Node) => {
      if (ts.isEnumDeclaration(node) && node.name.text === "VibORMErrorCode") {
        const entries = [...ERROR_CODES.entries()]
          .map(([key, value]) => `${key}:${JSON.stringify(value)}`)
          .join(",");
        edits.push([
          node.getStart(source),
          node.end,
          `export const VibORMErrorCode = {${entries}};`,
        ]);
        return;
      }
      if (
        ts.isPropertyAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "VibORMErrorCode" &&
        ts.isIdentifier(node.name)
      ) {
        const value = ERROR_CODES.get(node.name.text);
        if (value !== undefined) {
          edits.push([node.getStart(source), node.end, JSON.stringify(value)]);
          return;
        }
      }
      ts.forEachChild(node, walk);
    };
    walk(source);
    if (edits.length === 0) return null;
    edits.sort((a, b) => b[0] - a[0]);
    let out = code;
    for (const [start, end, replacement] of edits) {
      out = `${out.slice(0, start)}${replacement}${out.slice(end)}`;
    }
    return { code: out, map: null };
  },
};

function walkFiles(dir: string, extensions?: string[]): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, extensions));
    else if (!extensions || extensions.some((ext) => entry.name.endsWith(ext)))
      out.push(full);
  }
  return out;
}

const EXACT_IDENT = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/;
const IDENT_WORDS = /\b[a-zA-Z_$][a-zA-Z0-9_$]*\b/g;

const SQL_TEMPLATE_HINT =
  /\b(SELECT|FROM|WHERE|JOIN|PRAGMA|SHOW|TABLE|COLUMN|INDEX|CONSTRAINT|INFORMATION_SCHEMA|PG_CATALOG|AS)\b/i;

function scanSourceProtectedIdents(
  file: string,
  text: string,
  target: Set<string>,
  protectAllKeys: boolean,
  protectAllPropertyReads = false
) {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false);
  const walk = (n: ts.Node, inTagged: boolean) => {
    if (
      ts.isTypeNode(n) ||
      ts.isInterfaceDeclaration(n) ||
      ts.isTypeAliasDeclaration(n) ||
      ts.isImportDeclaration(n) ||
      ts.isExportDeclaration(n) ||
      ts.isTypeParameterDeclaration(n)
    ) {
      return;
    }
    if (ts.isStringLiteral(n) && EXACT_IDENT.test(n.text)) {
      target.add(n.text);
    } else if (
      ts.isNoSubstitutionTemplateLiteral(n) ||
      ts.isTemplateHead(n) ||
      ts.isTemplateMiddle(n) ||
      ts.isTemplateTail(n)
    ) {
      if (
        inTagged ||
        EXACT_IDENT.test(n.text) ||
        SQL_TEMPLATE_HINT.test(n.text)
      ) {
        for (const m of n.text.matchAll(IDENT_WORDS)) target.add(m[0]);
      }
    } else if (
      protectAllKeys &&
      (ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) &&
      ts.isIdentifier(n.name)
    ) {
      target.add(n.name.text);
    }
    if (protectAllPropertyReads) {
      if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.name)) {
        target.add(n.name.text);
      } else if (ts.isBindingElement(n)) {
        const key = n.propertyName ?? n.name;
        if (ts.isIdentifier(key) || ts.isStringLiteral(key)) {
          target.add(key.text);
        }
      }
    }
    const nextTagged = inTagged || ts.isTaggedTemplateExpression(n);
    ts.forEachChild(n, (child) => walk(child, nextTagged));
  };
  walk(sf, false);
}

const PUBLIC_CLASS_NAME_FILES = [
  "/src/errors/",
  "/src/schema/validation/error.ts",
  "/src/validation/primitives/decimal-value.ts",
  "/src/sql/sql.ts",
  "/src/query-engine/pending-operation.ts",
  "/src/schema/json-null.ts",
  "/src/drivers/",
  "/src/cache/",
  "/src/adapters/databases/",
  "/src/migrations/storage/",
  "/src/program/error.ts",
];

// Keep runtime `Cls.name` / `instance.constructor.name` intact on publicly
// exported classes even with global `keepNames: false`, without injecting
// helpers or preventing tree-shaking of unused classes.
const preservePublicClassNames: Rolldown.Plugin = {
  name: "preserve-public-class-names",
  transform(code, id) {
    const normalized = id.replaceAll("\\", "/");
    if (
      !(
        normalized.endsWith(".ts") &&
        code.includes("class ") &&
        PUBLIC_CLASS_NAME_FILES.some((part) => normalized.includes(part))
      )
    ) {
      return null;
    }
    const source = ts.createSourceFile(id, code, ts.ScriptTarget.Latest, true);
    const edits: [number, number, string][] = [];
    for (const stmt of source.statements) {
      if (
        ts.isClassDeclaration(stmt) &&
        stmt.name &&
        (stmt.name.text === "ExactDecimal" ||
          stmt.modifiers?.some(
            (m) => m.kind === ts.SyntaxKind.ExportKeyword
          )) &&
        !stmt.members.some(
          (m) =>
            ts.isGetAccessorDeclaration(m) &&
            ts.isIdentifier(m.name) &&
            m.name.text === "name" &&
            m.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.StaticKeyword)
        )
      ) {
        const headerEnd =
          stmt.heritageClauses?.at(-1)?.end ??
          stmt.typeParameters?.at(-1)?.end ??
          stmt.name.end;
        const openBrace = code.indexOf("{", headerEnd);
        if (openBrace !== -1) {
          edits.push([
            openBrace + 1,
            openBrace + 1,
            `static get name(){return ${JSON.stringify(stmt.name.text)};}`,
          ]);
        }
      }
    }
    if (edits.length === 0) return null;
    edits.sort((a, b) => b[0] - a[0]);
    let out = code;
    for (const [start, end, replacement] of edits) {
      out = `${out.slice(0, start)}${replacement}${out.slice(end)}`;
    }
    return { code: out, map: null };
  },
};

const SERIALIZED_BOUNDARY_FILES = new Set([
  "src/migrations/view-definition.ts",
  "src/migrations/view.ts",
  "src/migrations/drivers/surrealql/index.ts",
  "src/migrations/drivers/surrealql/view.ts",
  "src/migrations/snapshot-artifacts.ts",
  "src/migrations/push-fingerprint.ts",
  "src/migrations/push-consent.ts",
  "src/migrations/push-plan.ts",
  "src/migrations/push-v1.ts",
  "src/migrations/reset-v1.ts",
  "src/migrations/v1-parse.ts",
  "src/migrations/v1-parse-snapshot.ts",
  "src/migrations/v1-parse-dispatch.ts",
  "src/migrations/v1-parse-control.ts",
  "src/migrations/raw-index.ts",
  "src/migrations/canonical-json.ts",
  "src/migrations/control.ts",
  "src/query-engine/raptor3/view-body.ts",
  "src/migrations/drivers/bigquery/index.ts",
  "src/migrations/drivers/clickhouse/index.ts",
  "src/drivers/shared/webcrypto-jwt.ts",
  "src/drivers/bigquery/values.ts",
  "src/drivers/clickhouse/values.ts",
  "src/drivers/bigquery/index.ts",
  "src/drivers/clickhouse/index.ts",
  "src/drivers/bigquery/transport.ts",
  "src/drivers/clickhouse/transport.ts",
  "src/drivers/snowflake/transport.ts",
  "src/drivers/bigquery/auth.ts",
  "src/drivers/snowflake/auth.ts",
  "src/cache/drivers/cloudflare-kv.ts",
  "src/cli/commands/check.ts",
  "src/cli/utils.ts",
  "src/adapters/shared/geo-point.ts",
  "src/errors/diagnostics.ts",
  "src/program/store-sql.ts",
  "src/program/store-codec.ts",
  "src/program/store-validate.ts",
  "src/program/stored.ts",
  "src/program/store.ts",
]);

// Keys serialized into persisted view identity hashes via
// `JSON.stringify(queries.prepareProjection(view, {}).shape, asData)`.
const PERSISTED_VIEW_SHAPE_KEYS = [
  "widened",
  "enumValues",
  "dimension",
  "period",
  "gated",
  "gates",
  "arms",
  "recurrence",
  "reversed",
  "dateTime",
  "decimal",
  "scalar",
  "list",
  "identity",
  "refused",
  "depth",
  "cycles",
  "maxOccurrences",
  "selective",
  "fewRows",
  "domain",
  "representation",
  "precision",
  "scale",
  "format",
  "prefix",
  "length",
  "gate",
];

function resolveScopedDepDirs(
  packageDir: string,
  scopePrefix: string
): string[] {
  if (!existsSync(packageDir)) return [];
  const realDir = realpathSync(packageDir);
  const manifestPath = join(realDir, "package.json");
  if (!existsSync(manifestPath)) return [];
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    dependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
  };
  const siblingNodeModules = dirname(realDir);
  const found = new Set<string>();
  for (const dep of Object.keys({
    ...manifest.dependencies,
    ...manifest.optionalDependencies,
  })) {
    if (!dep.startsWith(scopePrefix)) continue;
    for (const candidate of [
      join(siblingNodeModules, dep),
      join("node_modules", dep),
    ]) {
      if (existsSync(candidate)) {
        found.add(candidate);
        break;
      }
    }
  }
  return [...found];
}

function buildProtectedPropertySet(): Set<string> {
  if (protectedDtsMembers.size === 0) {
    for (const file of walkFiles("dist", [".d.mts"])) {
      collectDtsMembers(
        ts.createSourceFile(
          file,
          readFileSync(file, "utf8"),
          ts.ScriptTarget.Latest,
          false
        ),
        protectedDtsMembers
      );
    }
  }
  if (protectedDtsMembers.size === 0) {
    throw new Error(
      "mangle-internal-properties requires declarations to be emitted first"
    );
  }
  const protectedIdents = new Set([
    ...protectedDtsMembers,
    ...PERSISTED_VIEW_SHAPE_KEYS,
  ]);
  for (const file of [
    ...walkFiles("src", [".ts"]),
    "benchmarks/internal/operation.ts",
  ]) {
    const normalized = file.replaceAll("\\", "/");
    const isBetterAuth = normalized.startsWith("src/better-auth/");
    const protectAll =
      SERIALIZED_BOUNDARY_FILES.has(normalized) ||
      normalized === "benchmarks/internal/operation.ts" ||
      normalized.startsWith("src/schema/json/") ||
      isBetterAuth;
    const text = readFileSync(file, "utf8");
    scanSourceProtectedIdents(
      file,
      text,
      protectedIdents,
      protectAll || text.includes("canonicalizeJson"),
      isBetterAuth
    );
  }
  for (const dir of [
    "node_modules/typescript/lib",
    "node_modules/@types/node",
    "node_modules/@types/pg",
    "node_modules/@cloudflare/workers-types",
    "node_modules/@neondatabase/serverless",
    "node_modules/@planetscale/database",
    "node_modules/@libsql/client",
    "node_modules/@electric-sql/pglite",
    "node_modules/mysql2",
    "node_modules/postgres",
    "node_modules/surrealdb",
    "node_modules/@types/better-sqlite3",
    "node_modules/better-auth",
    ...resolveScopedDepDirs("node_modules/better-auth", "@better-auth/"),
    "node_modules/@opentelemetry/api",
    "node_modules/@standard-schema/spec",
    "node_modules/commander",
    "node_modules/@clack/prompts",
    "node_modules/jiti",
  ]) {
    for (const file of walkFiles(dir, [".d.ts", ".d.mts"])) {
      if (
        dir === "node_modules/typescript/lib" &&
        !file.split("/").pop()?.startsWith("lib.")
      ) {
        continue;
      }
      collectDtsMembers(
        ts.createSourceFile(
          file,
          readFileSync(file, "utf8"),
          ts.ScriptTarget.Latest,
          false
        ),
        protectedIdents,
        true
      );
    }
  }
  return protectedIdents;
}

function generateShortNames(avoid: Set<string>, needed: number): string[] {
  const letters = "etnrsiaolcdupmfhgbvywkxjqz";
  const digits = "0123456789";
  const out: string[] = [];
  for (const a of letters) {
    if (!avoid.has(a)) {
      out.push(a);
      if (out.length >= needed) return out;
    }
  }
  for (const a of letters) {
    for (const b of letters) {
      const name = `${a}${b}`;
      if (!avoid.has(name)) {
        out.push(name);
        if (out.length >= needed) return out;
      }
    }
  }
  for (const a of letters) {
    for (const b of digits) {
      const name = `${a}${b}`;
      if (!avoid.has(name)) {
        out.push(name);
        if (out.length >= needed) return out;
      }
    }
  }
  for (const a of letters) {
    for (const b of letters) {
      for (const c of letters) {
        const name = `${a}${b}${c}`;
        if (!avoid.has(name)) {
          out.push(name);
          if (out.length >= needed) return out;
        }
      }
    }
  }
  return out;
}

// Deterministically shorten provably-internal VibORM-defined property and
// method names across all emitted ESM chunks using one shared table.
const mangleInternalProperties: Rolldown.Plugin = {
  name: "mangle-internal-properties",
  async generateBundle(_options, bundle) {
    if (TSDOWN_STAGE === "runtime") {
      if (!existsSync(PROTECTED_DTS_MEMBERS_CACHE_PATH)) {
        throw new Error(
          `Missing ${PROTECTED_DTS_MEMBERS_CACHE_PATH}; run VIBORM_TSDOWN_STAGE=dts before VIBORM_TSDOWN_STAGE=runtime.`
        );
      }
      protectedDtsMembers.clear();
      for (const member of JSON.parse(
        readFileSync(PROTECTED_DTS_MEMBERS_CACHE_PATH, "utf8")
      ) as string[]) {
        protectedDtsMembers.add(member);
      }
    } else {
      await dtsReady;
    }
    const protectedIdents = buildProtectedPropertySet();
    const chunks = Object.values(bundle).filter(
      (item): item is Rolldown.OutputChunk =>
        item.type === "chunk" && item.fileName.endsWith(".mjs")
    );
    for (const chunk of chunks) {
      if (chunk.isEntry) {
        for (const exported of chunk.exports) protectedIdents.add(exported);
      }
    }
    const plainCounts = new Map<string, number>();
    const shorthandCounts = new Map<string, number>();
    const defined = new Set<string>();
    const allIdents = new Set(protectedIdents);
    const bump = (name: string, shorthand = false) => {
      const map = shorthand ? shorthandCounts : plainCounts;
      map.set(name, (map.get(name) ?? 0) + 1);
      allIdents.add(name);
    };
    for (const chunk of chunks) {
      const source = ts.createSourceFile(
        chunk.fileName,
        chunk.code,
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.JS
      );
      const scan = (node: ts.Node) => {
        if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.name)) {
          bump(node.name.text);
          if (
            node.parent &&
            ts.isBinaryExpression(node.parent) &&
            node.parent.left === node &&
            node.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
          ) {
            defined.add(node.name.text);
          }
        } else if (
          ts.isPropertyAssignment(node) &&
          ts.isIdentifier(node.name)
        ) {
          bump(node.name.text);
          defined.add(node.name.text);
        } else if (
          ts.isShorthandPropertyAssignment(node) &&
          ts.isIdentifier(node.name)
        ) {
          bump(node.name.text, true);
          defined.add(node.name.text);
        } else if (
          ts.isBindingElement(node) &&
          !node.dotDotDotToken &&
          ts.isObjectBindingPattern(node.parent)
        ) {
          if (node.propertyName && ts.isIdentifier(node.propertyName)) {
            bump(node.propertyName.text);
          } else if (!node.propertyName && ts.isIdentifier(node.name)) {
            bump(node.name.text, true);
          }
        } else if (
          (ts.isMethodDeclaration(node) ||
            ts.isGetAccessorDeclaration(node) ||
            ts.isSetAccessorDeclaration(node) ||
            ts.isPropertyDeclaration(node)) &&
          ts.isIdentifier(node.name)
        ) {
          bump(node.name.text);
          defined.add(node.name.text);
        }
        ts.forEachChild(node, scan);
      };
      scan(source);
    }
    const candidates: Array<{ name: string; score: number }> = [];
    for (const name of defined) {
      if (
        name.length < 3 ||
        protectedIdents.has(name) ||
        name.includes("_") ||
        name.startsWith("$") ||
        ALL_CAPS_RE.test(name)
      ) {
        continue;
      }
      const plain = plainCounts.get(name) ?? 0;
      const shorthand = shorthandCounts.get(name) ?? 0;
      const netSavings = plain * (name.length - 2) - shorthand * 3;
      if (netSavings < 4) continue;
      candidates.push({ name, score: netSavings });
    }
    candidates.sort((a, b) => b.score - a.score || (a.name < b.name ? -1 : 1));
    const shortNames = generateShortNames(allIdents, candidates.length);
    const renameMap = new Map<string, string>();
    for (let i = 0; i < candidates.length; i++) {
      renameMap.set(candidates[i]!.name, shortNames[i]!);
    }
    for (const chunk of chunks) {
      const source = ts.createSourceFile(
        chunk.fileName,
        chunk.code,
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.JS
      );
      const edits: [number, number, string][] = [];
      const rewrite = (node: ts.Node) => {
        if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.name)) {
          const rep = renameMap.get(node.name.text);
          if (rep) edits.push([node.name.getStart(source), node.name.end, rep]);
        } else if (
          ts.isPropertyAssignment(node) &&
          ts.isIdentifier(node.name)
        ) {
          const rep = renameMap.get(node.name.text);
          if (rep) edits.push([node.name.getStart(source), node.name.end, rep]);
        } else if (
          ts.isShorthandPropertyAssignment(node) &&
          ts.isIdentifier(node.name)
        ) {
          const rep = renameMap.get(node.name.text);
          if (rep) {
            edits.push([
              node.name.getStart(source),
              node.name.end,
              `${rep}:${node.name.text}`,
            ]);
          }
        } else if (
          ts.isBindingElement(node) &&
          !node.dotDotDotToken &&
          ts.isObjectBindingPattern(node.parent)
        ) {
          if (node.propertyName && ts.isIdentifier(node.propertyName)) {
            const rep = renameMap.get(node.propertyName.text);
            if (rep) {
              edits.push([
                node.propertyName.getStart(source),
                node.propertyName.end,
                rep,
              ]);
            }
          } else if (!node.propertyName && ts.isIdentifier(node.name)) {
            const rep = renameMap.get(node.name.text);
            if (rep) {
              edits.push([
                node.name.getStart(source),
                node.name.end,
                `${rep}:${node.name.text}`,
              ]);
            }
          }
        } else if (
          (ts.isMethodDeclaration(node) ||
            ts.isGetAccessorDeclaration(node) ||
            ts.isSetAccessorDeclaration(node) ||
            ts.isPropertyDeclaration(node)) &&
          ts.isIdentifier(node.name)
        ) {
          const rep = renameMap.get(node.name.text);
          if (rep) edits.push([node.name.getStart(source), node.name.end, rep]);
        }
        ts.forEachChild(node, rewrite);
      };
      rewrite(source);
      if (edits.length === 0) continue;
      edits.sort((a, b) => b[0] - a[0]);
      let code = chunk.code;
      for (const [start, end, replacement] of edits) {
        code = `${code.slice(0, start)}${replacement}${code.slice(end)}`;
      }
      chunk.code = code;
    }
  },
};

const runtimeConfig: UserConfig = {
  ...runtime,
  clean: TSDOWN_STAGE !== "runtime",
  plugins: [
    inlineErrorCodes,
    preservePublicClassNames,
    mangleInternalProperties,
  ],
};

const dtsConfig: UserConfig = {
  ...runtime,
  clean: TSDOWN_STAGE === "dts",
  minify: false,
  sourcemap: false,
  outputOptions: { keepNames: false },
  dts: { emitDtsOnly: true },
  plugins: [declarationExportKinds],
};

export default defineConfig(
  TSDOWN_STAGE === "runtime"
    ? [runtimeConfig]
    : TSDOWN_STAGE === "dts"
      ? [dtsConfig]
      : [runtimeConfig, dtsConfig]
);
