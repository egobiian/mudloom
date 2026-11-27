import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { IRoomState, JsonValue } from '@mudloom/shared';

import { GameEngine } from '../packages/server/src/engine/GameEngine.ts';
import type { ILogger } from '../packages/server/src/logging/logger.ts';
import type { ServerMessage } from '../packages/server/src/net/transport.ts';
import type { IStores } from '../packages/server/src/persistence/stores.ts';
import { startFight } from '../game/behaviour/combat.ts';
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
// quest: who gives it, how it moves on, and what it pays.
const gamePath = join(import.meta.dirname, '..', 'game');

// A pulse period the engine's own timer never reaches, so every round in this
// file is one the test hands to the world's hook itself.
const IDLE_PULSE_MS = 2_000_000_000;

const LOW = 0;
const HIGH = 0.9999;

const TAVERN = 'tavern';
const HOLLOW = 'great-hollow';
const KEY = 'quest:hollow';

// Written out by hand, as the world writes them, so a change to the world's
// files cannot make this suite agree with itself.
const OFFER =
  'You have the look of somebody who goes where other people will not, so ' +
  'I will ask you and not the drinkers. Past the forest path there is a cave, and at the bottom ' +
  'of it lives the thing they call the Ogre. Half the people who used ' +
  'to sit at these tables went down after it, and none of them came back ' +
  'up. Put it down and I will pay you 150 gold, and stand you ' +
  'a cup for as long as you care to drink. Take friends; nobody does that ' +
  'one alone.';
const WAITING =
  'The Ogre is still down there, then. Do not go looking for it ' +
  'with an empty pack: the old merchant on the square ' +
  'sells draughts, and you will want more than one.';
const PAYING =
  'The Ogre, dead. I had stopped thinking I would hear anybody say ' +
  'it. Here, this is what I promised, and the cup is yours whenever you ' +
  'want it.';
const DONE =
  'You have been paid, and every time you walk in here the room goes quiet ' +
  'for you. Sit down; that cup is still yours.';
const CONFUSED =
  'I had something written down against your name, and I cannot make ' +
  'sense of it now. Leave it with me; I will not guess at what it said.';
const CREDIT_LINE =
  'The Ogre will trouble the cave no longer. The tavern will want to hear it from you.';

const NOT_STARTED = 'Not taken up. The Tavern Keeper in the Tavern has work going; try: interact keeper.';
const ACCEPTED_TEXT =
  'Taken up. The Ogre still holds the hollow at the bottom of the cave.';
const SLAIN_TEXT = 'The Ogre is dead. Go back to the tavern and say so.';
const REWARDED_TEXT = 'Done. The Ogre is dead and you have been paid for it.';
const UNREADABLE_TEXT = 'There is no readable record of this quest.';
const TITLE = 'The Thing in the Hollow';

function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

const engines: GameEngine[] = [];
const clients: IMemoryClient[] = [];
const directories: string[] = [];

