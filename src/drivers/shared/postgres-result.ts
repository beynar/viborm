import { QueryError } from "@errors";
import {
  createNormalizedResultMeta,
  type NormalizedResultContext,
  normalizeProviderRowCount,
} from "../normalized-result";

const COMMAND_SEPARATOR_REGEX = /\s+/;
const COMMAND_TOKEN_REGEX = /^[A-Za-z]+$/;

const COUNTED_COMMANDS = new Set(
  "COPY DELETE FETCH INSERT MERGE MOVE SELECT UPDATE".split(" ")
);

const NULLABLE_COUNT_COMMANDS = new Set(
  "ALTER ANALYZE BEGIN CALL CHECKPOINT CLOSE CLUSTER COMMENT COMMIT CREATE DEALLOCATE DECLARE DISCARD DO DROP END EXPLAIN GRANT IMPORT LISTEN LOAD LOCK NOTIFY PREPARE REASSIGN REFRESH REINDEX RELEASE RESET REVOKE ROLLBACK SAVEPOINT SECURITY SET SHOW START TRUNCATE UNLISTEN VACUUM".split(
    " "
  )
);

function malformedPostgresResult(
  context: NormalizedResultContext,
  reason: string
): QueryError {
  return new QueryError(
    `Driver "${context.provider}" bad PG "${context.operation}" result: ${reason}.`,
    { meta: createNormalizedResultMeta(context) }
  );
}

function commandTokenOf(
  command: string,
  context: NormalizedResultContext
): string {
  const [commandToken] = command.trim().split(COMMAND_SEPARATOR_REGEX, 1);
  if (!(commandToken && COMMAND_TOKEN_REGEX.test(commandToken))) {
    throw malformedPostgresResult(context, "invalid command tag");
  }
  return commandToken.toUpperCase();
}

export function normalizePostgresRowCount(
  value: unknown,
  command: unknown,
  rows: unknown,
  context: NormalizedResultContext
): number {
  if (!Array.isArray(rows))
    throw malformedPostgresResult(context, "rows not array");
  if (typeof command !== "string")
    throw malformedPostgresResult(context, "invalid command tag");
  const normalizedCommand =
    COUNTED_COMMANDS.has(command) || NULLABLE_COUNT_COMMANDS.has(command)
      ? command
      : commandTokenOf(command, context);
  const isCountedCommand = COUNTED_COMMANDS.has(normalizedCommand);
  if (!(isCountedCommand || NULLABLE_COUNT_COMMANDS.has(normalizedCommand)))
    throw malformedPostgresResult(context, "unknown command tag");
  if (value !== null) return normalizeProviderRowCount(value, context);
  if (isCountedCommand)
    throw malformedPostgresResult(
      context,
      `${normalizedCommand} missing row count`
    );
  return rows.length;
}
