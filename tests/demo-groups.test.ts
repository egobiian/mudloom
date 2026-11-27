import { setImmediate } from 'node:timers';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { GameOutput } from '@mudloom/shared';

// Straight from source by relative .ts path, the same reasoning every other
// suite gives for its own imports: nothing here depends on a build.
import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
import type { ServerMessage } from '../packages/server/src/net/transport.ts';
import {
  isFighting,
  isRecovering,
  startFight as beginFight,
  targetOf,
} from '../game/behaviour/combat.ts';
import { INVITE_PULSES, MAX_PARTY_SIZE } from '../game/behaviour/party.ts';
import { ROUND_PULSES } from '../game/behaviour/rhythm.ts';
import world from '../game/world.ts';
import { makeSqliteStores } from '../packages/storage-sqlite/src/index.ts';
import { MemoryTransport } from '../packages/transport-memory/src/index.ts';
import type { IMemoryClient } from '../packages/transport-memory/src/index.ts';

const silentLogger: ILogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

// The repository's own game/, because what is under test is the demo world's
// party: its commands, its invitations and its rhythm.
const gamePath = join(import.meta.dirname, '..', 'game');

// A pulse period the engine's own timer will never reach during a test, so a
// pulse happens only when the test calls the world's pulse hook itself.
const IDLE_PULSE_MS = 2_000_000_000;

function tick(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await tick();
  }
}

const engines: GameEngine[] = [];
const clients: IMemoryClient[] = [];

afterEach(async () => {
  vi.restoreAllMocks();

  for (const client of clients.splice(0)) {
    client.close();
  }
  for (const engine of engines.splice(0)) {
    await engine.stop();
  }
});

interface IRunning {
  readonly engine: GameEngine;
  join(username: string): Promise<IPerson>;
}

interface IPerson {
  readonly client: IMemoryClient;
  readonly id: string;
}

async function start(): Promise<IRunning> {
  const transport = new MemoryTransport();
  const engine = new GameEngine({
    name: 'Demo Groups Test World',
    gamePath,
    logger: silentLogger,
    stores: makeSqliteStores({ dbPath: ':memory:', logger: silentLogger }),
    transports: [transport],
    pulseMs: IDLE_PULSE_MS,
  });
  engines.push(engine);
  await engine.loadWorld();
  await engine.start();

  return {
    engine,
    async join(username) {
      const client = transport.connect();
      clients.push(client);
      client.send({ type: 'player:join', username });
      await settle();
      const welcome = client.received[0];
      if (welcome === undefined || welcome.type !== 'game:welcome') {
        throw new Error('Expected a game:welcome first.');
      }
      return { client, id: welcome.data.playerId };
    },
  };
}

function outputs(client: IMemoryClient): GameOutput[] {
  return client.received.flatMap((message: ServerMessage) =>
    message.type === 'game:output' ? [message.data] : [],
  );
}

function contents(client: IMemoryClient): string[] {
  return outputs(client).map((output) => output.content);
}

function say(person: IPerson, input: string): void {
  person.client.send({ type: 'player:command', input });
}

// What one command added to what the client had been sent.
function answerTo(person: IPerson, input: string): GameOutput[] {
  const before = outputs(person.client).length;
  say(person, input);
  return outputs(person.client).slice(before);
}

// Everything a client is sent from here on, read when the test asks.
function watch(person: IPerson): () => GameOutput[] {
  const before = outputs(person.client).length;
  return () => outputs(person.client).slice(before);
}

function pulse(engine: GameEngine, number: number): void {
  world.onPulse?.(number, engine);
}

function memberIds(engine: GameEngine, playerId: string): string[] {
  return (engine.getGroup(playerId)?.members ?? []).map((member) => member.id);
}

// Inviter invites, invitee accepts, and the test is handed the pair grouped.
function partyUp(leader: IPerson, member: IPerson, memberName: string): void {
  say(leader, `invite ${memberName}`);
  say(member, 'accept');
}

describe('invite and accept', () => {
  it('forms a group with the inviter as leader once the invitee accepts', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');

    expect(answerTo(ada, 'invite ben')).toEqual([
      { type: 'info', content: 'You invite Ben to join your party.' },
    ]);
    expect(contents(ben.client)).toContain(
      'Ada invites you to join their party. Type accept or decline.',
    );

    // An invitation forms no group on its own.
    expect(running.engine.getGroup(ada.id)).toBeUndefined();

    const adaLater = watch(ada);
    expect(answerTo(ben, 'accept')).toEqual([{ type: 'info', content: 'Ben joins the party.' }]);
    expect(adaLater()).toEqual([{ type: 'info', content: 'Ben joins the party.' }]);

    const group = running.engine.getGroup(ada.id);
    expect(group?.leaderId).toBe(ada.id);
    expect(memberIds(running.engine, ada.id)).toEqual([ada.id, ben.id]);
  });

  it('reaches an invitee standing in another room', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');

    say(ben, 'north');
    expect(running.engine.getPlayerRoomId(ben.id)).toBe('tavern');
    expect(running.engine.getPlayerRoomId(ada.id)).toBe('town-square');

    say(ada, 'invite Ben');
    expect(contents(ben.client)).toContain(
      'Ada invites you to join their party. Type accept or decline.',
    );

    say(ben, 'accept');
    expect(memberIds(running.engine, ada.id)).toEqual([ada.id, ben.id]);
  });
});

