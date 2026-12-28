import type {
  ProviderCapability,
  TestLayer,
  TestTier,
} from "@tests/contracts/contract";
import {
  RAPTOR3_LIVE_PROVIDER_TESTS,
  RAPTOR3_PROVIDER_TESTS,
} from "../scripts/raptor3-manifest.mjs";

export interface TestInventoryRecord {
  readonly file: string;
  readonly owningLayer: TestLayer;
  readonly tier: TestTier;
  readonly boundary: "unit" | "types" | "contract" | "provider" | "package";
  readonly requiredCapabilities: readonly ProviderCapability[];
}

const unitOwners: ReadonlyArray<{ prefix: string; layer: TestLayer }> = [
  { prefix: "tests/unit/validation/", layer: "validation" },
  { prefix: "tests/unit/scalars/", layer: "scalars" },
  {
    prefix: "tests/unit/operation-schemas/",
    layer: "operation-schemas",
  },
  { prefix: "tests/unit/relations/", layer: "relations" },
  {
    prefix: "tests/unit/schema-validation/",
    layer: "schema-validation",
  },
  { prefix: "tests/unit/schema-json/", layer: "schema-json" },
  { prefix: "tests/unit/cache/", layer: "cache" },
  { prefix: "tests/unit/guards/", layer: "client" },
  { prefix: "tests/unit/instrumentation/", layer: "instrumentation" },
  { prefix: "tests/unit/migrations/", layer: "migrations" },
  { prefix: "tests/unit/permissions/", layer: "permissions" },
  { prefix: "tests/unit/better-auth/", layer: "better-auth" },
  { prefix: "tests/unit/program/", layer: "program" },
];

const contractOwners: ReadonlyArray<{ prefix: string; layer: TestLayer }> = [
  { prefix: "tests/contracts/architecture/", layer: "query-engine" },
  { prefix: "tests/contracts/engine/", layer: "query-engine" },
  { prefix: "tests/contracts/adapters/", layer: "adapters" },
  { prefix: "tests/contracts/drivers/", layer: "drivers" },
  { prefix: "tests/contracts/extensions/", layer: "client" },
  { prefix: "tests/contracts/public-client/", layer: "client" },
];

function typeLayer(file: string): TestLayer | undefined {
  const layerName = file.split("/")[2];
  switch (layerName) {
    case "validation":
    case "scalars":
    case "operation-schemas":
    case "relations":
    case "schema-validation":
    case "schema-json":
    case "query-engine":
    case "adapters":
    case "drivers":
    case "client":
    case "cache":
    case "instrumentation":
    case "migrations":
    case "permissions":
    case "better-auth":
    case "program":
      return layerName;
    default:
      return undefined;
  }
}

const raptor3ProviderBacked: ReadonlySet<string> = new Set([
  ...RAPTOR3_PROVIDER_TESTS,
  ...RAPTOR3_LIVE_PROVIDER_TESTS,
]);

export function classifyTestFile(
  file: string
): TestInventoryRecord | undefined {
  const tier: TestTier = file.includes(".core.") ? "core" : "extended";
  const unitOwner = unitOwners.find(({ prefix }) => file.startsWith(prefix));
  if (unitOwner) {
    return {
      file,
      owningLayer: unitOwner.layer,
      tier,
      boundary: "unit",
      requiredCapabilities: [],
    };
  }

  if (file.startsWith("tests/types/")) {
    const owningLayer = typeLayer(file);
    if (!owningLayer) return undefined;
    return {
      file,
      owningLayer,
      tier,
      boundary: "types",
      requiredCapabilities: [],
    };
  }

  const contractOwner = contractOwners.find(({ prefix }) =>
    file.startsWith(prefix)
  );
  if (contractOwner) {
    return {
      file,
      owningLayer: contractOwner.layer,
      tier,
      boundary: "contract",
      requiredCapabilities: [],
    };
  }

  if (file.startsWith("tests/raptor3/")) {
    // The Raptor 3 engine's own contract tree. Which of its files need a live
    // provider is the manifest's fact, read here and by the vitest projects.
    return {
      file,
      owningLayer: "query-engine",
      tier,
      boundary: "contract",
      requiredCapabilities: raptor3ProviderBacked.has(file)
        ? ["sql-execution"]
        : [],
    };
  }

  if (file.startsWith("tests/providers/")) {
    return {
      file,
      owningLayer: "drivers",
      tier,
      boundary: "provider",
      requiredCapabilities: file.includes("/workers/")
        ? ["sql-execution", "atomic-batch"]
        : ["sql-execution"],
    };
  }

  if (file.startsWith("tests/package/")) {
    return {
      file,
      owningLayer: file.includes("otel") ? "instrumentation" : "client",
      tier,
      boundary: "package",
      requiredCapabilities: [],
    };
  }

  if (
    file.startsWith("tests/oracles/") ||
    file.startsWith("tests/oracles-docker/")
  ) {
    const owningLayer: TestLayer = file.includes("migrations")
      ? "migrations"
      : file.includes("cache")
        ? "cache"
        : file.includes("permissions")
          ? "permissions"
          : file.includes("validation")
            ? "validation"
            : file.includes("transactions") || file.includes("concurrency")
              ? "drivers"
              : file.includes("query") || file.includes("differential")
                ? "query-engine"
                : "client";
    return {
      file,
      owningLayer,
      tier,
      boundary: "provider",
      requiredCapabilities: file.includes("validation")
        ? []
        : ["sql-execution"],
    };
  }

  if (file.startsWith("tests/soak/")) {
    return {
      file,
      owningLayer: "drivers",
      tier: "extended",
      boundary: "provider",
      requiredCapabilities: ["sql-execution"],
    };
  }

  return undefined;
}
