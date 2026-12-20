import { defineMeta } from "blume";

export default defineMeta({
  title: "Drivers",
  icon: "server",
  order: 3,
  pages: [
    "index",
    "namespaces",
    "postgresql",
    "mysql",
    "sqlite",
    "surrealdb",
    "snowflake",
    "bigquery",
    "clickhouse",
  ],
});