describe('invite: refusals', () => {
  it('asks whom to invite when no name is given', async () => {
    const running = await start();
    const ada = await running.join('Ada');

    expect(answerTo(ada, 'invite')).toEqual([
      { type: 'error', content: 'Invite whom? Try: invite <name>.' },
    ]);
  });

  it('refuses a name nobody online answers to', async () => {
    const running = await start();
    const ada = await running.join('Ada');

    expect(answerTo(ada, 'invite zed')).toEqual([
      { type: 'error', content: "Nobody online answers to 'zed'. Type who to see who is." },
    ]);
  });

  it('refuses an invitation to yourself', async () => {
    const running = await start();
    const ada = await running.join('Ada');

    expect(answerTo(ada, 'invite ada')).toEqual([
      { type: 'error', content: 'You cannot invite yourself.' },
    ]);
  });

  it('refuses somebody already in a party, yours or another', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');
    const cleo = await running.join('Cleo');

    partyUp(ada, ben, 'ben');

    expect(answerTo(ada, 'invite ben')).toEqual([
      { type: 'error', content: 'Ben is already in your party.' },
    ]);
    expect(answerTo(cleo, 'invite ben')).toEqual([
      { type: 'error', content: 'Ben is already in a party.' },
    ]);
  });

  it('refuses a member who does not lead, and names who does', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');
    await running.join('Cleo');

    partyUp(ada, ben, 'ben');

    expect(answerTo(ben, 'invite cleo')).toEqual([
      { type: 'error', content: "Only the party's leader can invite. Ada leads your party." },
    ]);
  });

  it(`refuses once the party holds ${MAX_PARTY_SIZE}`, async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');
    const cleo = await running.join('Cleo');
    const dov = await running.join('Dov');
    const eve = await running.join('Eve');

    partyUp(ada, ben, 'ben');
    partyUp(ada, cleo, 'cleo');
    partyUp(ada, dov, 'dov');
    expect(memberIds(running.engine, ada.id)).toHaveLength(MAX_PARTY_SIZE);

    expect(answerTo(ada, 'invite eve')).toEqual([
      { type: 'error', content: 'Your party already has 4 members, the most it can hold.' },
    ]);
    expect(contents(eve.client)).not.toContain(
      'Ada invites you to join their party. Type accept or decline.',
    );
  });

  it('refuses a second invitation to somebody already invited', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');

    say(ada, 'invite ben');
    const benLater = watch(ben);

    expect(answerTo(ada, 'invite ben')).toEqual([
      { type: 'error', content: 'You have already invited Ben. That invitation still stands.' },
    ]);
    expect(benLater()).toEqual([]);
  });

  it('re-checks the size on acceptance', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');
    const cleo = await running.join('Cleo');
    const dov = await running.join('Dov');
    const eve = await running.join('Eve');

    partyUp(ada, ben, 'ben');
    partyUp(ada, cleo, 'cleo');
    // Two invitations standing to fill one place.
    say(ada, 'invite dov');
    say(ada, 'invite eve');
    say(dov, 'accept');

    expect(answerTo(eve, 'accept')).toEqual([
      { type: 'error', content: "Ada's party is already full." },
    ]);
    expect(running.engine.getGroup(eve.id)).toBeUndefined();
    // Consumed: what was offered is gone.
    expect(answerTo(eve, 'accept')).toEqual([
      { type: 'error', content: 'You have no pending invitation.' },
    ]);
  });
});

describe('several invitations', () => {
  it('accepts the most recent when no name is given', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');
    const cleo = await running.join('Cleo');

    say(ada, 'invite cleo');
    say(ben, 'invite cleo');

    // Ben's is the most recent.
    say(cleo, 'accept');
    expect(running.engine.getGroup(cleo.id)?.leaderId).toBe(ben.id);
  });

  it('accepts the named one when a name is given', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');
    const cleo = await running.join('Cleo');

    say(ada, 'invite cleo');
    say(ben, 'invite cleo');

    // Named, so the older one is taken over the newer.
    say(cleo, 'accept ada');
    expect(running.engine.getGroup(cleo.id)?.leaderId).toBe(ada.id);
    expect(memberIds(running.engine, ada.id)).toEqual([ada.id, cleo.id]);
  });

  it('names the inviters when the name matches none of them', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');
    const cleo = await running.join('Cleo');

    say(ada, 'invite cleo');
    say(ben, 'invite cleo');

    expect(answerTo(cleo, 'accept zed')).toEqual([
      { type: 'error', content: "You have no invitation from 'zed'. Invitations from: Ben, Ada." },
    ]);
  });

  it('says so when nothing is pending', async () => {
    const running = await start();
    const ada = await running.join('Ada');

    expect(answerTo(ada, 'accept')).toEqual([
      { type: 'error', content: 'You have no pending invitation.' },
    ]);
    expect(answerTo(ada, 'decline')).toEqual([
      { type: 'error', content: 'You have no pending invitation.' },
    ]);
  });

  it('drops the other invitations to the acceptor once they join', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');
    const cleo = await running.join('Cleo');

    say(ada, 'invite cleo');
    say(ben, 'invite cleo');
    say(cleo, 'accept ada');
    say(cleo, 'leave');

    // Ben's went when she joined Ada, so leaving does not bring it back.
    expect(answerTo(cleo, 'accept ben')).toEqual([
      { type: 'error', content: 'You have no pending invitation.' },
    ]);
    // And Ben may invite her afresh: nothing of the old one is left standing.
    expect(answerTo(ben, 'invite cleo')).toEqual([
      { type: 'info', content: 'You invite Cleo to join your party.' },
    ]);
  });
});

