import type { ICommandDef, IPlayerPublic } from '@mudloom/shared';

// Everyone on the server, which is the question no world can answer for itself:
// IEngineAPI.getRoom() reports the occupants of one room, and the connection
// index — the only thing that knows about the players standing everywhere else —
// is engine state with no surface on the API (§6.4).
//
// A closure and not the ConnectionHandler: what this command needs is a list of
// connected players, and taking the handler would let it reach a connection, a
// teardown and the name index besides. The narrowest dependency is also the
// argument for this being an engine command at all.
export function createWho(listPlayers: () => readonly IPlayerPublic[]): ICommandDef {
  return {
    name: 'who',
    description: 'List everyone connected to the server.',
    usage: 'who',
    execute(playerId, _args, engine) {
      // Copied before sorting, because sort() reorders in place: the list
      // belongs to whoever built it, and a frozen one would throw here.
      const players = [...listPlayers()].sort(byUsername);
      const lines = [`Online (${players.length}):`];

      for (const player of players) {
        // The caller marked in their own list: on a screen of forty names it
        // is the line they orient from, and it costs nothing to add — playerId
        // is already an argument every execute is handed.
        lines.push(`  ${player.username}${player.id === playerId ? ' (you)' : ''}`);
      }

      engine.sendTo(playerId, { type: 'info', content: lines.join('\n') });
    },
  };
}

// Alphabetical, not the arrival order the index happens to hold: who joined
// when is invisible from the client, so that order reads as no order at all,
// and a player scanning for one name has to read every line to be sure.
// Case-insensitive, because the server already treats User1 and user1 as one
// name and a list that separates them contradicts it.
function byUsername(a: IPlayerPublic, b: IPlayerPublic): number {
  return a.username.toLowerCase().localeCompare(b.username.toLowerCase());
}
