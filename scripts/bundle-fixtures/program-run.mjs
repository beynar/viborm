// `viborm/program/run` as a Worker that runs compiled plans takes it: the
// runner, its errors and the one `send` helper of its database.

export {
  d1Send,
  isProgramError,
  ProgramError,
  run,
} from "../../dist/program/run.mjs";