describe('decline', () => {
  it('removes the invitation and tells the inviter', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');

    say(ada, 'invite ben');
    const adaLater = watch(ada);

    expect(answerTo(ben, 'decline')).toEqual([
      { type: 'info', content: "You decline Ada's invitation." },
    ]);
    expect(adaLater()).toEqual([{ type: 'info', content: 'Ben declines your invitation.' }]);
    expect(answerTo(ben, 'accept')).toEqual([
      { type: 'error', content: 'You have no pending invitation.' },
    ]);
    expect(running.engine.getGroup(ada.id)).toBeUndefined();
  });

  it('declines the named one and leaves the other standing', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');
    const cleo = await running.join('Cleo');

    say(ada, 'invite cleo');
    say(ben, 'invite cleo');
    say(cleo, 'decline ada');

    expect(contents(ada.client)).toContain('Cleo declines your invitation.');
    expect(contents(ben.client)).not.toContain('Cleo declines your invitation.');

    say(cleo, 'accept');
    expect(running.engine.getGroup(cleo.id)?.leaderId).toBe(ben.id);
  });
});

describe('invitations lapse', () => {
  it(`lapses after ${INVITE_PULSES} pulses, and both sides are told`, async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');

    const issuedAt = ROUND_PULSES * 10;
    pulse(running.engine, issuedAt);
    say(ada, 'invite ben');

    // The last round before its lapse leaves it standing.
    pulse(running.engine, issuedAt + INVITE_PULSES - ROUND_PULSES);
    expect(contents(ada.client)).not.toContain('Your invitation to Ben has lapsed.');

    pulse(running.engine, issuedAt + INVITE_PULSES);
    expect(contents(ada.client)).toContain('Your invitation to Ben has lapsed.');
    expect(contents(ben.client)).toContain("Ada's invitation has lapsed.");

    expect(answerTo(ben, 'accept')).toEqual([
      { type: 'error', content: 'You have no pending invitation.' },
    ]);
  });

  it('tells nobody twice', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    await running.join('Ben');

    say(ada, 'invite ben');
    pulse(running.engine, INVITE_PULSES);
    pulse(running.engine, INVITE_PULSES + ROUND_PULSES);

    const lapses = contents(ada.client).filter(
      (content) => content === 'Your invitation to Ben has lapsed.',
    );
    expect(lapses).toHaveLength(1);
  });
});

describe('leave', () => {
  it('refuses somebody in no party', async () => {
    const running = await start();
    const ada = await running.join('Ada');

    expect(answerTo(ada, 'leave')).toEqual([{ type: 'error', content: 'You are not in a party.' }]);
  });

  it('takes a member out and tells the rest', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');
    const cleo = await running.join('Cleo');

    partyUp(ada, ben, 'ben');
    partyUp(ada, cleo, 'cleo');
    const adaLater = watch(ada);
    const cleoLater = watch(cleo);

    expect(answerTo(ben, 'leave')).toEqual([{ type: 'info', content: 'You leave the party.' }]);
    expect(adaLater()).toEqual([{ type: 'info', content: 'Ben leaves the party.' }]);
    expect(cleoLater()).toEqual([{ type: 'info', content: 'Ben leaves the party.' }]);
    expect(memberIds(running.engine, ada.id)).toEqual([ada.id, cleo.id]);
    expect(running.engine.getGroup(ada.id)?.leaderId).toBe(ada.id);
  });

  it('passes the lead on when the leader leaves, and says who has it', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');
    const cleo = await running.join('Cleo');

    partyUp(ada, ben, 'ben');
    partyUp(ada, cleo, 'cleo');
    const benLater = watch(ben);

    expect(answerTo(ada, 'leave')).toEqual([{ type: 'info', content: 'You leave the party.' }]);
    expect(benLater()).toEqual([
      { type: 'info', content: 'Ada leaves the party.' },
      { type: 'info', content: 'Ben now leads the party.' },
    ]);
    expect(running.engine.getGroup(cleo.id)?.leaderId).toBe(ben.id);
    expect(running.engine.getGroup(ada.id)).toBeUndefined();
  });
});

