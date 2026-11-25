import type { IConsumableDef } from '../behaviour/consumables.ts';

// The world's first thing that is used up rather than kept. One definition, and
// every draught there ever is reads off these lines; `use` destroys the
// instance it was spent on, and the definition stays.
const healingDraught: IConsumableDef = {
  id: 'healing-draught',
  name: 'Healing Draught',
  // What a client offers on it: `use`, which is the command that spends it.
  verb: 'use',
  // One line, as every item's is. Written for something carried into a fight
  // and fumbled for halfway through it: what a hand finds in a pack is the
  // shape and the stopper, and what the nose finds once it is open.
  description:
    'A squat clay vial sealed with a wax-dipped cork, and under the wax a ' +
    'smell of crushed leaves and something sharper.',
  // A quarter of a fresh body, so one draught turns a fight that was going badly
  // into one that is merely going, and never makes a player whole on its own
  // from the edge of a defeat. Capped at the ceiling by
  // game/behaviour/consumables.ts, which is the only file that reads this.
  heals: 25,
  // No `spawn`, and that is a decision and not an omission. The engine seeds a
  // prototype that declares spawn whenever it has no instance anywhere at boot,
  // so a draught placed that way would be back on the floor every restart once
  // the last one was drunk: a consumable that is never really consumed. Nothing
  // places one yet. It arrives as something a world hands out, through
  // createItem, and until then this file defines a thing nobody has found.
};

export default healingDraught;
