/**
 * What a write made several ways answers and leaves, in a form that is equal
 * where the ways agree. Each case starts from the same rows.
 */
import {
  ForbiddenError,
  ForeignKeyError,
  NestedWriteError,
  NotFoundError,
  ValidationError,
} from "@errors";
import type { CompiledPlan } from "@src/program";
import { isProgramError, run, type Send } from "@src/program/run-entry";
import { portable } from "@tests/fixtures/program-read/portable.mjs";
import { refusalOf } from "./refusal.mjs";

export interface Outcome {
  value?: unknown;
  error?: unknown;
  state?: unknown;
}

const ULID = /^(tkt-)?[0-9A-HJKMNP-TV-Z]{26}$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[0-9a-f-]{17}$/;
const KSUID = /^[0-9A-Za-z]{27}$/;
const NANOID = /^[\w-]{12}$/;
const KINDS = Object.entries({ ULID, UUID, KSUID, NANOID });
const RECENT = 60_000;
/** What the client says after its own words of why it forbids a write. */
const REASON = /is not permitted: (.*)$/;

/**
 * `outcome` with what a call generated put aside: each identifier is its kind
 * and its place among them, so the same one named twice still is. `known` is
 * none of them.
 */
export function comparableTo(outcome: Outcome, known?: string): unknown {
  const seen = new Map<string, string>();
  const walk = (value: unknown): unknown => {
    if (typeof value === "string" && value !== known) {
      const [kind] = KINDS.find(([, form]) => form.test(value)) ?? [];
      if (!kind) return value;
      if (!seen.has(value)) seen.set(value, `<${kind} ${seen.size}>`);
      return seen.get(value);
    }
    if (Array.isArray(value)) return value.map(walk);
    if (value === null || typeof value !== "object") return value;
    const { $, v } = value as { $?: string; v?: string };
    if ($ === "date" && Date.now() - Date.parse(v!) < RECENT) return "<now>";
    return Object.fromEntries(
      Object.entries(value).map(([key, member]) => [key, walk(member)])
    );
  };
  return walk(outcome);
}

/** What `work` answers, or its refusal as a program and a client both tell it. */
export async function settle(work: () => Promise<unknown>): Promise<Outcome> {
  try {
    return { value: portable(await work()) };
  } catch (error) {
    if (isProgramError(error)) return { error: refusalOf(error) };
    if (error instanceof NotFoundError) {
      const { model, operation } = error.meta;
      return { error: { code: "NOT_FOUND", model, operation } };
    }
    if (error instanceof ForbiddenError) {
      const { model, operation } = error.meta;
      const reason = REASON.exec(error.message)?.[1];
      return { error: { code: "FORBIDDEN", model, operation, reason } };
    }
    if (error instanceof ValidationError)
      return { error: { gated: error.issues[0]!.path } };
    if (error instanceof NestedWriteError || error instanceof ForeignKeyError) {
      const { message, meta } = error;
      const { relation } = meta;
      return { error: { code: "ASSERTION_FAILED", message, relation } };
    }
    return { error: String(error) };
  }
}

/** One write, made by the client, by its program and by its plan. */
export interface Case {
  readonly name: string;
  readonly inputs: Record<string, unknown>;
  /** What the server gives beside them. */
  readonly server?: Record<string, unknown>;
  readonly plan: CompiledPlan<
    Record<string, unknown>,
    unknown,
    Record<string, unknown>
  >;
  /** Whether it is refused, and so leaves what was there. */
  readonly refused: boolean;
  direct(): Promise<unknown>;
  program(): Promise<unknown>;
}

const crossed = <T>(plan: T): T => JSON.parse(JSON.stringify(plan));

/** How cases are made: each `from` the same rows, and what is there after. */
export interface Ground {
  /** Puts the rows every case starts from. */
  start(): Promise<void>;
  state(): Promise<unknown[]>;
  comparable(outcome: Outcome): unknown;
  /** Whether what a refused write of the client's had written is undone. */
  readonly undone: boolean;
  /** The raw client's, where the plan is run beside the program. */
  readonly send?: Send;
}

/** What each case answers and leaves: by the client, its program and its plan. */
export async function settleCases(
  cases: readonly Case[],
  { start, state, comparable, undone, send }: Ground
) {
  const direct: unknown[] = [];
  const program: unknown[] = [];
  const plan: unknown[] = [];
  const from = async (work: () => Promise<unknown>) => {
    await start();
    const outcome = await settle(work);
    return comparable({ ...outcome, state: await state() }) as Outcome;
  };
  for (const each of cases) {
    const { name, inputs, server, refused } = each;
    const made = await from(each.direct);
    // Nothing undoes what this client wrote: the rows are those it started from.
    if (refused && !undone)
      made.state = (await from(async () => undefined)).state;
    direct.push({ name, ...made });
    program.push({ name, ...(await from(each.program)) });
    if (send) {
      const text = crossed(each.plan);
      plan.push({
        name,
        ...(await from(() => run(send, text, inputs, server))),
      });
    }
  }
  return { direct, program, plan };
}