describe('promote', () => {
  it('hands the lead to a member and tells the party', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');

    partyUp(ada, ben, 'ben');
    const benLater = watch(ben);

    expect(answerTo(ada, 'promote ben')).toEqual([
      { type: 'info', content: 'Ben now leads the party.' },
    ]);
    expect(benLater()).toEqual([{ type: 'info', content: 'Ben now leads the party.' }]);
    expect(running.engine.getGroup(ada.id)?.leaderId).toBe(ben.id);
  });

  it('is for the leader alone', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');

    partyUp(ada, ben, 'ben');

    expect(answerTo(ben, 'promote ben')).toEqual([
      { type: 'error', content: "Only the party's leader can promote. Ada leads your party." },
    ]);
    expect(running.engine.getGroup(ada.id)?.leaderId).toBe(ada.id);
  });

  it('names the members when the name is not one of them', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');
    await running.join('Cleo');

    partyUp(ada, ben, 'ben');

    expect(answerTo(ada, 'promote cleo')).toEqual([
      {
        type: 'error',
        content: "Nobody in your party answers to 'cleo'. In your party: Ada, Ben.",
      },
    ]);
  });

  it('answers a leader promoting themselves, and somebody in no party', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');
    const cleo = await running.join('Cleo');

    partyUp(ada, ben, 'ben');

    expect(answerTo(ada, 'promote ada')).toEqual([
      { type: 'info', content: 'You already lead the party.' },
    ]);
    expect(answerTo(cleo, 'promote ada')).toEqual([
      { type: 'error', content: 'You are not in a party.' },
    ]);
  });
});

describe('gsay', () => {
  it('reaches every member wherever they stand, and nobody else', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');
    const cleo = await running.join('Cleo');

    partyUp(ada, ben, 'ben');
    say(ben, 'north');
    expect(running.engine.getPlayerRoomId(ben.id)).toBe('tavern');

    const benLater = watch(ben);
    const cleoLater = watch(cleo);
    const line = { type: 'dialogue', from: 'Ada', content: 'meet me at the fountain' };

    expect(answerTo(ada, 'gsay meet me at the fountain')).toEqual([line]);
    expect(benLater()).toEqual([line]);
    // Standing beside Ada and still not reached: she is not in the party.
    expect(running.engine.getPlayerRoomId(cleo.id)).toBe('town-square');
    expect(cleoLater()).toEqual([]);

    expect(answerTo(ben, 'gtell on my way')).toEqual([
      { type: 'dialogue', from: 'Ben', content: 'on my way' },
    ]);
  });

  it('refuses somebody in no party, and asks what to say', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');

    expect(answerTo(ada, 'gsay hello')).toEqual([
      { type: 'error', content: 'You are not in a party.' },
    ]);

    partyUp(ada, ben, 'ben');
    expect(answerTo(ada, 'gsay')).toEqual([
      { type: 'error', content: 'Tell your party what? Try: gsay hello.' },
    ]);
  });
});

describe('leaving the game', () => {
  it('tells the party when a member quits, and not the one quitting', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');

    partyUp(ada, ben, 'ben');
    const adaLater = watch(ada);
    const benLater = watch(ben);

    say(ben, 'quit');
    await settle();

    expect(adaLater()).toContainEqual({ type: 'system', content: 'Ben has left the game.' });
    expect(benLater().map((output) => output.content)).not.toContain('Ben has left the game.');
    expect(memberIds(running.engine, ada.id)).toEqual([ada.id]);
  });

  it('tells the party when a member disconnects', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');

    partyUp(ada, ben, 'ben');
    const adaLater = watch(ada);

    ben.client.close();
    await settle();

    expect(adaLater()).toContainEqual({ type: 'system', content: 'Ben has left the game.' });
  });

  it('clears every invitation the leaver sent or received', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');
    const cleo = await running.join('Cleo');

    // Ben invites Cleo and is invited by Ada, then goes.
    say(ben, 'invite cleo');
    say(ada, 'invite ben');
    say(ben, 'quit');
    await settle();

    expect(answerTo(cleo, 'accept')).toEqual([
      { type: 'error', content: 'You have no pending invitation.' },
    ]);

    // Silently: neither side is told of a lapse later, since nothing is left.
    pulse(running.engine, INVITE_PULSES);
    expect(contents(ada.client)).not.toContain('Your invitation to Ben has lapsed.');
    expect(contents(cleo.client)).not.toContain("Ben's invitation has lapsed.");

    // Ben is back as a fresh session and Ada may invite him again.
    const benAgain = await running.join('Ben');
    expect(answerTo(ada, 'invite ben')).toEqual([
      { type: 'info', content: 'You invite Ben to join your party.' },
    ]);
    expect(contents(benAgain.client)).toContain(
      'Ada invites you to join their party. Type accept or decline.',
    );
  });
});