afterEach(async () => {
  // First, so a stubbed Math.random is never left behind by a failing test.
  vi.restoreAllMocks();

  for (const client of clients.splice(0)) {
    client.close();
  }
  for (const engine of engines.splice(0)) {
    await engine.stop();
  }
  for (const dir of directories.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

interface IPlayer {
  readonly client: IMemoryClient;
  readonly id: string;
}

interface IRunning {
  readonly engine: GameEngine;
  readonly errors: string[];
  join(username: string): Promise<IPlayer>;
}

interface IStartOptions {
  readonly stores?: IStores;
  readonly reconnectGracePulses?: number;
}

async function start(options: IStartOptions = {}): Promise<IRunning> {
  const errors: string[] = [];
  const logger: ILogger = {
    ...silentLogger,
    error: (message, data) => {
      errors.push(`${message} ${JSON.stringify(data ?? {})}`);
    },
  };
  const transport = new MemoryTransport();
  const engine = new GameEngine({
    name: 'Demo Quest Test World',
    gamePath,
    logger,
    stores: options.stores ?? makeSqliteStores({ dbPath: ':memory:', logger: silentLogger }),
    transports: [transport],
    pulseMs: IDLE_PULSE_MS,
    ...(options.reconnectGracePulses === undefined
      ? {}
      : { reconnectGracePulses: options.reconnectGracePulses }),
  });
  engines.push(engine);
  await engine.loadWorld();
  await engine.start();

  return {
    engine,
    errors,
    async join(username) {
      const client = transport.connect();
      clients.push(client);
      client.send({ type: 'player:join', username });
      await settle();
      const welcome = client.received.find((message) => message.type === 'game:welcome');
      if (welcome === undefined || welcome.type !== 'game:welcome') {
        throw new Error('Expected a game:welcome.');
      }
      return { client, id: welcome.data.playerId };
    },
  };
}

function say(player: IPlayer, input: string): void {
  player.client.send({ type: 'player:command', input });
}

interface IOutput {
  readonly type: string;
  readonly content: string;
  readonly from?: string;
}

function outputs(player: IPlayer, from = 0): IOutput[] {
  return player.client.received.slice(from).flatMap((message: ServerMessage) =>
    message.type === 'game:output' ? [message.data] : [],
  );
}

function mark(player: IPlayer): number {
  return player.client.received.length;
}

// What a command answered with, as the outputs it caused.
function answerTo(player: IPlayer, input: string): IOutput[] {
  const from = mark(player);
  say(player, input);
  return outputs(player, from);
}

function stageOf(engine: GameEngine, player: IPlayer): JsonValue | undefined {
  return engine.getPlayerValue(player.id, KEY);
}

function numberOf(engine: GameEngine, player: IPlayer, key: string): JsonValue | undefined {
  return engine.getPlayerValue(player.id, key);
}

function roomOf(engine: GameEngine, roomId: string): IRoomState {
  const room = engine.getRoom(roomId);
  if (room === undefined) {
    throw new Error(`Expected ${roomId} to exist.`);
  }
  return room;
}

function put(engine: GameEngine, player: IPlayer, key: string, value: JsonValue): void {
  expect(engine.setPlayerValue(player.id, key, value)).toEqual({ status: 'set' });
}

function goTo(engine: GameEngine, player: IPlayer, roomId: string): void {
  expect(engine.movePlayerTo(player.id, roomId)).toMatchObject({ status: 'moved' });
}

// A player standing in the tavern.
async function inTavern(running: IRunning, username: string): Promise<IPlayer> {
  const player = await running.join(username);
  goTo(running.engine, player, TAVERN);
  return player;
}

// A player standing in the tavern who has taken the job up through the keeper.
async function accepted(running: IRunning, username: string): Promise<IPlayer> {
  const player = await inTavern(running, username);
  say(player, 'interact keeper');
  expect(stageOf(running.engine, player)).toBe('accepted');
  return player;
}

function stubRandom(...values: number[]): void {
  let index = 0;
  vi.spyOn(Math, 'random').mockImplementation(() => {
    const value = values[index] ?? 0;
    index += 1;
    return value;
  });
}

function form(running: IRunning, players: readonly IPlayer[]): void {
  const [leader, ...rest] = players;
  if (leader === undefined) {
    throw new Error('A party needs somebody to lead it.');
  }
  const group = running.engine.createGroup(leader.id);
  if (group.status !== 'created') {
    throw new Error(`Could not create the party: ${group.status}`);
  }
  for (const member of rest) {
    expect(running.engine.joinGroup(member.id, group.group.id).status).toBe('joined');
  }
}

// The ogre one blow from zero, felled by the killer in the next round. The draw
// after the blow is the loot roll, set so that nothing needs picking up.
function fellOgre(engine: GameEngine, killer: IPlayer): void {
  expect(engine.setCharacterValue('ogre', 'health', 4)).toEqual({ status: 'set' });
  expect(startFight(killer.id, 'ogre', engine)).toEqual({ status: 'started' });
  stubRandom(LOW, HIGH);
  world.onPulse?.(ROUND_PULSES, engine);
  vi.mocked(Math.random).mockRestore();
  expect(engine.getCharacterRoomId('ogre')).toBeUndefined();
}

async function killerInHollow(running: IRunning, username: string): Promise<IPlayer> {
  const player = await accepted(running, username);
  goTo(running.engine, player, HOLLOW);
  return player;
}

// A player who has taken the job up and brought the ogre down, back in the
// tavern and owed the reward.
async function slain(running: IRunning, username: string): Promise<IPlayer> {
  const player = await killerInHollow(running, username);
  fellOgre(running.engine, player);
  expect(stageOf(running.engine, player)).toBe('slain');
  goTo(running.engine, player, TAVERN);
  return player;
}

function dialogue(player: IPlayer, from = 0): IOutput[] {
  return outputs(player, from).filter((output) => output.type === 'dialogue');
}

function questText(player: IPlayer): IOutput[] {
  return answerTo(player, 'quest');
}

describe('the tavern keeper', () => {
  it('stands in the tavern, named and described for a player', async () => {
    const running = await start();

    const [keeper, ...others] = roomOf(running.engine, TAVERN).npcs ?? [];

    expect(others).toEqual([]);
    expect(keeper).toMatchObject({
      id: 'tavern-keeper',
      name: 'Tavern Keeper',
      description: expect.stringContaining('counter'),
    });
    expect(running.engine.getCharacterRoomId('tavern-keeper')).toBe(TAVERN);
  });

  it('keeps her lines, quest and reward out of anything a client is sent', async () => {
    const running = await start();
    const player = await inTavern(running, 'Ari');

    const projected = JSON.stringify([
      roomOf(running.engine, TAVERN),
      ...player.client.received.flatMap((message: ServerMessage) =>
        message.type === 'room:update' ? [message.data] : [],
      ),
    ]);

    expect(projected).not.toMatch(/questLines|quest:|150|200|hollow|trouble the cave/i);
    expect(projected).not.toContain('sense of it');
    expect(projected).not.toContain('onInteract');
  });
});

describe('each stage of the keeper', () => {
  it('offers the job to a player with no record and says it as dialogue from her', async () => {
    const running = await start();
    const player = await inTavern(running, 'Bea');

    expect(answerTo(player, 'interact keeper')).toEqual([
      { type: 'dialogue', content: OFFER, from: 'Tavern Keeper' },
    ]);
    expect(stageOf(running.engine, player)).toBe('accepted');
  });

  it('writes accepted exactly once however many times she is spoken to', async () => {
    const running = await start();
    const player = await inTavern(running, 'Cal');
    const writes = vi.spyOn(running.engine, 'setPlayerValue');

    say(player, 'interact keeper');
    say(player, 'interact keeper');
    say(player, 'interact keeper');

    const questWrites = writes.mock.calls.filter(([, key]) => key === KEY);
    expect(questWrites).toEqual([[player.id, KEY, 'accepted']]);
  });

  it('says she is still waiting to a player at accepted, and changes nothing', async () => {
    const running = await start();
    const player = await accepted(running, 'Dov');

    expect(answerTo(player, 'interact keeper')).toEqual([
      { type: 'dialogue', content: WAITING, from: 'Tavern Keeper' },
    ]);
    expect(stageOf(running.engine, player)).toBe('accepted');
    expect(numberOf(running.engine, player, 'experience')).not.toBe(200);
  });

  it('thanks a player at rewarded and pays nothing', async () => {
    const running = await start();
    const player = await inTavern(running, 'Eli');
    put(running.engine, player, KEY, 'rewarded');
    put(running.engine, player, 'experience', 520);
    put(running.engine, player, 'gold', 7);

    expect(answerTo(player, 'interact keeper')).toEqual([
      { type: 'dialogue', content: DONE, from: 'Tavern Keeper' },
    ]);
    expect(stageOf(running.engine, player)).toBe('rewarded');
    expect(numberOf(running.engine, player, 'experience')).toBe(520);
    expect(numberOf(running.engine, player, 'gold')).toBe(7);
  });
});

describe('the quest command', () => {
  it('tells a player who has not started where to find the keeper', async () => {
    const running = await start();
    const player = await running.join('Fay');

    expect(questText(player)).toEqual([
      { type: 'narrative', content: `${TITLE}\n${NOT_STARTED}` },
    ]);
    expect(stageOf(running.engine, player)).toBeUndefined();
  });

  it('drops the place from the hint when the keeper stands nowhere', async () => {
    const running = await start();
    const player = await running.join('Gus');

    expect(running.engine.removeCharacter('tavern-keeper')).toBeDefined();

    expect(questText(player)).toEqual([
      {
        type: 'narrative',
        content: `${TITLE}\nNot taken up. The Tavern Keeper has work going; try: interact keeper.`,
      },
    ]);
  });

  it('describes each stage from anywhere', async () => {
    const running = await start();
    const player = await running.join('Hal');
    const cases = [
      ['accepted', ACCEPTED_TEXT],
      ['slain', SLAIN_TEXT],
      ['rewarded', REWARDED_TEXT],
    ] as const;

    for (const [stage, text] of cases) {
      put(running.engine, player, KEY, stage);
      expect(questText(player)).toEqual([{ type: 'narrative', content: `${TITLE}\n${text}` }]);
    }
  });

  it('is listed by help and has no alias', async () => {
    const running = await start();
    const player = await running.join('Ida');

    const listing = answerTo(player, 'help').at(-1)?.content ?? '';

    expect(listing).toMatch(/^\s+quest\s+Show how far you have got with the quest\.$/m);
    expect(answerTo(player, 'q')).not.toEqual([{ type: 'narrative', content: expect.stringContaining(TITLE) }]);
  });
});

describe('the ogre falling', () => {
  it('gives no credit to a player who has not taken the job up', async () => {
    const running = await start();
    const player = await running.join('Jo');
    goTo(running.engine, player, HOLLOW);
    const from = mark(player);

    fellOgre(running.engine, player);

    expect(stageOf(running.engine, player)).toBeUndefined();
    expect(outputs(player, from).map((output) => output.content)).not.toContain(CREDIT_LINE);

    // And the offer afterwards is a start, not a claim.
    goTo(running.engine, player, TAVERN);
    expect(answerTo(player, 'interact keeper')[0]?.content).toBe(OFFER);
    expect(stageOf(running.engine, player)).toBe('accepted');
  });

  it('credits a killer at accepted, saying so last, as narrative, after the rewards', async () => {
    const running = await start();
    const killer = await killerInHollow(running, 'Kit');
    const from = mark(killer);

    fellOgre(running.engine, killer);

    expect(stageOf(running.engine, killer)).toBe('slain');
    const told = outputs(killer, from);
    expect(told.at(-1)).toEqual({ type: 'narrative', content: CREDIT_LINE });
    expect(told.filter((output) => output.content === CREDIT_LINE)).toHaveLength(1);
    expect(told.map((output) => output.content).slice(-3)).toEqual([
      'You reach level 4.',
      'You gain 100 gold.',
      CREDIT_LINE,
    ]);
  });

  it('credits a party member in the hollow, and not a member elsewhere or an ungrouped bystander', async () => {
    const running = await start();
    const killer = await killerInHollow(running, 'Lou');
    const mate = await killerInHollow(running, 'Mia');
    const away = await accepted(running, 'Ned');
    const bystander = await killerInHollow(running, 'Oz');
    form(running, [killer, mate, away]);
    const awayFrom = mark(away);
    const bystanderFrom = mark(bystander);
    const mateFrom = mark(mate);

    fellOgre(running.engine, killer);

    expect(stageOf(running.engine, killer)).toBe('slain');
    expect(stageOf(running.engine, mate)).toBe('slain');
    expect(stageOf(running.engine, away)).toBe('accepted');
    expect(stageOf(running.engine, bystander)).toBe('accepted');
    expect(outputs(mate, mateFrom).map((output) => output.content)).toContain(CREDIT_LINE);
    expect(outputs(away, awayFrom).map((output) => output.content)).not.toContain(CREDIT_LINE);
    expect(outputs(bystander, bystanderFrom).map((output) => output.content)).not.toContain(
      CREDIT_LINE,
    );
  });

  it('gives a party member who never took the job up no stage', async () => {
    const running = await start();
    const killer = await killerInHollow(running, 'Pia');
    const mate = await running.join('Quin');
    goTo(running.engine, mate, HOLLOW);
    form(running, [killer, mate]);

    fellOgre(running.engine, killer);

    expect(stageOf(running.engine, killer)).toBe('slain');
    expect(stageOf(running.engine, mate)).toBeUndefined();
  });

  it('leaves a player already at slain or rewarded where they were', async () => {
    const running = await start();
    const killer = await killerInHollow(running, 'Rex');
    const done = await running.join('Sue');
    goTo(running.engine, done, HOLLOW);
    put(running.engine, done, KEY, 'rewarded');
    form(running, [killer, done]);
    const from = mark(done);

    fellOgre(running.engine, killer);

    expect(stageOf(running.engine, done)).toBe('rewarded');
    expect(outputs(done, from).map((output) => output.content)).not.toContain(CREDIT_LINE);
  });

  it('does not move the quest on when something other than the ogre falls', async () => {
    const running = await start();
    const player = await accepted(running, 'Tom');
    goTo(running.engine, player, 'forest-path');
    expect(running.engine.setCharacterValue('cave-rat', 'health', 1)).toEqual({ status: 'set' });
    say(player, 'attack cave rat');
    stubRandom();

    world.onPulse?.(ROUND_PULSES, running.engine);

    expect(running.engine.getCharacterRoomId('cave-rat')).toBeUndefined();
    expect(stageOf(running.engine, player)).toBe('accepted');
  });
});

describe('claiming the reward', () => {
  it('pays exactly 200 experience and 150 gold with the usual lines, and writes rewarded', async () => {
    const running = await start();
    const player = await slain(running, 'Uli');
    // The kill paid 300 experience and 100 gold already.
    expect(numberOf(running.engine, player, 'experience')).toBe(300);
    expect(numberOf(running.engine, player, 'gold')).toBe(100);
    put(running.engine, player, 'experience', 520);
    const from = mark(player);

    say(player, 'interact keeper');

    expect(outputs(player, from)).toEqual([
      { type: 'dialogue', content: PAYING, from: 'Tavern Keeper' },
      { type: 'combat', content: 'You gain 200 experience.' },
      { type: 'combat', content: 'You gain 150 gold.' },
    ]);
    expect(stageOf(running.engine, player)).toBe('rewarded');
    expect(numberOf(running.engine, player, 'experience')).toBe(720);
    expect(numberOf(running.engine, player, 'gold')).toBe(250);
    expect(running.errors).toEqual([]);
  });

  it('adds the level-up line between the experience and the gold when a threshold is crossed', async () => {
    const running = await start();
    const player = await slain(running, 'Val');
    // 300 is level 4, and 500 is level 5.
    expect(numberOf(running.engine, player, 'experience')).toBe(300);
    const from = mark(player);

    say(player, 'interact keeper');

    expect(outputs(player, from).map((output) => output.content)).toEqual([
      PAYING,
      'You gain 200 experience.',
      'You reach level 5.',
      'You gain 150 gold.',
    ]);
    expect(numberOf(running.engine, player, 'experience')).toBe(500);
  });

  it('pays nothing a second time, in the same session', async () => {
    const running = await start();
    const player = await slain(running, 'Wil');
    say(player, 'interact keeper');
    const writes = vi.spyOn(running.engine, 'setPlayerValue');

    expect(answerTo(player, 'interact keeper')).toEqual([
      { type: 'dialogue', content: DONE, from: 'Tavern Keeper' },
    ]);

    expect(writes).not.toHaveBeenCalled();
    expect(numberOf(running.engine, player, 'experience')).toBe(500);
    expect(numberOf(running.engine, player, 'gold')).toBe(250);
  });

  it('pays nothing and leaves the stage at slain when the rewarded write is refused', async () => {
    const running = await start();
    const player = await slain(running, 'Xia');
    const real = running.engine.setPlayerValue.bind(running.engine);
    vi.spyOn(running.engine, 'setPlayerValue').mockImplementation((id, key, value) =>
      key === KEY ? { status: 'invalid-value' } : real(id, key, value),
    );
    const from = mark(player);

    say(player, 'interact keeper');

    expect(outputs(player, from)).toEqual([
      { type: 'dialogue', content: CONFUSED, from: 'Tavern Keeper' },
    ]);
    expect(stageOf(running.engine, player)).toBe('slain');
    expect(numberOf(running.engine, player, 'experience')).toBe(300);
    expect(numberOf(running.engine, player, 'gold')).toBe(100);
    expect(running.errors.some((line) => line.includes('Could not store quest:hollow'))).toBe(true);
  });

  it('pays nothing and leaves the stage at accepted when the slain write is refused', async () => {
    const running = await start();
    const killer = await killerInHollow(running, 'Yan');
    const real = running.engine.setPlayerValue.bind(running.engine);
    vi.spyOn(running.engine, 'setPlayerValue').mockImplementation((id, key, value) =>
      key === KEY ? { status: 'invalid-value' } : real(id, key, value),
    );
    const from = mark(killer);

    // The fault is raised once the kill has been paid and told.
    expect(() => fellOgre(running.engine, killer)).toThrow(/Could not store quest:hollow as slain/);

    expect(stageOf(running.engine, killer)).toBe('accepted');
    expect(outputs(killer, from).map((output) => output.content)).not.toContain(CREDIT_LINE);
  });
});

describe('an unreadable stored stage', () => {
  const unreadable: ReadonlyArray<readonly [string, JsonValue]> = [
    ['a number', 3],
    ['an object', { stage: 'slain' }],
    ['an unknown string', 'finished'],
  ];

  it.each(unreadable)(
    'is left untouched, answered with the confused line and the unreadable record, and logged: %s',
    async (_name, value) => {
      const running = await start();
      const player = await inTavern(running, 'Zed');
      put(running.engine, player, KEY, value);
      const gold = numberOf(running.engine, player, 'gold');
      const experience = numberOf(running.engine, player, 'experience');
      const from = mark(player);

      say(player, 'interact keeper');

      expect(outputs(player, from)).toEqual([
        { type: 'dialogue', content: CONFUSED, from: 'Tavern Keeper' },
      ]);
      expect(questText(player)).toEqual([
        { type: 'narrative', content: `${TITLE}\n${UNREADABLE_TEXT}` },
      ]);
      expect(stageOf(running.engine, player)).toEqual(value);
      expect(numberOf(running.engine, player, 'gold')).toEqual(gold);
      expect(numberOf(running.engine, player, 'experience')).toEqual(experience);
      expect(running.errors.some((line) => line.includes('Unreadable quest:hollow'))).toBe(true);
    },
  );

  it.each(unreadable)(
    'is left untouched when the ogre falls with the player sharing in it: %s',
    async (_name, value) => {
      const running = await start();
      const player = await inTavern(running, 'Zoe');
      put(running.engine, player, KEY, value);
      goTo(running.engine, player, HOLLOW);
      const from = mark(player);

      expect(() => fellOgre(running.engine, player)).toThrow(/Unreadable quest:hollow/);

      expect(stageOf(running.engine, player)).toEqual(value);
      expect(outputs(player, from).map((output) => output.content)).not.toContain(CREDIT_LINE);
    },
  );

  it('does not stop a party member with a readable record from being credited', async () => {
    const running = await start();
    const killer = await inTavern(running, 'Abe');
    put(running.engine, killer, KEY, 'finished');
    goTo(running.engine, killer, HOLLOW);
    const mate = await killerInHollow(running, 'Bo');
    form(running, [killer, mate]);

    expect(() => fellOgre(running.engine, killer)).toThrow(/Unreadable quest:hollow/);

    expect(stageOf(running.engine, killer)).toBe('finished');
    expect(stageOf(running.engine, mate)).toBe('slain');
  });
});

describe('a reconnect', () => {
  it('keeps the stage and the claim within the grace period', async () => {
    const running = await start({ reconnectGracePulses: 1000 });
    const player = await slain(running, 'Cy');
    player.client.close();
    await settle();

    const back = await running.join('Cy');

    expect(back.id).toBe(player.id);
    expect(stageOf(running.engine, back)).toBe('slain');
    expect(questText(back)[0]?.content).toBe(`${TITLE}\n${SLAIN_TEXT}`);
    const from = mark(back);
    say(back, 'interact keeper');
    expect(outputs(back, from).map((output) => output.content)).toEqual([
      PAYING,
      'You gain 200 experience.',
      'You reach level 5.',
      'You gain 150 gold.',
    ]);
    expect(stageOf(running.engine, back)).toBe('rewarded');
  });

  it('keeps the stage after the session ended, and still pays only once', async () => {
    const running = await start();
    const player = await slain(running, 'Di');
    say(player, 'quit');
    await settle();

    const back = await running.join('Di');

    expect(back.id).toBe(player.id);
    expect(stageOf(running.engine, back)).toBe('slain');
    goTo(running.engine, back, TAVERN);
    say(back, 'interact keeper');
    expect(stageOf(running.engine, back)).toBe('rewarded');
    expect(numberOf(running.engine, back, 'experience')).toBe(500);
    expect(numberOf(running.engine, back, 'gold')).toBe(250);

    say(back, 'quit');
    await settle();
    const again = await running.join('Di');
    goTo(running.engine, again, TAVERN);
    expect(answerTo(again, 'interact keeper')).toEqual([
      { type: 'dialogue', content: DONE, from: 'Tavern Keeper' },
    ]);
    expect(numberOf(running.engine, again, 'experience')).toBe(500);
    expect(numberOf(running.engine, again, 'gold')).toBe(250);
  });

  it('keeps an accepted job after a held session and after a session that ended', async () => {
    const running = await start({ reconnectGracePulses: 1000 });
    const player = await accepted(running, 'Em');
    player.client.close();
    await settle();
    const held = await running.join('Em');
    expect(stageOf(running.engine, held)).toBe('accepted');

    say(held, 'quit');
    await settle();
    const ended = await running.join('Em');

    expect(stageOf(running.engine, ended)).toBe('accepted');
    expect(questText(ended)[0]?.content).toBe(`${TITLE}\n${ACCEPTED_TEXT}`);
  });
});

describe('an engine restart on a file', () => {
  async function dbFile(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'mudloom-demo-quest-'));
    directories.push(dir);
    return join(dir, 'world.db');
  }

  async function stopped(running: IRunning, player: IPlayer): Promise<void> {
    player.client.close();
    await settle();
    await running.engine.stop();
    vi.restoreAllMocks();
  }

  it('carries accepted, slain and rewarded across three restarts, and pays once', async () => {
    const dbPath = await dbFile();

    const first = await start({ stores: makeSqliteStores({ dbPath, logger: silentLogger }) });
    const before = await inTavern(first, 'Fin');
    say(before, 'interact keeper');
    expect(stageOf(first.engine, before)).toBe('accepted');
    await stopped(first, before);

    const second = await start({ stores: makeSqliteStores({ dbPath, logger: silentLogger }) });
    const resumed = await second.join('Fin');
    expect(resumed.id).toBe(before.id);
    expect(stageOf(second.engine, resumed)).toBe('accepted');
    expect(questText(resumed)[0]?.content).toBe(`${TITLE}\n${ACCEPTED_TEXT}`);
    goTo(second.engine, resumed, HOLLOW);
    fellOgre(second.engine, resumed);
    expect(stageOf(second.engine, resumed)).toBe('slain');
    await stopped(second, resumed);

    const third = await start({ stores: makeSqliteStores({ dbPath, logger: silentLogger }) });
    const claimant = await third.join('Fin');
    expect(claimant.id).toBe(before.id);
    expect(stageOf(third.engine, claimant)).toBe('slain');
    expect(numberOf(third.engine, claimant, 'experience')).toBe(300);
    goTo(third.engine, claimant, TAVERN);
    const from = mark(claimant);
    say(claimant, 'interact keeper');
    expect(outputs(claimant, from).map((output) => output.content)).toEqual([
      PAYING,
      'You gain 200 experience.',
      'You reach level 5.',
      'You gain 150 gold.',
    ]);
    expect(stageOf(third.engine, claimant)).toBe('rewarded');
    await stopped(third, claimant);

    const fourth = await start({ stores: makeSqliteStores({ dbPath, logger: silentLogger }) });
    const paid = await fourth.join('Fin');
    expect(stageOf(fourth.engine, paid)).toBe('rewarded');
    expect(numberOf(fourth.engine, paid, 'experience')).toBe(500);
    expect(numberOf(fourth.engine, paid, 'gold')).toBe(250);
    goTo(fourth.engine, paid, TAVERN);
    expect(answerTo(paid, 'interact keeper')).toEqual([
      { type: 'dialogue', content: DONE, from: 'Tavern Keeper' },
    ]);
    expect(numberOf(fourth.engine, paid, 'experience')).toBe(500);
    expect(numberOf(fourth.engine, paid, 'gold')).toBe(250);
    expect(fourth.errors).toEqual([]);
  });

  it('leaves an unreadable stored stage untouched across a restart', async () => {
    const dbPath = await dbFile();

    const first = await start({ stores: makeSqliteStores({ dbPath, logger: silentLogger }) });
    const before = await inTavern(first, 'Gil');
    put(first.engine, before, KEY, { stage: 'slain' });
    await stopped(first, before);

    const second = await start({ stores: makeSqliteStores({ dbPath, logger: silentLogger }) });
    const back = await second.join('Gil');
    goTo(second.engine, back, TAVERN);

    expect(answerTo(back, 'interact keeper')[0]?.content).toBe(CONFUSED);
    expect(stageOf(second.engine, back)).toEqual({ stage: 'slain' });
  });
});
