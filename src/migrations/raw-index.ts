/**
 * Raw indexes: an index written in a database's own language
 * (`Model.rawIndex`), for what the index declaration cannot say.
 *
 * A template is held as written. `{name}` and `{table}` are the index and its
 * table; any other `{identifier}` is a scalar field of the model, and the
 * fields a template names, in the order they first appear, are the index's
 * `columns`: rendering puts the i-th of them where the i-th field stands, so a
 * snapshot needs no field-to-column map. Its identity is `rawIndexHash` of the
 * text; the database holds the rendered text and a marker beside it (the
 * columns, the name, the hash) that introspection reads back, since no catalog
 * can say which text a statement was rendered from.
 */

import type { Dialect } from "../drivers/types";
import { MigrationError, VibORMErrorCode } from "../errors";
import type {
  RawIndexAlternative,
  RawIndexEntry,
  RawIndexTemplates,
} from "../schema/model";
import { isRecord, isString } from "../validation/value-guards";
import { canonicalizeJsonText } from "./canonical-json";
import {
  domainHash,
  HASH_DOMAIN,
  isSha256,
  type Sha256,
  utf8Bytes,
} from "./identity";
import type { IndexDef } from "./types";

/**
 * The template a dialect reads, by its key in `.rawIndex()`. Snowflake has
 * none: VibORM writes no DDL there. Every other dialect is stated, checked by
 * the type alone: one added to `Dialect` does not compile until it is here.
 */
export const RAW_INDEX_TEMPLATE_KEY: Readonly<
  Partial<Record<Dialect, keyof RawIndexTemplates>>
> = {
  postgresql: "pg",
  mysql: "mysql",
  sqlite: "sqlite",
  surrealql: "surrealdb",
} satisfies Record<
  Exclude<Dialect, "snowflake" | "bigquery" | "clickhouse">,
  keyof RawIndexTemplates
>;

/** What a SQL database's catalog comment starts with when VibORM wrote it. */
export const RAW_INDEX_MARKER_PREFIX = "viborm:raw:";

const PLACEHOLDER = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const RESERVED_PLACEHOLDERS: ReadonlySet<string> = new Set(["name", "table"]);
const SQL_HEADER =
  /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\s+\{name\}\s+ON\s+\{table\}/i;
const SURREAL_HEADER =
  /^\s*DEFINE\s+INDEX\s+\{name\}\s+ON\s+(?:TABLE\s+)?\{table\}/i;
const SQL_USING_AM =
  /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?\{name\}\s+ON\s+\{table\}\s+USING\s+(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))/i;
const EXTENSION_REQ =
  /^([A-Za-z_][A-Za-z0-9_-]*)(?:\s*>=\s*([0-9]+(?:\.[0-9]+)*))?$/;
const EXTENSION_PROFILE_ENTRY =
  /^([A-Za-z_][A-Za-z0-9_-]*)(?:@([0-9]+(?:\.[0-9]+)*))?$/;
/** A word read after the text: it ends the only statement unless a `;` or an open comment came first. */
const END = "VIBORM_END";

/** A declared PostgreSQL extension requirement (name and optional minimum version). */
export interface ExtensionRequirement {
  readonly name: string;
  readonly minVersion?: string | undefined;
}

/** Parse `"tin"` or `"vector >= 0.8.0"` into a normalized requirement. */
export function parseExtensionRequirement(
  spec: string,
  context = "Extension requirement"
): ExtensionRequirement {
  const trimmed = spec.trim();
  const match = EXTENSION_REQ.exec(trimmed);
  if (!match) {
    throw new MigrationError(
      `${context} "${spec}" is invalid; expected "<name>" or "<name> >= <version>".`,
      VibORMErrorCode.INVALID_INPUT,
      { meta: { extension: spec } }
    );
  }
  const name = match[1]!;
  const minVersion = match[2];
  return minVersion === undefined ? { name } : { name, minVersion };
}

/** Normalize an extension requirement back to its canonical string spelling. */
export function formatExtensionRequirement(req: ExtensionRequirement): string {
  return req.minVersion === undefined
    ? req.name
    : `${req.name} >= ${req.minVersion}`;
}

const VERSION_PARTS_RE = /^([0-9]+(?:\.[0-9]+)*)(?:-([A-Za-z0-9._-]+))?/;

/** Compare dotted numeric version strings with optional pre-release suffixes (e.g. "0.8.1-rc1" < "0.8.1"). */
export function compareExtensionVersions(
  installed: string,
  required: string
): number {
  const parse = (value: string): { nums: number[]; pre: string } => {
    const match = VERSION_PARTS_RE.exec(value.trim());
    return match
      ? {
          nums: match[1]!.split(".").map((n) => Number(n)),
          pre: match[2] ?? "",
        }
      : { nums: [], pre: "" };
  };
  const a = parse(installed);
  const b = parse(required);
  const len = Math.max(a.nums.length, b.nums.length);
  for (let i = 0; i < len; i++) {
    const av = a.nums[i] ?? 0;
    const bv = b.nums[i] ?? 0;
    if (av !== bv) return av < bv ? -1 : 1;
  }
  if (a.pre === b.pre) return 0;
  if (a.pre === "") return 1;
  if (b.pre === "") return -1;
  return a.pre < b.pre ? -1 : 1;
}