describe('follow', () => {
  it('toggles on and off, naming the leader', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');

    partyUp(ada, ben, 'ben');

    expect(answerTo(ben, 'follow')).toEqual([
      { type: 'info', content: "You now follow the party's leader, Ada." },
    ]);
    expect(answerTo(ben, 'follow')).toEqual([{ type: 'info', content: 'You stop following.' }]);
    expect(answerTo(ben, 'follow')).toEqual([
      { type: 'info', content: "You now follow the party's leader, Ada." },
    ]);
  });

  it('refuses somebody in no party, and the leader', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');
    const cleo = await running.join('Cleo');

    partyUp(ada, ben, 'ben');

    expect(answerTo(cleo, 'follow')).toEqual([
      { type: 'error', content: 'You are not in a party.' },
    ]);
    expect(answerTo(ada, 'follow')).toEqual([{ type: 'error', content: 'You lead the party.' }]);
  });

  it('brings a follower standing beside the leader, and leaves the rest', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');
    const cleo = await running.join('Cleo');

    partyUp(ada, ben, 'ben');
    partyUp(ada, cleo, 'cleo');
    say(ben, 'follow');
    const benLater = watch(ben);
    const cleoLater = watch(cleo);

    expect(answerTo(ada, 'north')).toEqual([{ type: 'narrative', content: 'Tavern' }]);

    expect(running.engine.getPlayerRoomId(ben.id)).toBe('tavern');
    expect(benLater()).toEqual([
      { type: 'narrative', content: 'Tavern' },
      { type: 'info', content: 'You follow Ada.' },
    ]);

    // In the party and in the room, and not following: staying is the default.
    expect(running.engine.getPlayerRoomId(cleo.id)).toBe('town-square');
    expect(cleoLater().map((output) => output.content)).not.toContain('You follow Ada.');
  });

  it('leaves a follower standing in another room where they are', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');

    partyUp(ada, ben, 'ben');
    say(ben, 'follow');

    // A follower's own step takes nobody along: they do not lead.
    say(ben, 'north');
    expect(running.engine.getPlayerRoomId(ben.id)).toBe('tavern');
    expect(running.engine.getPlayerRoomId(ada.id)).toBe('town-square');

    const benLater = watch(ben);
    say(ada, 'east');

    expect(running.engine.getPlayerRoomId(ada.id)).toBe('forest-path');
    expect(running.engine.getPlayerRoomId(ben.id)).toBe('tavern');
    expect(benLater()).toEqual([]);

    // Still following, for the next time the two stand together.
    expect(answerTo(ben, 'follow')).toEqual([{ type: 'info', content: 'You stop following.' }]);
  });

  it('leaves a follower who is fighting behind, and tells them', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');

    partyUp(ada, ben, 'ben');
    say(ben, 'follow');
    say(ada, 'east');
    expect(running.engine.getPlayerRoomId(ben.id)).toBe('forest-path');

    say(ben, 'attack cave rat');
    expect(isFighting(ben.id, running.engine)).toBe(true);

    const benLater = watch(ben);
    say(ada, 'west');

    expect(running.engine.getPlayerRoomId(ada.id)).toBe('town-square');
    expect(running.engine.getPlayerRoomId(ben.id)).toBe('forest-path');
    expect(benLater()).toEqual([{ type: 'combat', content: 'You stay behind to fight.' }]);
    // Staying behind is not walking away, so the fight goes on.
    expect(isFighting(ben.id, running.engine)).toBe(true);
  });

  it('leaves a follower who is down and waiting on the recovery room, silently', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');

    say(ada, 'north');
    say(ben, 'north');

    // The window reached the way a restart reaches it, as the consumables suite
    // does: the stored mark, honoured on the next join. Joining is a hook, so the
    // move to the recovery room waits for a pulse that never comes here.
    expect(running.engine.setPlayerValue(ben.id, 'recovering', true)).toEqual({ status: 'set' });
    say(ben, 'quit');
    await settle();
    const benAgain = await running.join('Ben');
    expect(benAgain.id).toBe(ben.id);
    expect(isRecovering(benAgain.id, running.engine)).toBe(true);
    expect(running.engine.getPlayerRoomId(benAgain.id)).toBe('tavern');

    partyUp(ada, benAgain, 'ben');
    say(benAgain, 'follow');
    const benLater = watch(benAgain);

    say(ada, 'south');

    expect(running.engine.getPlayerRoomId(ada.id)).toBe('town-square');
    expect(running.engine.getPlayerRoomId(benAgain.id)).toBe('tavern');
    expect(benLater()).toEqual([]);
    // Still following, for when they are back on their feet.
    expect(answerTo(benAgain, 'follow')).toEqual([
      { type: 'info', content: 'You stop following.' },
    ]);
  });

  it('moves each follower once, in join order, and never through a step', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');
    const cleo = await running.join('Cleo');

    partyUp(ada, ben, 'ben');
    partyUp(ada, cleo, 'cleo');
    say(cleo, 'follow');
    say(ben, 'follow');
    const benLater = watch(ben);
    const cleoLater = watch(cleo);
    const moves = vi.spyOn(running.engine, 'movePlayer');

    say(ada, 'east');

    expect(moves.mock.calls).toEqual([
      [ada.id, 'east', { announce: true }],
      [ben.id, 'east', { announce: true }],
      [cleo.id, 'east', { announce: true }],
    ]);
    for (const [person, later] of [
      [ben, benLater],
      [cleo, cleoLater],
    ] as const) {
      expect(running.engine.getPlayerRoomId(person.id)).toBe('forest-path');
      const arrivals = later().filter(
        (output) => output.type === 'narrative' && output.content === 'Forest Path',
      );
      expect(arrivals).toHaveLength(1);
      expect(later()).toContainEqual({ type: 'info', content: 'You follow Ada.' });
    }
  });

  it('moves nobody when the leader walks into a wall', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');

    partyUp(ada, ben, 'ben');
    say(ben, 'follow');
    const benLater = watch(ben);

    expect(answerTo(ada, 'south')[0]?.type).toBe('error');
    expect(running.engine.getPlayerRoomId(ben.id)).toBe('town-square');
    expect(benLater()).toEqual([]);
  });

  it('brings nobody along when the world moves the leader', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');

    partyUp(ada, ben, 'ben');
    say(ben, 'follow');

    expect(running.engine.movePlayerTo(ada.id, 'tavern').status).toBe('moved');
    expect(running.engine.getPlayerRoomId(ben.id)).toBe('town-square');
  });

  it('stops once the follower leaves the party, and a later party starts afresh', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');

    partyUp(ada, ben, 'ben');
    say(ben, 'follow');
    say(ben, 'leave');
    partyUp(ada, ben, 'ben');

    say(ada, 'north');
    expect(running.engine.getPlayerRoomId(ben.id)).toBe('town-square');
    expect(answerTo(ben, 'follow')).toEqual([
      { type: 'info', content: "You now follow the party's leader, Ada." },
    ]);
  });

  it('never drags a member promoted while following, and lets the old leader follow', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');

    partyUp(ada, ben, 'ben');
    say(ben, 'follow');

    // Handed over and straight back, with no step in between: Ben's follow
    // from before he led went with the lead, so Ada walks off alone.
    say(ada, 'promote ben');
    say(ben, 'promote ada');
    say(ada, 'north');
    expect(running.engine.getPlayerRoomId(ada.id)).toBe('tavern');
    expect(running.engine.getPlayerRoomId(ben.id)).toBe('town-square');

    say(ada, 'south');
    say(ada, 'promote ben');

    // The old leader may follow the new one, and is brought by his step.
    expect(answerTo(ada, 'follow')).toEqual([
      { type: 'info', content: "You now follow the party's leader, Ben." },
    ]);
    say(ben, 'north');
    expect(running.engine.getPlayerRoomId(ben.id)).toBe('tavern');
    expect(running.engine.getPlayerRoomId(ada.id)).toBe('tavern');
    expect(contents(ada.client)).toContain('You follow Ben.');
  });

  it('is forgotten when the follower leaves the game', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');

    partyUp(ada, ben, 'ben');
    say(ben, 'follow');
    say(ben, 'quit');
    await settle();

    // The same player back in a fresh session, in a fresh party with Ada.
    const benAgain = await running.join('Ben');
    expect(benAgain.id).toBe(ben.id);
    partyUp(ada, benAgain, 'ben');

    say(ada, 'north');
    expect(running.engine.getPlayerRoomId(benAgain.id)).toBe('town-square');
    expect(answerTo(benAgain, 'follow')).toEqual([
      { type: 'info', content: "You now follow the party's leader, Ada." },
    ]);
  });
});

