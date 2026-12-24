/**
 * `viborm/postgres/stream` on node-postgres, over one pooled connection.
 *
 * NOTE: needs a PostgreSQL server at PG_TEST_CONNECTION_STRING; skipped
 * without one.
 */

import { PgDriver } from "@drivers/pg";
import { runStreamBehavior } from "@tests/contracts/drivers/postgres-stream.core.test";
import { PG_DOCKER_URL, pgAdminExec } from "@tests/fixtures/docker-oracles";
import { describe } from "vitest";

const NAMESPACE = "viborm_stream_pg";
const reset = `DROP SCHEMA IF EXISTS "${NAMESPACE}" CASCADE`;
const describeIf = PG_DOCKER_URL ? describe : describe.skip;

describeIf("node-postgres: viborm/postgres/stream", () => {
  runStreamBehavior(async () => {
    await pgAdminExec(PG_DOCKER_URL, `${reset}; CREATE SCHEMA "${NAMESPACE}"`);
    return {
      driver: new PgDriver({
        databaseUrl: PG_DOCKER_URL,
        namespace: NAMESPACE,
        namedStatements: true,
        options: { max: 1 },
      }),
      dispose: () => pgAdminExec(PG_DOCKER_URL, reset),
    };
  });
});
