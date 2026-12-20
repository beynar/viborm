import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { RELEASE_CI_JOBS } from "./release-ci.mjs";

const jobBoundary = /^ {2}[\w-]+:$/m;
const pinned = /image: clickhouse\/clickhouse-server@sha256:[a-f0-9]{64}$/m;
const conditional = /continue-on-error:|^\s+if:/m;

test("the release proof requires the pinned ClickHouse service contract", () => {
  const workflow = readFileSync(
    new URL("../.github/workflows/ci.yml", import.meta.url),
    "utf8"
  );
  const job = workflow
    .split("\n  clickhouse-provider:\n")[1]
    ?.split(jobBoundary)[0];
  assert.ok(job);
  assert.ok(RELEASE_CI_JOBS.includes("ClickHouse provider"));
  assert.ok(job.includes("name: ClickHouse provider"));
  assert.match(job, pinned);
  assert.ok(job.includes("CLICKHOUSE_TEST_URL: http://127.0.0.1:8123"));
  assert.ok(job.includes("--project=provider-clickhouse"));
  assert.doesNotMatch(job, conditional);
});