// ── Assisting in a fight ─────────────────────────────

// What Math.random must return for the low and the high end of a range, as the
// combat suite has them: a player hits 4 to 8 and a goblin 3 to 6, so 0 gives 4
// and 3, and just under 1 gives 8 and 6. For the pick among a creature's
// attackers, 0 is the first whose fight began and just under 1 the last.
const LOW = 0;
const HIGH = 0.9999;

const FULL_HEALTH = 100;
const GOBLIN_HEALTH = 20;

// One combat round, the world's own pulse hook called with a pulse it completes.
function round(engine: GameEngine): void {
  pulse(engine, ROUND_PULSES);
}

// Math.random as a queue, as the combat suite stubs it: each call takes the
// next value, and once the queue is spent every call returns 0. Restored by
// afterEach.
function stubRandom(...values: number[]): void {
  let index = 0;
  vi.spyOn(Math, 'random').mockImplementation(() => {
    const value = values[index] ?? 0;
    index += 1;
    return value;
  });
}

// East of the town square, then northeast, which is where the goblin stands.
function toCave(running: IRunning, person: IPerson): void {
  say(person, 'east');
  say(person, 'northeast');
  expect(running.engine.getPlayerRoomId(person.id)).toBe('dark-cave');
}

function goblinHealth(engine: GameEngine): unknown {
  return engine.getCharacterValue('goblin', 'health');
}