/** Whether `installed` (name → version, or `"*"` for unversioned profile) satisfies `req`. */
export function isExtensionSatisfied(
  req: ExtensionRequirement,
  installed: ReadonlyMap<string, string>
): boolean {
  const version = installed.get(req.name);
  if (version === undefined) return false;
  if (req.minVersion === undefined || version === "*") return true;
  return compareExtensionVersions(version, req.minVersion) >= 0;
}

/**
 * Parse an explicit offline `extensions` profile (e.g. `["tin", "vector@0.8.0"]`)
 * into the same `name -> version` map used by live `push()`.
 */
export function parseExtensionProfile(
  entries: readonly string[]
): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  for (const raw of entries) {
    const trimmed = raw.trim();
    const match = EXTENSION_PROFILE_ENTRY.exec(trimmed);
    if (!match) {
      throw new MigrationError(
        `Invalid extension profile entry "${raw}"; expected "<name>" or "<name>@<version>".`,
        VibORMErrorCode.INVALID_INPUT,
        { meta: { extension: raw } }
      );
    }
    const name = match[1]!;
    const version = match[2] ?? "*";
    if (map.has(name)) {
      throw new MigrationError(
        `Extension profile repeats "${name}".`,
        VibORMErrorCode.INVALID_INPUT,
        { meta: { extension: name } }
      );
    }
    map.set(name, version);
  }
  return map;
}

/** Extract the PostgreSQL index access method from `CREATE [UNIQUE] INDEX {name} ON {table} USING <am>`. */
export function extractRawIndexAccessMethod(
  template: string
): string | undefined {
  const match = SQL_USING_AM.exec(template);
  if (!match) return undefined;
  return (match[1] ?? match[2])?.toLowerCase();
}

/** The fields a template names, each once, in the order they first appear. */
export function rawIndexFields(template: string): string[] {
  const fields: string[] = [];
  for (const [, name] of template.matchAll(PLACEHOLDER)) {
    if (!(RESERVED_PLACEHOLDERS.has(name!) || fields.includes(name!)))
      fields.push(name!);
  }
  return fields;
}

export function rawIndexHash(template: string): Sha256 {
  return domainHash(HASH_DOMAIN.rawIndex, utf8Bytes(template));
}

/**
 * One model's raw index as the serializer records it for `dialect`: its header
 * read, each field it names resolved to its column. `columnOf` answers a
 * scalar field's column, or undefined for anything else.
 */
export function declaredRawIndex(
  model: string,
  name: string,
  template: string,
  dialect: Dialect,
  columnOf: (field: string) => string | undefined
): IndexDef {
  if (name === "")
    throw new MigrationError(
      `Raw index of "${model}" needs a name.`,
      VibORMErrorCode.INVALID_INPUT,
      { meta: { model } }
    );
  const header = dialect === "surrealql" ? SURREAL_HEADER : SQL_HEADER;
  if (!header.test(template))
    throw new MigrationError(
      `Raw index "${model}.${name}" must start with ${dialect === "surrealql" ? "DEFINE INDEX {name} ON [TABLE] {table}" : "CREATE [UNIQUE] INDEX {name} ON {table}"}.`,
      VibORMErrorCode.INVALID_INPUT,
      { meta: { model, indexName: name } }
    );
  const fields = rawIndexFields(template);
  if (fields.length === 0)
    throw new MigrationError(
      `Raw index "${model}.${name}" names no field ({field}).`,
      VibORMErrorCode.INVALID_INPUT,
      { meta: { model, indexName: name } }
    );
  const columns = fields.map((field) => {
    const column = columnOf(field);
    if (column === undefined)
      throw new MigrationError(
        `Raw index "${model}.${name}" names {${field}}, which is not a scalar field of "${model}".`,
        VibORMErrorCode.INVALID_INPUT,
        { meta: { model, indexName: name, field } }
      );
    return column;
  });
  return {
    name,
    columns,
    unique: false,
    raw: { hash: rawIndexHash(template), template },
  };
}

/** Normalize an alternative's `requires` list and validate every spec. */
function normalizeAlternativeRequires(
  model: string,
  name: string,
  requires: RawIndexAlternative["requires"]
): readonly ExtensionRequirement[] {
  if (requires === undefined) return [];
  const specs = Array.isArray(requires) ? requires : [requires];
  return specs.map((spec) =>
    parseExtensionRequirement(spec, `Raw index "${model}.${name}" requirement`)
  );
}

/**
 * Resolve a raw index entry (either a single template string or an ordered list
 * of extension-conditioned alternatives) to its concrete `IndexDef`.
 */
