/**
 * Shared hostile-parse primitives for Migration V1.
 *
 * Exact-key admission and primitive field readers. Artifact parsers own
 * their shapes; this file owns only the reusable refuse/key helpers.
 */

import { MigrationError, VibORMErrorCode } from "../errors";
import {
  isBoolean,
  isNumber,
  isRecord,
  isString,
} from "../validation/value-guards";

export function refuse(message: string): never {
  throw new MigrationError(message, VibORMErrorCode.MIGRATION_INVALID_ESTATE);
}

export function corrupt(message: string): never {
  throw new MigrationError(message, VibORMErrorCode.MIGRATION_CORRUPTION);
}

export const ks = (keys: string): readonly string[] => keys.split(" ");

export function exactObject(
  value: unknown,
  allowed: readonly string[],
  required: readonly string[],
  label: string
): Record<string, unknown> {
  if (!isRecord(value)) refuse(`${label} must be an object`);
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) refuse(`${label} unknown key ${key}`);
  }
  for (const key of required) {
    if (!(key in value)) refuse(`${label} missing ${key}`);
  }
  return value;
}

export function exactKeys(
  value: unknown,
  keys: readonly string[],
  label: string
): Record<string, unknown> {
  return exactObject(value, keys, keys, label);
}

export function reqStr(
  record: Record<string, unknown>,
  key: string,
  label: string
): string {
  return parseRequiredString(record[key], `${label}.${key}`);
}

export function reqIds(
  record: Record<string, unknown>,
  key: string,
  label: string
): string[] {
  return parseIdentifierArray(record[key], `${label}.${key}`);
}

export function nullableField<T>(
  value: unknown,
  parse: (v: unknown, label: string) => T,
  label: string
): T | null {
  return value === null ? null : parse(value, label);
}

export function parseFormat(value: unknown, label: string): "1" {
  if (value !== "1") refuse(`${label} format must be "1"`);
  return "1";
}

export function parseFiniteInteger(value: unknown, label: string): number {
  if (!(isNumber(value) && Number.isSafeInteger(value)))
    refuse(`${label} must be a safe integer`);
  return value;
}

export function parseBoolean(value: unknown, label: string): boolean {
  if (!isBoolean(value)) refuse(`${label} must be boolean`);
  return value;
}

export function parseString(value: unknown, label: string): string {
  if (!isString(value)) refuse(`${label} must be a string`);
  return value;
}

export function parseRequiredString(value: unknown, label: string): string {
  if (!isString(value) || value.length === 0)
    refuse(`${label} must be non-empty string`);
  return value;
}

export function parseArray<T>(
  value: unknown,
  label: string,
  parse: (item: unknown, itemLabel: string) => T
): T[] {
  if (!Array.isArray(value)) refuse(`${label} must be an array`);
  return parseItems(value, label, parse);
}

export function parseNonEmptyArray<T>(
  value: unknown,
  label: string,
  parse: (item: unknown, itemLabel: string) => T
): T[] {
  if (!Array.isArray(value) || value.length === 0)
    refuse(`${label} must be non-empty array`);
  return parseItems(value, label, parse);
}

export function parseStringArray(value: unknown, label: string): string[] {
  return parseArray(value, label, parseString);
}

export function parseIdentifierArray(value: unknown, label: string): string[] {
  return parseArray(value, label, parseRequiredString);
}

/** One of a closed list of literals, or the refusal `message`. */
export function parseMember<T>(
  value: unknown,
  allowed: readonly T[],
  message: string
): T {
  const member = allowed.find((entry) => entry === value);
  if (member === undefined) refuse(message);
  return member;
}

const TRUE_FLAGS: readonly unknown[] = [true, 1, 1n, "1", "t", "true"];
const FALSE_FLAGS: readonly unknown[] = [false, 0, 0n, "0", "f", "false"];

/** A boolean as any provider spells it in a catalog row, or `undefined`. */
export function readFlag(value: unknown): boolean | undefined {
  if (TRUE_FLAGS.includes(value)) return true;
  return FALSE_FLAGS.includes(value) ? false : undefined;
}

/** Parse an already-admitted array with the artifact's indexed diagnostic path. */
export function parseItems<T>(
  items: readonly unknown[],
  label: string,
  parse: (value: unknown, label: string) => T
): T[] {
  return items.map((value, index) => parse(value, `${label}[${index}]`));
}