function playerHealth(engine: GameEngine, playerId: string): unknown {
  const vitals = engine.getPlayerValue(playerId, 'vitals');
  if (typeof vitals !== 'object' || vitals === null) {
    return undefined;
  }
  return Object.entries(vitals).find(([key]) => key === 'health')?.[1];
}

function ofType(lines: readonly GameOutput[], type: GameOutput['type']): string[] {
  return lines.filter((line) => line.type === type).map((line) => line.content);
}

describe('assist', () => {
  it("joins the leader's fight when no name is given, and says so on both sides", async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');

    partyUp(ada, ben, 'ben');
    toCave(running, ada);
    toCave(running, ben);
    say(ada, 'attack goblin');
    const adaLater = watch(ada);

    expect(ofType(answerTo(ben, 'assist'), 'combat')).toEqual([
      'You join Ada against the Goblin.',
    ]);
    expect(ofType(adaLater(), 'combat')).toEqual(['Ben joins Ada against the Goblin.']);
    expect(isFighting(ben.id, running.engine)).toBe(true);
    expect(targetOf(ben.id, running.engine)).toEqual({ id: 'goblin', name: 'Goblin' });
  });

  it('joins a member by name, who need not lead', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');
    const cleo = await running.join('Cleo');

    partyUp(ada, ben, 'ben');
    partyUp(ada, cleo, 'cleo');
    for (const person of [ada, ben, cleo]) {
      toCave(running, person);
    }
    say(ben, 'attack goblin');

    expect(ofType(answerTo(ada, 'assist ben'), 'combat')).toEqual([
      'You join Ben against the Goblin.',
    ]);
    // A prefix, as every name this world reads may be.
    expect(ofType(answerTo(cleo, 'assist BE'), 'combat')).toEqual([
      'You join Ben against the Goblin.',
    ]);
    expect(isFighting(ada.id, running.engine)).toBe(true);
    expect(isFighting(cleo.id, running.engine)).toBe(true);
  });

  it('answers a second assist as a fight already under way', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');

    partyUp(ada, ben, 'ben');
    toCave(running, ada);
    toCave(running, ben);
    say(ada, 'attack goblin');
    say(ben, 'assist');

    expect(ofType(answerTo(ben, 'assist ada'), 'info')).toEqual([
      'You are already fighting the Goblin.',
    ]);
  });

  it('turns from another creature to the member, and says so', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');

    partyUp(ada, ben, 'ben');
    say(ada, 'east');
    say(ben, 'east');
    expect(running.engine.getPlayerRoomId(ben.id)).toBe('forest-path');

    say(ada, 'attack cave rat');
    expect(targetOf(ada.id, running.engine)?.id).toBe('cave-rat');
    expect(beginFight(ben.id, 'cave-rat#2', running.engine)).toEqual({ status: 'started' });
    const adaLater = watch(ada);

    expect(ofType(answerTo(ben, 'assist ada'), 'combat')).toEqual([
      'You turn to help Ada against the Cave Rat.',
    ]);
    expect(ofType(adaLater(), 'combat')).toEqual([
      'Ben turns to help Ada against the Cave Rat.',
    ]);
    expect(targetOf(ben.id, running.engine)?.id).toBe('cave-rat');
  });
});

describe('assist: refusals', () => {
  it('refuses somebody in no party, even beside a fight', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');

    toCave(running, ada);
    toCave(running, ben);
    say(ben, 'attack goblin');

    expect(ofType(answerTo(ada, 'assist ben'), 'error')).toEqual(['You are not in a party.']);
    expect(isFighting(ada.id, running.engine)).toBe(false);
  });

  it('refuses a member who is fighting nothing', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');

    partyUp(ada, ben, 'ben');
    toCave(running, ada);
    toCave(running, ben);

    expect(ofType(answerTo(ben, 'assist'), 'error')).toEqual(['Ada is not fighting anything.']);
    expect(ofType(answerTo(ada, 'assist ben'), 'error')).toEqual([
      'Ben is not fighting anything.',
    ]);
    expect(isFighting(ben.id, running.engine)).toBe(false);
  });

  it('names the members here when the name is none of them', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');
    const cleo = await running.join('Cleo');

    partyUp(ada, ben, 'ben');
    partyUp(ada, cleo, 'cleo');
    toCave(running, ada);
    toCave(running, ben);
    say(ada, 'attack goblin');

    // Cleo is in the party and in the town square, so she is not listed.
    expect(ofType(answerTo(ben, 'assist zed'), 'error')).toEqual([
      "Nobody in your party here answers to 'zed'. In your party here: Ada.",
    ]);
  });

  it('refuses an assist of yourself', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');

    partyUp(ada, ben, 'ben');
    toCave(running, ada);
    toCave(running, ben);
    say(ben, 'attack goblin');

    expect(ofType(answerTo(ben, 'assist ben'), 'error')).toEqual([
      'You cannot assist yourself.',
    ]);
  });

  it('asks the leader whom to assist when no name is given, naming the members here', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');

    partyUp(ada, ben, 'ben');
    toCave(running, ada);
    toCave(running, ben);
    say(ben, 'attack goblin');

    expect(ofType(answerTo(ada, 'assist'), 'error')).toEqual([
      'Assist whom? In your party here: Ben.',
    ]);
    expect(isFighting(ada.id, running.engine)).toBe(false);
  });

  it('cannot reach a member fighting in another room', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');

    partyUp(ada, ben, 'ben');
    toCave(running, ada);
    say(ada, 'attack goblin');
    expect(running.engine.getPlayerRoomId(ben.id)).toBe('town-square');

    expect(ofType(answerTo(ben, 'assist ada'), 'error')).toEqual([
      "Nobody in your party here answers to 'ada'. Nobody else in your party is here.",
    ]);
    expect(ofType(answerTo(ben, 'assist'), 'error')).toEqual([
      'Ada is not here. Nobody else in your party is here.',
    ]);
    expect(isFighting(ben.id, running.engine)).toBe(false);
  });
});

