import { readOnlyModels } from "@tests/contracts/public-client/read-only-models-behavior";
import { createInMemorySQLite3Driver } from "@tests/fixtures/drivers/sqlite3";

readOnlyModels(createInMemorySQLite3Driver);
