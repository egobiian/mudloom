import type { ICommandDef } from '@mudloom/shared';

// What the player is carrying, in words. The engine already sends the same list
// as state — an inventory:update lands behind every take, every drop and every
// join — so this command exists for the half of it a client cannot supply: a
// player who wants to be told, in the same column as everything else they have
// read, without looking anywhere else on the screen.
const inventory: ICommandDef = {
  name: 'inventory',
  // Both spellings players actually type, declared here rather than derived by
  // prefix. `i` is the one the world had to wait for: `interact` gave it up on
  // purpose and said so in its own file, taking `talk` and `greet` instead,
  // precisely so that this command could claim it without the two of them
  // resolving by whichever file the loader read first. A third command claiming
  // either of these fails at load, which is the point of writing them down.
  aliases: ['i', 'inv'],
  description: 'List what you are carrying.',
  usage: 'inventory',
  category: 'Character & trade',
  // _args rather than a dropped parameter: inventory takes none, and the
  // underscore is what says the arguments were considered instead of forgotten.
  execute(playerId, _args, engine) {
    const carried = engine.getInventory(playerId);

    // Undefined is not an empty inventory, and the contract draws the line on
    // purpose: this is a player who disconnected between typing the word and it
    // running. There is nobody to answer, so nothing is said.
    if (carried === undefined) {
      return;
    }

    // narrative and never error: a player who is carrying nothing asked a fair
    // question and got a true answer. Marking it as a mistake would put a
    // failure in front of somebody who made none, and empty hands are the state
    // every player starts the game in.
    if (carried.length === 0) {
      engine.sendTo(playerId, {
        type: 'narrative',
        content: 'You are carrying nothing.',
      });
      return;
    }

    // One line per instance, not one per prototype with a count beside it. Two
    // swords are two objects — the engine holds them as two, and `drop sword`
    // puts down one of the two — so two lines is what the player is actually
    // holding. A tally would read as one object with a number attached, which
    // is a thing this world does not have.
    const lines = ['You are carrying:', ...carried.map((item) => `- ${item.name}`)];

    engine.sendTo(playerId, { type: 'narrative', content: lines.join('\n') });

    // No provoke, written down rather than left to look forgotten: looking in
    // your own hands is not a gesture at anybody. Nothing in the room can see
    // it happen, and a creature that answered it would be answering a thought.
  },
};

export default inventory;