export function resolveRawIndexTemplate(
  model: string,
  name: string,
  entry: RawIndexEntry,
  dialect: Dialect,
  columnOf: (field: string) => string | undefined,
  installedExtensions?: ReadonlyMap<string, string>
): IndexDef {
  if (typeof entry === "string") {
    return declaredRawIndex(model, name, entry, dialect, columnOf);
  }
  if (!Array.isArray(entry) || entry.length === 0) {
    throw new MigrationError(
      `Raw index "${model}.${name}" alternatives must be a non-empty array.`,
      VibORMErrorCode.INVALID_INPUT,
      { meta: { model, indexName: name } }
    );
  }
  // Validate every alternative eagerly so an unpicked fallback cannot stay broken.
  const validated = entry.map((alt) => {
    const reqs = normalizeAlternativeRequires(model, name, alt.requires);
    const indexDef = declaredRawIndex(model, name, alt.text, dialect, columnOf);
    return { reqs, indexDef };
  });
  if (installedExtensions === undefined) {
    throw new MigrationError(
      `Raw index "${model}.${name}" uses extension-conditioned alternatives, which cannot be resolved offline without an explicit extensions profile (pass generate({ extensions: [...] })).`,
      VibORMErrorCode.INVALID_INPUT,
      { meta: { model, indexName: name } }
    );
  }
  for (const candidate of validated) {
    if (
      candidate.reqs.every((req) =>
        isExtensionSatisfied(req, installedExtensions)
      )
    ) {
      if (candidate.reqs.length === 0) return candidate.indexDef;
      return {
        ...candidate.indexDef,
        raw: {
          ...candidate.indexDef.raw!,
          requires: candidate.reqs.map(formatExtensionRequirement),
        },
      };
    }
  }
  const missing = [
    ...new Set(
      validated.flatMap((candidate) =>
        candidate.reqs
          .filter((req) => !isExtensionSatisfied(req, installedExtensions))
          .map(formatExtensionRequirement)
      )
    ),
  ];
  throw new MigrationError(
    `Raw index "${model}.${name}" has no matching alternative; missing required extension(s): ${missing.join(", ")}.`,
    VibORMErrorCode.MIGRATION_INVALID_STATE,
    { meta: { model, indexName: name, extensions: missing } }
  );
}

/** How a driver spells the parts a template leaves to it. */
export interface RawIndexSpelling {
  readonly name: string;
  readonly table: string;
  readonly column: (column: string) => string;
}

/** The statement a raw index's template renders to, its marker not included. */
export function renderRawIndex(
  index: IndexDef,
  spelling: RawIndexSpelling
): string {
  const template = index.raw?.template;
  if (template === undefined)
    throw new MigrationError(
      `Raw index "${index.name}" undeclared in schema; declare via .rawIndex() or drop first.`,
      VibORMErrorCode.MIGRATION_INVALID_STATE,
      { meta: { indexName: index.name } }
    );
  const fields = rawIndexFields(template);
  return template.replace(PLACEHOLDER, (_, placeholder: string) => {
    if (placeholder === "name") return spelling.name;
    if (placeholder === "table") return spelling.table;
    return spelling.column(index.columns[fields.indexOf(placeholder)]!);
  });
}

export function refuseRawIndexStatement(
  index: IndexDef,
  rendered: string,
  read: (text: string) => readonly (readonly string[])[],
  refused: readonly string[]
): void {
  const statements = read(`${rendered}\n${END}`);
  if (statements.length !== 1 || statements[0]!.at(-1)?.toUpperCase() !== END)
    throw new MigrationError(
      `Raw index "${index.name}" must be one statement with no semicolon or open comment.`,
      VibORMErrorCode.FEATURE_NOT_SUPPORTED,
      { meta: { indexName: index.name } }
    );
  const word = refused.find((candidate) => statements[0]!.includes(candidate));
  if (word !== undefined)
    throw new MigrationError(
      `Raw index "${index.name}" says ${word}; remove it from the template.`,
      VibORMErrorCode.FEATURE_NOT_SUPPORTED,
      { meta: { indexName: index.name } }
    );
}

/**
 * What a database holds beside a raw index: canonical JSON of its columns,
 * name and hash, which is exactly the projection `fingerprintSnapshot` hashes.
 */
export function rawIndexMarker(index: IndexDef): string {
  return canonicalizeJsonText({
    columns: index.columns,
    name: index.name,
    raw: index.raw!.hash,
  });
}

/**
 * A raw index from the marker beside index `name`, or undefined when the text
 * is not one VibORM wrote for that index (an index renamed by hand keeps a
 * marker naming its old name, and is no longer the declared one).
 */
export function readRawIndexMarker(
  text: string,
  name: string
): IndexDef | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  const keys = Object.keys(value).sort();
  if (keys.join() !== "columns,name,raw") return undefined;
  const { columns, raw } = value;
  if (
    value.name !== name ||
    !isSha256(raw) ||
    !Array.isArray(columns) ||
    columns.length === 0 ||
    !columns.every((column) => isString(column) && column !== "")
  )
    return undefined;
  return {
    name,
    columns: [...columns],
    unique: false,
    raw: { hash: raw },
  };
}
