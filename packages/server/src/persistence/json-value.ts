import { Buffer } from 'node:buffer';
import { types } from 'node:util';

import type { JsonValue } from '@mudloom/shared';

// The runtime half of the JsonValue type. World files run type-stripped, so the
// compiler never saw what a world actually handed the engine, and a value that
// merely looks like JSON would be one thing in memory and another after a
// restart reads it back. Whatever is accepted here therefore has to survive a
// round through JSON unchanged, which is what every refusal below comes down to.

// How many arrays and objects may sit inside one another. Far past anything a
// world's state needs, and low enough that neither this walk nor the serializer
// behind the store can run out of stack on it. Exported so that a boundary can
// be stated against the number rather than a copy of it.
export const MAX_JSON_DEPTH = 64;

// The most a value's JSON text may weigh, in UTF-8 bytes. The store serializes
// on the event loop, so this is what bounds how long one write can hold up every
// player. Depth alone cannot: a chain of arrays that each hold the next one twice
// is shallow, and doubles its text at every level.
export const MAX_JSON_BYTES = 64 * 1024;

// One finished copy, with how many levels of nesting it holds: zero for a
// scalar, one for a container of scalars.
interface ICopiedValue {
  value: JsonValue;
  height: number;
}

// A copied container, with the size of its JSON text, so that meeting it again
// costs what writing it again would cost without walking it again.
interface IFinishedCopy extends ICopiedValue {
  bytes: number;
}

// What one call to toFrozenJson remembers while it walks.
interface IJsonWalk {
  // Only the containers on the path to the current one, because only those make
  // a cycle: an object met twice along two different branches is a shared
  // reference, which JSON represents perfectly well by writing it twice.
  ancestors: Set<object>;
  // Every container already copied. Without it, a chain of arrays that each hold
  // the next one twice costs two to the power of its length to walk, and a value
  // a few dozen levels deep would hang the process inside a synchronous call.
  finished: Map<object, IFinishedCopy>;
  // The JSON text accounted for so far, across the whole value. One running
  // total rather than a sum on the way back up, so that the walk stops at the
  // first byte past the limit instead of after reading everything.
  bytes: number;
}

// A deep-frozen private copy of value, or undefined when it is refused. Private
// so that a world keeping the object it passed in cannot edit what the engine
// holds, and frozen so that one reading it back cannot either.
export function toFrozenJson(value: unknown): JsonValue | undefined {
  try {
    return copyValue(value, 0, { ancestors: new Set(), finished: new Map(), bytes: 0 })?.value;
  } catch {
    // Nothing below runs a world's code, but reading can still throw: a module
    // namespace answers for a binding not yet initialized by throwing, and a
    // call made near the top of the stack can overflow it on the way down. A
    // value that cannot be read is a value that is refused.
    return undefined;
  }
}

// depth counts the containers enclosing value.
function copyValue(value: unknown, depth: number, walk: IJsonWalk): ICopiedValue | undefined {
  switch (typeof value) {
    case 'string':
      return chargeString(walk, value) ? { value, height: 0 } : undefined;
    case 'boolean':
      return charge(walk, value ? 4 : 5) ? { value, height: 0 } : undefined;
    case 'number': {
      if (!Number.isFinite(value)) {
        return undefined;
      }
      // -0 written as JSON reads back as 0, so holding it here would be memory
      // disagreeing with what the next start loads.
      const number = value === 0 ? 0 : value;
      // String() is the conversion JSON specifies for a finite number, 1e+21
      // included, and its output is ASCII, so its length is its size in bytes.
      return charge(walk, String(number).length) ? { value: number, height: 0 } : undefined;
    }
    case 'object':
      if (value === null) {
        return charge(walk, 4) ? { value, height: 0 } : undefined;
      }
      return copyContainer(value, depth, walk);
    default:
      return undefined;
  }
}

// Adds to the running total and answers whether it is still within the limit.
function charge(walk: IJsonWalk, bytes: number): boolean {
  walk.bytes += bytes;
  return walk.bytes <= MAX_JSON_BYTES;
}

// A string as JSON writes it, quotes and escapes included. Only a string is
// serialized to be measured, because only here does the size depend on the
// content: escapes, multi-byte characters and lone surrogates all differ.
//
// Every UTF-16 code unit costs at least one byte of output, so the length alone
// can already prove a string too large, and one that is never gets stringified.
function chargeString(walk: IJsonWalk, text: string): boolean {
  if (walk.bytes + text.length + 2 > MAX_JSON_BYTES) {
    return false;
  }
  return charge(walk, Buffer.byteLength(JSON.stringify(text)));
}

