/**
 * `viborm/guards`: two extensions for production, each its own import.
 * `guards(config)` refuses unbounded reads and unconditional bulk writes;
 * `slowQueries(config)` reports the statements that took long.
 */
export { type GuardsConfig, guards } from "./guards";
export {
  type SlowQueriesConfig,
  type SlowQueryEvent,
  slowQueries,
} from "./slow-queries";
