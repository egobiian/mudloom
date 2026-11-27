import { answerQuestGiver, QUEST } from '../behaviour/quests.ts';
import type { IQuestGiverDef } from '../behaviour/quests.ts';
import ogre from '../enemies/ogre.ts';
import oldMerchant from './old-merchant.ts';

// The woman who keeps the tavern, and the one person in town who wants the thing
// at the bottom of the cave dead badly enough to pay for it. She is where the
// world's one quest starts and ends: speaking to her takes the job up, and coming
// back to her once it is done is how it is paid.
//
// The quest itself is not here. What counts as doing it, when a stage is written
// and in which order the reward is paid are game/behaviour/quests.ts. This file
// says only who she is and what she says at each point, which is the part a
// creator changes when they want a different giver.
//
// The creature is named through its own definition, in every line, so the name a
// player reads here is the name the room's list shows them, and the reward
// through the quest's, so what she promises is what is paid. The merchant she
// sends a player to is named through his file for the same reason.
const tavernKeeper: IQuestGiverDef = {
  id: 'tavern-keeper',
  name: 'Tavern Keeper',
  // Where she stands, declared by her rather than by the tavern, for the reason
  // the old merchant declares his own place.
  room: 'tavern',
  // Picked out by the counter the tavern's detail already puts in the room, so a
  // player reads her as part of it.
  description: 'A broad woman behind the counter, turning a pewter cup in a cloth.',
  questLines: {
    offer:
      'You have the look of somebody who goes where other people will not, so ' +
      'I will ask you and not the drinkers. Past the forest path there is a cave, and at the bottom ' +
      `of it lives the thing they call the ${ogre.name}. Half the people who used ` +
      'to sit at these tables went down after it, and none of them came back ' +
      `up. Put it down and I will pay you ${QUEST.gold} gold, and stand you ` +
      'a cup for as long as you care to drink. Take friends; nobody does that ' +
      'one alone.',
    waiting:
      `The ${ogre.name} is still down there, then. Do not go looking for it ` +
      `with an empty pack: the ${oldMerchant.name.toLowerCase()} on the square ` +
      'sells draughts, and you will want more than one.',
    paying:
      `The ${ogre.name}, dead. I had stopped thinking I would hear anybody say ` +
      'it. Here, this is what I promised, and the cup is yours whenever you ' +
      'want it.',
    done:
      'You have been paid, and every time you walk in here the room goes quiet ' +
      'for you. Sit down; that cup is still yours.',
    confused:
      'I had something written down against your name, and I cannot make ' +
      'sense of it now. Leave it with me; I will not guess at what it said.',
  },
  // The whole of what she does when spoken to, and the reason she carries no
  // greeting: an onInteract takes the interaction outright, so a greeting beside
  // it would never be read. She hands herself over, so quests.ts never imports
  // this file and the import runs one way.
  //
  // A fault is raised after she has spoken, so the engine's hook containment
  // logs it with her name and the player has had their answer.
  onInteract(playerId, engine) {
    const step = answerQuestGiver(tavernKeeper, playerId, engine);

    if (step.status === 'faulty') {
      throw new Error(step.message);
    }
  },
};

export default tavernKeeper;
