/**
 * `viborm/migrations`: the migrations API with every writable dialect's migration
 * driver registered. The registration is this entry's own statement, so a
 * bundler keeps it (package.json `sideEffects`).
 */

import { registerWritableMigrationDrivers } from "./every";

registerWritableMigrationDrivers();

export * from "../index";
