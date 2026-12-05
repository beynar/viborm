/**
 * Public surface of every `viborm/migrations/<dialect>/runtime` entry.
 *
 * Intentionally excludes authoring, DDL generation, `generate`, `push`,
 * `reset`, `down`, `prune`, `baseline`, `reanchor`, `resolve`, resolvers,
 * storage conformance suites, and cross-dialect helpers.
 */

export { isMigrationError, MigrationError } from "../errors";
export type { ApplyV1Result as ApplyResult } from "./apply-v1";
export type { InvalidIndex } from "./catalog-runtime";
export type { MigrationLimits } from "./limits";
export {
  applyMigrations,
  createRuntimeMigrationClient,
  getMigrationLog,
  getMigrationStatus,
  type RuntimeMigrationClientOptions,
  type RuntimeMigrationLogOptions,
  type RuntimeMigrations,
  verifyMigrations,
} from "./runtime-client";
export type { StatusV1Result as StatusResult } from "./status-v1";
export type {
  MigrationStorageReader,
  MigrationStorageWriter,
  PublishResult,
} from "./storage/contract";
export { MemoryEstateStorage } from "./storage/memory";
export {
  MemoryConditionalObjectStore,
  type ObjectStoreConditionalPut,
  ObjectStoreEstateStorage,
  refuseWorkersKvWritable,
} from "./storage/object-store";
export type { MigrationTarget, SchemaSnapshot } from "./types";
export type {
  ApplyV1Options as ApplyOptions,
  LedgerEventV1,
  MigrationEstateDescriptorV1,
  MigrationStateManifestV1,
  StateSelector,
} from "./v1-types";
export type { VerifyV1Result as VerifyResult } from "./verify-v1";
