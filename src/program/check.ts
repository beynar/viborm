/**
 * What a change of the schema or of the rules did to the programs of an
 * application: each compiled again, beside what it was.
 */
import type { CompiledPlan, PlanFingerprint } from "./types";

type AnyPlan = CompiledPlan<unknown, unknown, unknown>;

/** A program, whatever it takes and answers. */
type Compilable = { readonly compile: () => AnyPlan };

/** One program of a catalog, and what became of it. */
export type ProgramCheckEntry =
  | {
      readonly name: string;
      readonly status: "new" | "unchanged";
      readonly plan: AnyPlan;
    }
  | {
      readonly name: string;
      readonly status: "changed";
      readonly plan: AnyPlan;
      /** What differs: the plan itself, a model it touches, or a rule on one. */
      readonly reasons: readonly ("plan" | "schema" | "rules")[];
    }
  | {
      readonly name: string;
      /** It does not compile any more, for `error`. */
      readonly status: "broken";
      readonly error: unknown;
    };

type Entry<TStatus> = Extract<ProgramCheckEntry, { readonly status: TStatus }>;

export interface ProgramCheckReport {
  /** Every program compiles. */
  readonly ok: boolean;
  /** Every program, in the order of the catalog. */
  readonly entries: readonly ProgramCheckEntry[];
  readonly broken: readonly Entry<"broken">[];
  readonly changed: readonly Entry<"changed">[];
}

/**
 * Compiles each of `programs` over `db`, and says which no longer compile and
 * which are not what they were in `previous`, their plans or fingerprints.
 */
export function checkPrograms<TDb>(
  db: TDb,
  programs: Readonly<Record<string, (db: TDb) => Compilable>>,
  previous: Readonly<Record<string, PlanFingerprint>> = {}
): ProgramCheckReport {
  const entries = Object.entries(programs).map(
    ([name, program]): ProgramCheckEntry => {
      let plan: AnyPlan;
      try {
        plan = program(db).compile();
      } catch (error) {
        return { name, status: "broken", error };
      }
      if (!Object.hasOwn(previous, name)) return { name, status: "new", plan };
      const before = previous[name]!;
      const reasons = [
        ...(plan.schemaHash === before.schemaHash ? [] : ["schema" as const]),
        ...(plan.rulesHash === before.rulesHash ? [] : ["rules" as const]),
        ...(plan.id === before.id ? [] : ["plan" as const]),
      ];
      return reasons.length === 0
        ? { name, status: "unchanged", plan }
        : { name, status: "changed", plan, reasons };
    }
  );
  const broken = entries.filter((entry) => entry.status === "broken");
  return {
    ok: broken.length === 0,
    entries,
    broken,
    changed: entries.filter((entry) => entry.status === "changed"),
  };
}
