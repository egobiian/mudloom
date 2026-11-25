import type { ICommandDef, IEngineAPI } from '@mudloom/shared';

import { describeStage, QUEST, readQuest } from '../behaviour/quests.ts';
import tavernKeeper from '../npcs/tavern-keeper.ts';

// How far you have got with the one job this world hands out, in words, from
// anywhere: a player halfway down the cave is the one most likely to forget what
// they went down for, and the least able to walk back and ask.

// Where the giver can be found, for a player who has not started. Asked of the
// engine rather than read off her file, as the merchant's stall is, so the hint
// points at where she is standing now. A giver standing nowhere leaves the
// place out rather than naming a room she is not in.
function notStarted(engine: IEngineAPI): string {
  const roomId = engine.getCharacterRoomId(tavernKeeper.id);
  const room = roomId === undefined ? undefined : engine.getRoom(roomId);
  const where = room === undefined ? '' : ` in the ${room.name}`;

  return (
    `Not taken up. The ${tavernKeeper.name}${where} has work going; ` +
    'try: interact keeper.'
  );
}

const quest: ICommandDef = {
  name: 'quest',
  // No alias. `q` is the first letter of `quit` as well, and a player reaching
  // for one and given the other has either ended their session or not, which is
  // too much to leave to a guess; anything longer saves a letter or two on a
  // word typed now and then.
  description: 'Show how far you have got with the quest.',
  usage: 'quest',
  category: 'Character & trade',
  // _args rather than a dropped parameter, as in score: none are taken, and the
  // underscore says so.
  //
  // No provoke, for the reason score has none: taking stock of yourself is not
  // a gesture at anybody.
  execute(playerId, _args, engine) {
    const read = readQuest(playerId, engine);

    switch (read.status) {
      case 'no-player':
        // Disconnected between typing the word and it running. Nobody to answer.
        return;

      case 'unreadable':
        // Narrative, since asking was no mistake of theirs, and no stage made up
        // for them: told they had not started, a player who had would go and be
        // given the job again. What was stored is left exactly as it is; the
        // creator hears about it from quests.ts, the next time the giver is
        // spoken to or the target falls with this player sharing in the kill.
        engine.sendTo(playerId, {
          type: 'narrative',
          content: `${QUEST.name}\nThere is no readable record of this quest.`,
        });
        return;

      case 'not-started':
        engine.sendTo(playerId, {
          type: 'narrative',
          content: `${QUEST.name}\n${notStarted(engine)}`,
        });
        return;

      case 'stage':
        engine.sendTo(playerId, {
          type: 'narrative',
          content: `${QUEST.name}\n${describeStage(read.stage)}`,
        });
        return;

      default: {
        const unreported: never = read;
        throw new Error(`Unhandled quest read: ${JSON.stringify(unreported)}`);
      }
    }
  },
};

export default quest;
