import { matchByName } from '@mudloom/shared';

import type { NPC } from '../entities/NPC.js';
import type { Room } from '../entities/Room.js';

// Which character in a room a typed name means. It lives in the engine for the
// reason directions.ts gives for its own rule: reaching somebody by name is
// part of validating the target, so the world's `interact`, a `whisper` a
// creator writes later and anything else that takes a name resolve it
// identically rather than each carrying a near-copy that drifts.

// It calls matchByName from @mudloom/shared and never a comparison written
// here, and that is the whole reason this file is three lines long. The rule
// is shared by both ends of the socket: the server reaches a character with
// it, and the client highlights a target or completes a half-typed name with
// the same call — so who `merchant` is cannot come out one way on the server
// and another on the screen that named him.
//
// The ordering matchByName already applies is what makes matching this loose
// safe at all: case-folded, then exact, then prefix, then substring, in that
// order. A character named exactly `Guard` is therefore never lost to a `Guard
// Captain` standing beside it — the exact pass answers before the prefix pass
// is reached, and only a name that matches nothing tighter falls through to
// the loosest one.
//
// Both kinds at once, because getCharacters() hands back one list (§8):
// somebody who typed a name has not said whether they meant an NPC or an
// enemy, and reaching a goblin has to cost exactly what reaching a merchant
// costs.
//
// Undefined when nobody there answers to it, rather than a union: there is one
// way for this to fail, and what to do about it is the caller's — only it
// knows whether the miss is a player's typo or a world moving somebody by
// name.
export function findCharacterIn(room: Room, input: string): NPC | undefined {
  // The visible name and not the id, and the difference is which of the two a
  // player has ever seen: the square shows them `Old Merchant`, while
  // `old-merchant` is the creator's word for the same character and appears on
  // no screen at all. Handing over the characters themselves is what decides
  // it — matchByName reads `name`.
  return matchByName(room.getCharacters(), input);
}
