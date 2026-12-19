import { readOnlyModels } from "@tests/contracts/public-client/read-only-models-behavior";
import { createInMemoryPGliteDriver } from "@tests/fixtures/drivers/pglite";

readOnlyModels(createInMemoryPGliteDriver);