function copyContainer(
  source: object,
  depth: number,
  walk: IJsonWalk,
): ICopiedValue | undefined {
  if (walk.ancestors.has(source)) {
    return undefined;
  }

  // Checked against this position and not only where it was first met: the same
  // object can be reached along a longer path than the one that copied it.
  const finished = walk.finished.get(source);
  if (finished !== undefined) {
    if (depth + finished.height > MAX_JSON_DEPTH) {
      return undefined;
    }
    // Charged in full each time, because JSON writes a shared reference out
    // every time it appears, however cheaply it was walked.
    return charge(walk, finished.bytes) ? finished : undefined;
  }

  // A Proxy is refused before anything else touches it, because every question
  // asked of one runs its traps, which are code and may answer differently each
  // time. First because Array.isArray throws on a revoked one.
  if (depth >= MAX_JSON_DEPTH || types.isProxy(source)) {
    return undefined;
  }

  const bytesBefore = walk.bytes;
  walk.ancestors.add(source);
  const copied = Array.isArray(source)
    ? copyArray(source, depth, walk)
    : copyObject(source, depth, walk);
  walk.ancestors.delete(source);

  if (copied === undefined) {
    return undefined;
  }

  const done: IFinishedCopy = { ...copied, bytes: walk.bytes - bytesBefore };
  walk.finished.set(source, done);
  return done;
}

function copyArray(
  source: readonly unknown[],
  depth: number,
  walk: IJsonWalk,
): ICopiedValue | undefined {
  if (Object.getPrototypeOf(source) !== Array.prototype) {
    return undefined;
  }

  // The least this array can weigh: a byte per element, a comma between each and
  // the brackets. Asked before listing its keys, so that an enormous array is
  // refused without allocating a list of them.
  if (walk.bytes + source.length * 2 + 1 > MAX_JSON_BYTES) {
    return undefined;
  }

  // One key per element plus length. Together with every index being present
  // below, that leaves no room for a hole or an extra property of either kind.
  if (Reflect.ownKeys(source).length !== source.length + 1) {
    return undefined;
  }

  if (!charge(walk, 2)) {
    return undefined;
  }

  const items: JsonValue[] = [];
  let height = 0;
  for (let index = 0; index < source.length; index += 1) {
    if (index > 0 && !charge(walk, 1)) {
      return undefined;
    }

    const field = readField(source, String(index));
    if (field === undefined) {
      return undefined;
    }

    const copied = copyValue(field.value, depth + 1, walk);
    if (copied === undefined) {
      return undefined;
    }

    items.push(copied.value);
    height = Math.max(height, copied.height);
  }

  return { value: Object.freeze(items), height: height + 1 };
}

function copyObject(source: object, depth: number, walk: IJsonWalk): ICopiedValue | undefined {
  const prototype: unknown = Object.getPrototypeOf(source);
  if (prototype !== Object.prototype && prototype !== null) {
    return undefined;
  }

  if (!charge(walk, 2)) {
    return undefined;
  }

  const entries: [string, JsonValue][] = [];
  let height = 0;
  for (const key of Reflect.ownKeys(source)) {
    if (typeof key === 'symbol') {
      return undefined;
    }

    const field = readField(source, key);
    if (field === undefined) {
      return undefined;
    }

    // The comma before this entry, the key as JSON writes it, and its colon.
    if (entries.length > 0 && !charge(walk, 1)) {
      return undefined;
    }
    if (!chargeString(walk, key) || !charge(walk, 1)) {
      return undefined;
    }

    const copied = copyValue(field.value, depth + 1, walk);
    if (copied === undefined) {
      return undefined;
    }

    entries.push([key, copied.value]);
    height = Math.max(height, copied.height);
  }

  // fromEntries defines each property rather than assigning it, which is what
  // keeps a key named __proto__ an ordinary own property of the copy. Assigned,
  // it would replace the copy's prototype and vanish from what gets stored.
  return { value: Object.freeze(Object.fromEntries(entries)), height: height + 1 };
}

// The property's descriptor when it is an enumerable data property. Read as a
// descriptor because that is the one way to look at a property without running
// its getter, and refused otherwise because JSON would either call the accessor
// or leave a non-enumerable property out.
function readField(source: object, key: string): PropertyDescriptor | undefined {
  const descriptor = Reflect.getOwnPropertyDescriptor(source, key);
  if (descriptor === undefined || descriptor.enumerable !== true) {
    return undefined;
  }
  return Object.hasOwn(descriptor, 'value') ? descriptor : undefined;
}
