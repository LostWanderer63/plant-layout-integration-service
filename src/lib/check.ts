// Small checks for what a system sends back. If a vendor changes its response
// format, the adapter reports "bad_response" instead of passing on wrong data.
import { SystemError } from './errors.ts';

export type Json = Record<string, unknown>;

export function object(value: unknown, what: string): Json {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw bad(`${what} is not an object`);
  return value as Json;
}

export function string(obj: Json, key: string): string {
  const value = obj[key];
  if (typeof value !== 'string' || value === '') throw bad(`"${key}" is not a string`);
  return value;
}

export function number(obj: Json, key: string): number {
  const value = obj[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) throw bad(`"${key}" is not a number`);
  return value;
}

export function optionalNumber(obj: Json, key: string): number | undefined {
  return obj[key] === undefined ? undefined : number(obj, key);
}

export function optionalString(obj: Json, key: string): string | undefined {
  return obj[key] === undefined ? undefined : string(obj, key);
}

export function array(obj: Json, key: string): unknown[] {
  const value = obj[key];
  if (!Array.isArray(value)) throw bad(`"${key}" is not a list`);
  return value;
}

function bad(message: string): SystemError {
  return new SystemError('bad_response', `unexpected answer: ${message}`);
}
