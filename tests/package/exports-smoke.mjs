import { execFileSync } from "node:child_process";
import {
  accessSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const NODE_PROTOCOL_PATTERN = /^node:/;
const repositoryRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../.."
);
const packageJson = JSON.parse(
  readFileSync(join(repositoryRoot, "package.json"), "utf8")
);
const typeConsumerImports = [];
const runtimeExports = new Map();
const nodeBuiltins = new Set(
  builtinModules.flatMap((specifier) => [
    specifier,
    specifier.replace(NODE_PROTOCOL_PATTERN, ""),
  ])
);
const staticModuleSpecifier =
  /\b(?:import|export)\s*(?:[^"'`;]*?\bfrom\s*)?["']([^"']+)["']/g;

if (Object.hasOwn(packageJson.exports, "./internal/benchmark-operation")) {
  throw new Error(
    "The internal benchmark operation friend must not be exported"
  );
}

let exportIndex = 0;
for (const [exportName, target] of Object.entries(packageJson.exports)) {
  if (exportName === "./package.json") {
    if (target !== "./package.json") {
      throw new Error(
        `Export ./package.json must point to "./package.json", got ${JSON.stringify(target)}`
      );
    }
    accessSync(resolve(repositoryRoot, target));
    continue;
  }
  if (!(target && typeof target === "object")) {
    throw new Error(
      `Export ${exportName} must declare import and types targets`
    );
  }
  const runtimeTarget = target.import;
  const typesTarget = target.types;
  if (typeof runtimeTarget !== "string" || typeof typesTarget !== "string") {
    throw new Error(
      `Export ${exportName} must declare string import and types targets`
    );
  }

  const runtimeFile = resolve(repositoryRoot, runtimeTarget);
  const typesFile = resolve(repositoryRoot, typesTarget);
  accessSync(runtimeFile);
  accessSync(typesFile);
  runtimeExports.set(exportName, await import(pathToFileURL(runtimeFile).href));

  typeConsumerImports.push(
    `import * as export${exportIndex} from ${JSON.stringify(runtimeFile)};`,
    `void export${exportIndex};`
  );
  exportIndex += 1;
}

/**
 * Follow only the relative ESM chunks the package build emitted. External
 * dependencies stop the walk; a Node builtin may never occur anywhere in the
 * root/schema/D1 graph that a Worker application loads.
 */
function assertWorkerSafeBuiltGraph(exportNames) {
  const pending = exportNames.map((exportName) => ({
    exportName,
    file: resolve(repositoryRoot, packageJson.exports[exportName].import),
  }));
  const visited = new Set();

  while (pending.length > 0) {
    const entry = pending.pop();
    if (!entry || visited.has(entry.file)) continue;
    visited.add(entry.file);

    const source = readFileSync(entry.file, "utf8");
    staticModuleSpecifier.lastIndex = 0;
    for (const match of source.matchAll(staticModuleSpecifier)) {
      const specifier = match[1];
      if (!specifier) continue;
      if (specifier.startsWith("node:") || nodeBuiltins.has(specifier)) {
        throw new Error(
          `Export ${entry.exportName} reaches Node builtin ${specifier} through ${entry.file}`
        );
      }
      if (!specifier.startsWith(".")) continue;

      const dependency = resolve(dirname(entry.file), specifier);
      if (!dependency.endsWith(".mjs")) continue;
      accessSync(dependency);
      pending.push({ exportName: entry.exportName, file: dependency });
    }
  }
}

// `viborm/permissions` governs a Worker's client too: its graph is held to the same rule.
assertWorkerSafeBuiltGraph([
  ".",
  "./schema",
  "./guards",
  "./d1",
  "./bigquery",
  "./clickhouse",
  "./migrations/bigquery",
  "./migrations/clickhouse",
  "./durable-object",
  "./permissions",
  "./on",
  "./ordering",
  "./better-auth",
  "./program",
  "./program/run",
  "./program/store",
]);

function requireRuntimeFunction(exportName, member) {
  const namespace = runtimeExports.get(exportName);
  if (typeof namespace?.[member] !== "function") {
    throw new Error(
      `Export ${exportName} must provide runtime function ${member}`
    );
  }
}

function requireRuntimeAbsence(exportName, member) {
  const namespace = runtimeExports.get(exportName);
  if (namespace && member in namespace) {
    throw new Error(`Export ${exportName} must not provide ${member}`);
  }
}

requireRuntimeFunction(".", "extension");
requireRuntimeFunction("./program", "define");
requireRuntimeFunction("./program", "checkPrograms");
requireRuntimeFunction("./program", "store");
requireRuntimeAbsence("./program", "isProgramError");
requireRuntimeFunction("./program/run", "run");
requireRuntimeFunction("./program/run", "runMany");
requireRuntimeFunction("./program/run", "isProgramError");
requireRuntimeFunction("./program/store", "stored");
requireRuntimeFunction("./program/store", "programCache");
if (
  runtimeExports.get("./program/store")?.PROGRAM_STORE_TABLE !==
  "_viborm_programs"
) {
  throw new Error(
    "Export ./program/store must publish PROGRAM_STORE_TABLE === '_viborm_programs'"
  );
}
// Built-dist cross-entry identity: *Send from ./program/run is auto-detected by
// stored() from ./program/store, and ProgramError crosses both entries cleanly.
{
  const { pgSend, isProgramError } = runtimeExports.get("./program/run");
  const { stored } = runtimeExports.get("./program/store");
  const runner = stored(
    pgSend({
      async connect() {
        return {
          async query() {
            return { rows: [] };
          },
          on() {
            /* noop */
          },
          off() {
            /* noop */
          },
          release() {
            /* noop */
          },
        };
      },
    })
  );
  let caught;
  try {
    await runner.exec("missing");
  } catch (error) {
    caught = error;
  }
  if (!isProgramError(caught) || caught.code !== "PLAN_NOT_FOUND") {
    throw new Error(
      `Built cross-entry identity failed: expected PLAN_NOT_FOUND ProgramError across ./program/store and ./program/run, got ${String(caught)}`
    );
  }
}
requireRuntimeAbsence(".", "defineExtension");
for (const member of [
  "getOperationPayloadSchema",
  "renderOperationResultType",
  "renderSchemaType",
  "validateOperationPayload",
]) {
  requireRuntimeFunction(".", member);
  requireRuntimeFunction("./client", member);
}
// The decimal value type is the package's own class now, so there is no
// installed package to compare it against: what the built entry must publish is
// a CONSTRUCTOR whose instances belong to it.
const packagedDecimal = runtimeExports.get(".")?.Decimal;
if (typeof packagedDecimal !== "function") {
  throw new Error("Export . must publish the Decimal constructor");
}
if (!(new packagedDecimal("1.2") instanceof packagedDecimal)) {
  throw new Error(
    "Export . must construct values belonging to the published Decimal family"
  );
}
if (new packagedDecimal("1.20").toString() !== "1.2") {
  throw new Error(
    "The published Decimal must carry the canonical spelling its codec keys on"
  );
}
requireRuntimeAbsence(".", "defaultOmit");
requireRuntimeAbsence(".", "instrumentation");
requireRuntimeAbsence(".", "softDelete");
requireRuntimeAbsence(".", "permissions");
requireRuntimeAbsence(".", "readBenchmarkOperation");
// The approximate-number scalar, on the BUILT builder. The source barrel pins
// the whole key set; this pins that bundling publishes the surviving factory
// and publishes no retired one.
const schemaBuilder = runtimeExports.get("./schema")?.s;
if (typeof schemaBuilder?.number !== "function") {
  throw new Error("Export ./schema must provide the s.number() scalar factory");
}
if (schemaBuilder && "float" in schemaBuilder) {
  throw new Error("Export ./schema must not provide a retired s.float()");
}

// The adapter namespace fact, on the BUILT adapters subpath: one spelling, the
// PostgreSQL default bound, MySQL deliberately unbound, SQLite without the
// member at all.
const packagedAdapters = runtimeExports.get("./adapters");
if (packagedAdapters?.postgresAdapter?.namespace !== "public") {
  throw new Error(
    "Export ./adapters must publish a postgresAdapter bound to the public schema"
  );
}
if (packagedAdapters.mysqlAdapter?.namespace !== undefined) {
  throw new Error("Export ./adapters must publish an unbound mysqlAdapter");
}
if ("namespace" in packagedAdapters.sqliteAdapter) {
  throw new Error(
    "Export ./adapters must publish a sqliteAdapter with no namespace"
  );
}
if (new packagedAdapters.PostgresAdapter("alpha").namespace !== "alpha") {
  throw new Error(
    "Export ./adapters must publish a PostgresAdapter that selects its schema"
  );
}
if (new packagedAdapters.MySQLAdapter("alpha").namespace !== "alpha") {
  throw new Error(
    "Export ./adapters must publish a MySQLAdapter that selects its database"
  );
}
for (const alias of ["databaseNamespace", "databaseSchema", "keyspace"]) {
  if (alias in packagedAdapters.postgresAdapter) {
    throw new Error(`Export ./adapters must not publish the alias ${alias}`);
  }
}

// The persistent-table renderer, on the BUILT bundle: an optional alias is the
// published signature, so both forms must survive bundling.
const packagedTableRenders = [
  [
    packagedAdapters.postgresAdapter.identifiers.table("users"),
    '"public"."users"',
  ],
  [
    packagedAdapters.postgresAdapter.identifiers.table("users", "t0"),
    '"public"."users" AS "t0"',
  ],
  [packagedAdapters.mysqlAdapter.identifiers.table("users"), "`users`"],
  [
    new packagedAdapters.MySQLAdapter("alpha").identifiers.table("users", "t0"),
    "`alpha`.`users` AS `t0`",
  ],
  [packagedAdapters.sqliteAdapter.identifiers.table("users"), '"users"'],
];
for (const [fragment, expected] of packagedTableRenders) {
  if (fragment.toStatement() !== expected) {
    throw new Error(
      `Export ./adapters must render ${expected}, got ${fragment.toStatement()}`
    );
  }
}

// The two driver-installed facts, on the BUILT bundles: the bundler must not
// re-declare either member as a class field, which would silently replace the
// installed property with `undefined`.
const packagedPgDriver = new (runtimeExports.get("./pg").PgDriver)({
  namespace: "alpha",
});
if (packagedPgDriver.adapter.namespace !== "alpha") {
  throw new Error(
    "Export ./pg must build a driver whose adapter carries the selected schema"
  );
}
if (Reflect.set(packagedPgDriver, "adapter", {})) {
  throw new Error("Export ./pg must build a non-writable adapter reference");
}
const packagedMySQL2Driver = new (runtimeExports.get("./mysql2").MySQL2Driver)({
  namespace: "alpha",
  migrationNamespaceAttestation: "non-redirecting",
});
if (packagedMySQL2Driver.migrationNamespaceAttestation !== "non-redirecting") {
  throw new Error(
    "Export ./mysql2 must build a driver carrying its transport assertion"
  );
}
if (
  Reflect.set(packagedMySQL2Driver, "migrationNamespaceAttestation", undefined)
) {
  throw new Error(
    "Export ./mysql2 must build a non-writable transport assertion"
  );
}

requireRuntimeAbsence("./client", "defineExtension");
requireRuntimeFunction("./client", "defaultOmit");
// The migration context is internal. Its raw, lock, tracking and statement
// methods would be a public route around the one estate gate and the one
// live-capability admission decision, so the bundled surface must not carry it.
requireRuntimeFunction("./migrations", "createMigrationClient");
requireRuntimeFunction("./migrations/storage/fs", "createFsStorageWriter");
requireRuntimeFunction(
  "./migrations/storage/durable-object",
  "createDurableObjectStorageWriter"
);
requireRuntimeFunction("./migrations/storage/r2", "createR2StorageWriter");
requireRuntimeFunction("./migrations", "lenientResolver");
requireRuntimeFunction("./migrations", "auditStorage");
for (const operation of [
  "generate",
  "checkEstate",
  "apply",
  "push",
  "previewPush",
  "status",
  "verify",
  "log",
  "down",
  "baseline",
  "resolve",
  "reset",
]) {
  requireRuntimeAbsence("./migrations", operation);
}
requireRuntimeAbsence("./migrations", "MigrationContext");
requireRuntimeAbsence("./migrations", "squash");
requireRuntimeAbsence("./migrations", "journal");
requireRuntimeAbsence("./migrations", "parseStatements");
requireRuntimeAbsence("./migrations", "createFsStorageDriver");
requireRuntimeAbsence("./migrations", "storageDriver");
requireRuntimeAbsence("./migrations", "pending");
requireRuntimeAbsence("./migrations", "MigrationStorageDriver");
requireRuntimeAbsence("./migrations", "diff");
requireRuntimeFunction("./cache", "cache");
requireRuntimeFunction("./instrumentation", "instrumentation");
// Permissions exports one runtime entry. Domain conventions belong to application policies.
requireRuntimeFunction("./permissions", "permissions");
if (Object.hasOwn(packageJson.exports, "./rbac")) {
  throw new Error("The pre-release rbac entry must not remain an alias");
}
requireRuntimeAbsence("./permissions", "rbac");
requireRuntimeAbsence(".", "rbac");
requireRuntimeAbsence(".", "permissions");
for (const removed of [
  "everyone",
  "grant",
  "keyLimit",
  "member",
  "notBanned",
  "owner",
  "role",
  "session",
  "team",
  "up",
]) {
  requireRuntimeAbsence("./permissions", removed);
  requireRuntimeAbsence(".", removed);
}
for (const internal of [
  "compilePolicy",
  "verbsOf",
  "DEFAULT_MODE",
  "actorPaths",
  "refuse",
  "FALSE",
  "actor",
]) {
  requireRuntimeAbsence("./permissions", internal);
}
// It raises the library's own errors from the root's shared chunks: a
// refusal is an instance of the class `viborm` exports, not of a copy.
let permissionsRefusal;
try {
  runtimeExports
    .get("./permissions")
    .permissions({
      actor: runtimeExports.get("./validation").v.object({}),
      models: { missing: {} },
    })
    .compile({});
} catch (error) {
  permissionsRefusal = error;
}
if (
  !(
    permissionsRefusal instanceof
    runtimeExports.get(".").ClientInitializationError
  )
) {
  throw new Error(
    `Export ./permissions must raise the root's ClientInitializationError for a policy naming no schema model, got ${permissionsRefusal?.constructor?.name ?? "no refusal"}`
  );
}
requireRuntimeFunction("./on", "on");
requireRuntimeFunction("./better-auth", "vibormAdapter");
requireRuntimeFunction("./better-auth", "renderVibormSchema");
requireRuntimeFunction("./ordering/keys", "keyBetween");
// `viborm/ordering/keys` is the key grammar alone, safe in a browser bundle:
// its whole built graph is a few kilobytes, so it reaches no client module.
{
  const pending = [
    resolve(repositoryRoot, packageJson.exports["./ordering/keys"].import),
  ];
  const visited = new Set();
  let bytes = 0;
  while (pending.length > 0) {
    const file = pending.pop();
    if (visited.has(file)) continue;
    visited.add(file);
    const source = readFileSync(file, "utf8");
    bytes += source.length;
    for (const [, specifier] of source.matchAll(staticModuleSpecifier)) {
      if (!specifier.startsWith(".")) {
        throw new Error(`Export ./ordering/keys imports ${specifier}`);
      }
      pending.push(resolve(dirname(file), specifier));
    }
  }
  if (bytes > 8000) {
    throw new Error(
      `Export ./ordering/keys loads ${bytes} bytes over ${visited.size} files: it reaches more than the key grammar`
    );
  }
}
requireRuntimeFunction("./soft-delete", "softDelete");
// `viborm/soft-delete` is built from public capabilities only, and raises the
// library's own error (a marker that is not a nullable DateTime) from the
// root's shared chunks: an instance of the class `viborm` exports.
let softDeleteRefusal;
try {
  const { s } = runtimeExports.get(".");
  const model = s.model({ id: s.string().id(), deletedAt: s.string() });
  // The marker is checked when the extension is applied, before any call.
  runtimeExports
    .get("./sqlite3")
    .createClient({ schema: { model }, dataDir: ":memory:" })
    .$extends(
      runtimeExports
        .get("./soft-delete")
        .softDelete({ models: { model: { deletedAt: "deletedAt" } } })
    );
} catch (error) {
  softDeleteRefusal = error;
}
if (
  !(
    softDeleteRefusal instanceof
    runtimeExports.get(".").ClientInitializationError
  )
) {
  throw new Error(
    `Export ./soft-delete must raise the root's ClientInitializationError for a string marker, got ${softDeleteRefusal?.constructor?.name ?? "no refusal"}: ${softDeleteRefusal?.message}`
  );
}
requireRuntimeFunction("./guards", "guards");
requireRuntimeFunction("./guards", "slowQueries");
requireRuntimeFunction("./postgres/stream", "stream");
requireRuntimeFunction("./postgres/stream", "streamBatches");

const adaptersRuntimeFile = resolve(
  repositoryRoot,
  packageJson.exports["./adapters"].import
);
const rootRuntimeFile = resolve(
  repositoryRoot,
  packageJson.exports["."].import
);
const schemaRuntimeFile = resolve(
  repositoryRoot,
  packageJson.exports["./schema"].import
);
const clientRuntimeFile = resolve(
  repositoryRoot,
  packageJson.exports["./client"].import
);
const betterAuthRuntimeFile = resolve(
  repositoryRoot,
  packageJson.exports["./better-auth"].import
);
typeConsumerImports.push(
  `import type { DatabaseAdapter as PackagedDatabaseAdapter } from ${JSON.stringify(adaptersRuntimeFile)};`,
  `import { Decimal as PackagedDecimal } from ${JSON.stringify(rootRuntimeFile)};`,
  `import type { GeoPoint as SchemaGeoPoint } from ${JSON.stringify(schemaRuntimeFile)};`,
  `import { extension as rootExtension, methods as rootMethods, statement as rootStatement, unit as rootUnit, type AnyFacts as RootAnyFacts, type AnyTarget as RootAnyTarget, type Extension as RootExtension, type ExtendedClient as RootExtendedClient, type UnitContext as RootUnitContext, type UnitOutcome as RootUnitOutcome, type VibORMClient as RootVibORMClient } from ${JSON.stringify(rootRuntimeFile)};`,
  `import type { ExtendedClient as ClientSubpathExtendedClient, OperationPayloadSchema as ClientOperationPayloadSchema, ValidatedOperationPayload as ClientValidatedOperationPayload } from ${JSON.stringify(clientRuntimeFile)};`,
  `import { renderVibormSchema as packagedRenderVibormSchema, vibormAdapter as packagedVibormAdapter, type VibormAdapterConfig as PackagedVibormAdapterConfig } from ${JSON.stringify(betterAuthRuntimeFile)};`,
  'const packagedDecimalValue: PackagedDecimal = new PackagedDecimal("1.2").plus("1");',
  "const packagedGeoPoint: SchemaGeoPoint = { longitude: 2, latitude: 48 };",
  "type ExtensionSmokeConfig = { schema: Record<never, never>; driver: never };",
  "declare const extensionSmokeBase: RootVibORMClient<ExtensionSmokeConfig>;",
  'const extensionSmokeDefinition = rootExtension("package-type-smoke", rootMethods(() => ({ $packageTypeSmoke: () => 1 as const })));',
  "const extensionSmokeValue: RootExtension<RootAnyTarget, RootAnyFacts> = extensionSmokeDefinition;",
  "type RootExtendedClientSmoke = RootExtendedClient<typeof extensionSmokeBase, readonly [typeof extensionSmokeDefinition]>;",
  "type ClientSubpathExtendedClientSmoke = ClientSubpathExtendedClient<typeof extensionSmokeBase, readonly [typeof extensionSmokeDefinition]>;",
  'type ClientOperationPayloadSchemaSmoke = ClientOperationPayloadSchema<"findMany", never>;',
  'type ClientValidatedPayloadSmoke = ClientValidatedOperationPayload<"findMany", never>;',
  "declare const rootExtendedClientSmoke: RootExtendedClientSmoke;",
  "declare const clientSubpathExtendedClientSmoke: ClientSubpathExtendedClientSmoke;",
  "declare const clientOperationPayloadSchemaSmoke: ClientOperationPayloadSchemaSmoke;",
  "declare const clientValidatedPayloadSmoke: ClientValidatedPayloadSmoke;",
  'const rootObserver = rootExtension("observer", rootUnit((unit: RootUnitContext, next: () => Promise<RootUnitOutcome>) => next()));',
  'const rootRewriter = rootExtension("rewriter", rootUnit((unit, next) => next(rootStatement(unit)), ["statement"], { rewrites: true }));',
  "void extensionSmokeValue;",
  "void packagedDecimalValue;",
  "void packagedGeoPoint;",
  "rootExtendedClientSmoke.$packageTypeSmoke();",
  "clientSubpathExtendedClientSmoke.$packageTypeSmoke();",
  "extensionSmokeBase.$extends(extensionSmokeDefinition).$packageTypeSmoke();",
  "void clientOperationPayloadSchemaSmoke;",
  "void clientValidatedPayloadSmoke;",
  "void extensionSmokeBase.$extends(rootObserver).$extends(rootRewriter);",
  "declare const packagedAdapter: PackagedDatabaseAdapter;",
  "const packagedNamespace: string | undefined = packagedAdapter.namespace;",
  "const packagedTable: (tableName: string, alias?: string) => unknown = packagedAdapter.identifiers.table;",
  "void packagedNamespace;",
  "void packagedTable;",
  "const packagedBetterAuthConfig: PackagedVibormAdapterConfig = { namedStatements: true };",
  "void packagedVibormAdapter(extensionSmokeBase, packagedBetterAuthConfig);",
  "void packagedRenderVibormSchema;"
);

for (const binTarget of Object.values(packageJson.bin ?? {})) {
  if (typeof binTarget !== "string") {
    throw new Error("Every package bin target must be a string");
  }
  accessSync(resolve(repositoryRoot, binTarget));
}

const consumerRoot = mkdtempSync(join(tmpdir(), "viborm-exports-"));
try {
  const consumerFile = join(consumerRoot, "consumer.ts");
  writeFileSync(consumerFile, `${typeConsumerImports.join("\n")}\n`);
  execFileSync(
    // By path, not `.bin/tsc`: two TypeScripts are installed and that link is
    // whichever won pnpm's bin collision - today the native 7.0.2, which
    // refuses files on the command line beside a tsconfig (TS5112).
    join(repositoryRoot, "node_modules", "typescript", "bin", "tsc"),
    [
      "--noEmit",
      "--strict",
      "--skipLibCheck",
      "--target",
      "es2022",
      "--module",
      "esnext",
      "--moduleResolution",
      "bundler",
      consumerFile,
    ],
    { cwd: repositoryRoot, stdio: "pipe" }
  );
} finally {
  rmSync(consumerRoot, { force: true, recursive: true });
}

console.log(
  `package exports: ${exportIndex} runtime imports and type entries passed`
);