describe('fighting together', () => {
  it('lets both attackers land their blow in one round', async () => {
    const running = await start();
    const ada = await running.join('Ada');
    const ben = await running.join('Ben');

    partyUp(ada, ben, 'ben');
    toCave(running, ada);
    toCave(running, ben);
    say(ada, 'attack goblin');
    say(ben, 'assist');
    const adaLater = watch(ada);
    const benLater = watch(ben);
    // Ada's roll, Ben's roll, the pick, the goblin's roll.
    stubRandom(LOW, HIGH, LOW, LOW);

    round(running.engine);

    expect(goblinHealth(running.engine)).toBe(GOBLIN_HEALTH - 4 - 8);
    expect(ofType(adaLater(), 'combat')).toEqual(
      expect.arrayContaining(['You land a blow on the Goblin.', 'Ben hits the Goblin.']),
    );
    expect(ofType(benLater(), 'combat')).toEqual(
      expect.arrayContaining(['Ada hits the Goblin.', 'You land a blow on the Goblin.']),
    );
  });

  it.each([
    ['the first whose fight began', LOW, 0],
    ['the last whose fight began', HIGH, 2],
  ] as const)(
    'has the creature hit exactly one of them, %s when the pick says so',
    async (_who, pick, victim) => {
      const running = await start();
      const ada = await running.join('Ada');
      const ben = await running.join('Ben');
      const cleo = await running.join('Cleo');
      const party = [ada, ben, cleo];

      partyUp(ada, ben, 'ben');
      partyUp(ada, cleo, 'cleo');
      for (const person of party) {
        toCave(running, person);
      }
      say(ada, 'attack goblin');
      say(ben, 'assist');
      say(cleo, 'assist');
      const later = party.map((person) => watch(person));
      // Three player rolls, then the one pick, then the one goblin roll.
      stubRandom(LOW, LOW, LOW, pick, LOW);

      round(running.engine);

      party.forEach((person, index) => {
        const struck = ofType(later[index]?.() ?? [], 'combat').includes(
          'The Goblin lands a blow on you.',
        );
        expect(struck).toBe(index === victim);
        expect(playerHealth(running.engine, person.id)).toBe(
          index === victim ? FULL_HEALTH - 3 : FULL_HEALTH,
        );
      });
    },
  );

  it.each([
    ['the one who began the fight', 4, [LOW], 0],
    ['the one who joined it', 6, [LOW, LOW], 1],
  ] as const)(
    'ends both fights on a kill by %s, and neither strikes again',
    async (_who, health, rolls, killer) => {
      const running = await start();
      const ada = await running.join('Ada');
      const ben = await running.join('Ben');
      const pair = [ada, ben];

      partyUp(ada, ben, 'ben');
      toCave(running, ada);
      toCave(running, ben);
      expect(running.engine.setCharacterValue('goblin', 'health', health)).toEqual({
        status: 'set',
      });
      say(ada, 'attack goblin');
      say(ben, 'assist');
      const later = pair.map((person) => watch(person));
      stubRandom(...rolls);

      round(running.engine);

      expect(goblinHealth(running.engine)).toBe(0);
      expect(ofType(later[killer]?.() ?? [], 'combat')).toContain('You bring the Goblin down.');
      for (const person of pair) {
        expect(isFighting(person.id, running.engine)).toBe(false);
        expect(playerHealth(running.engine, person.id)).toBe(FULL_HEALTH);
      }

      // The round after: nobody is fighting anything, so nobody is told of a blow.
      const after = pair.map((person) => watch(person));
      round(running.engine);

      for (const read of after) {
        expect(ofType(read(), 'combat')).toEqual([]);
      }
    },
  );
});
