// Everything in this file is erased at compile time: nothing here exists at
// runtime. The engine still has to validate every value it receives, because
// world files run type-stripped and the compiler never saw what a world
// actually stored.
//
// These are `type` aliases rather than `I`-prefixed interfaces on purpose. A
// TypeScript `interface` is not assignable to an index-signature type, so world
// state declared as an interface would be rejected wherever a `JsonValue` or
// `JsonObject` is expected. State handed to the engine has to be declared with
// `type`, which is why these are the exceptions to the project's convention of
// `I`-prefixed data interfaces.
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export type JsonObject = { readonly [key: string]: JsonValue };

// Shared by player, character and item values. Each failure is one the caller
// can tell apart: a missing subject, a key the engine refuses and a value that
// is not storable are different mistakes.
export type SetValueResult =
  | { status: 'set' }
  | { status: 'no-target' }
  | { status: 'invalid-key' }
  | { status: 'invalid-value' };
