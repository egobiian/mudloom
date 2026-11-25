import type {
  IEnemyDef,
  IEngineAPI,
  IPlayerPublic,
  PlaceCharacterResult,
  RemoveCharacterResult,
  SetStatsResult,
  SetValueResult,
  TeleportResult,
} from '@mudloom/shared';

import blindCrawler from '../enemies/blind-crawler.ts';
import caveRat from '../enemies/cave-rat.ts';
import ghoul from '../enemies/ghoul.ts';
import goblin from '../enemies/goblin.ts';
import ogre from '../enemies/ogre.ts';
import { changeGold } from './economy.ts';
import { readWielded } from './equipment.ts';
import { dropLoot, goldOf, lootTableOf } from './loot.ts';
import type { ILootEntry } from './loot.ts';
import {
  experienceOf,
  grantExperience,
  publishStats,
  rewardRecipients,
  splitReward,
} from './progression.ts';
import type { IShare } from './progression.ts';
import { creditKill } from './quests.ts';
import { queueReturn, returnPulsesOf, takeDueReturns } from './respawn.ts';
import { readVitals, writeVitals } from './vitals.ts';
import type { Vitals } from './vitals.ts';

// How a fight goes in this world, written where a rule about one game belongs.
// The engine knows nothing of any of it: it stores a creature's value, draws the
// stat it is handed and beats a count, and everything those add up to is here.
//
// Here and not in game/commands/, for the reason reportMove is in this directory
// too: the loader expects every file in that one to default-export an
// ICommandDef.

// What one bare-handed blow can do. A player's range is this world's, or the
// weapon's they are wielding, and a creature's is worked out from the damage on
// its own definition.
const PLAYER_MIN_DAMAGE = 4;
const PLAYER_MAX_DAMAGE = 8;

// Where a defeated player comes to.
const RECOVERY_ROOM = 'town-square';

// A stored mark for a defeated player whose move there has not landed. Stored
// because that move is lost if the session or the engine ends first, and the
// next join is what has to finish it.
const RECOVERING_KEY = 'recovering';

// Under one key because a creature's hit points are one number. Character values
// start empty on every run, so an absent one means untouched rather than dead.
const HEALTH_KEY = 'health';

// The world's enemies by name, as provoke.ts lists them and for its reason: a
// second walk of game/enemies/ would be a loader to keep in step with the first.
const enemies: readonly IEnemyDef[] = [caveRat, goblin, blindCrawler, ghoul, ogre];

// The world extending the contract for itself, as ILootBearer does, for the one
// kind of creature whose coming and going the whole room should hear about in
// its own words. The loader takes the fields IEnemyDef declares and leaves these
// alone, so the engine never learns a creature can be announced.
//
// On the creature and not keyed by its id here, for loot's reason: what its fall
// sounds like and how it comes back are facts about that creature, and a check
// for one id in this file would be a second place for it to be spelled. Read
// once at load, with the rest of the definition, into the foe below.
export interface IHeralded extends IEnemyDef {
  // To the whole room, after the usual line about who brought it down.
  fallLine: string;
  // To its home room, in place of the usual line saying it is back.
  returnLine: string;
}

// A line a client can print, or nothing. Checked rather than believed, since a
// creature's file runs type-stripped: anything but a string with words in it
// reads as no line, and the creature falls and returns as any other does.
function lineOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

// What every creature made from one definition has in common.
interface IFoe {
  // The definition's id, never one creature's.
  readonly id: string;
  readonly name: string;
  // Where its definition puts it, which is where it returns to.
  readonly home: string;
  readonly maxHealth: number;
  // Zero for a creature that does not hit back.
  readonly damage: number;
  // What it may leave when it falls, already checked by loot.ts. Read here with
  // the rest of the definition because a felled creature is out of every room's
  // list by the time it drops anything, and the foe it carries is all that is
  // left to say what it was.
  readonly loot: readonly ILootEntry[];
  // What felling it is worth, already checked by progression.ts, and read here
  // for loot's reason: the reward is handed out after the creature has left.
  // Zero for a creature that is worth nothing.
  readonly experience: number;
  // What it carries, already checked by loot.ts, and read here for the same
  // reason. Zero for a creature with an empty purse.
  readonly gold: number;
  // How many pulses it stays gone after falling, already checked by respawn.ts,
  // and read here because the defeat is what queues it.
  readonly returnPulses: number;
  // Its own words for falling and for coming back, or undefined for the
  // ordinary lines alone.
  readonly fallLine: string | undefined;
  readonly returnLine: string | undefined;
}

// Only what can be fought gets an entry, so a missing one is the whole answer to
// "can this be attacked". A health that could not be drawn as a bar counts as
// none, and a damage that is not a whole number cannot produce a whole hit.
const foes = new Map<string, IFoe>(
  enemies.flatMap((enemy): Array<[string, IFoe]> => {
    const { id, name, room, health, damage } = enemy;

    if (health === undefined || !Number.isFinite(health) || health <= 0) {
      return [];
    }

    const blow = damage !== undefined && Number.isInteger(damage) && damage > 0 ? damage : 0;
    const { fallLine, returnLine } = enemy as Partial<IHeralded>;

    return [
      [
        id,
        {
          id,
          name,
          home: room,
          maxHealth: health,
          damage: blow,
          loot: lootTableOf(enemy),
          experience: experienceOf(enemy),
          gold: goldOf(enemy),
          returnPulses: returnPulsesOf(enemy),
          fallLine: lineOf(fallLine),
          returnLine: lineOf(returnLine),
        },
      ],
    ];
  }),
);

// One creature: its own id, under which its health, stats and placement are
// kept, beside the foe it was made from. Carried whole because a creature out of
// the world is in no room's list, which is the only place its protoId is read.
interface ICreature {
  readonly id: string;
  readonly foe: IFoe;
}

// Player id to the creature they are fighting. A Map because its insertion order
// is the order fights began, which is the order players strike in.
type Fights = Map<string, ICreature>;

interface ICombatState {
  readonly fights: Fights;
  // Who is down and on their way to the recovery room, for the one pulse that
  // takes. Read by every attack, so it is kept apart from the stored mark.
  readonly recovering: Set<string>;
}

// Per engine, because one process can run several and a fight in one is no fact
// about another. Held weakly so a stopped engine takes its fights with it.
const states = new WeakMap<IEngineAPI, ICombatState>();

function stateOf(engine: IEngineAPI): ICombatState {
  const existing = states.get(engine);

  if (existing !== undefined) {
    return existing;
  }

  const created: ICombatState = { fights: new Map(), recovering: new Set() };
  states.set(engine, created);
  return created;
}

// How one write ended. A fault is carried rather than thrown so that a mistake
// showing up on one fight costs the rest of the round nothing.
type Step =
  | { status: 'settled' }
  | { status: 'gone' }
  | { status: 'faulty'; message: string };

function stepAfterWrite(subject: string, result: SetValueResult): Step {
  switch (result.status) {
    case 'set':
      return { status: 'settled' };

    case 'no-target':
      return { status: 'gone' };

    case 'invalid-key':
    case 'invalid-value':
      // The key and the shape are both this world's, so neither is anything a
      // player did.
      return {
        status: 'faulty',
        message: `Could not store health for ${subject}: ${result.status}`,
      };

    default: {
      const unreported: never = result;
      return {
        status: 'faulty',
        message: `Unhandled value result: ${JSON.stringify(unreported)}`,
      };
    }
  }
}

function stepAfterPublish(subject: string, result: SetStatsResult): Step {
  switch (result.status) {
    case 'set':
      return { status: 'settled' };

    case 'no-target':
      return { status: 'gone' };

    case 'invalid-stats':
      return {
        status: 'faulty',
        message: `Could not publish stats for ${subject}: ${result.status}`,
      };

    default: {
      const unreported: never = result;
      return {
        status: 'faulty',
        message: `Unhandled stats result: ${JSON.stringify(unreported)}`,
      };
    }
  }
}

function stepAfterRemoval(subject: string, result: RemoveCharacterResult): Step {
  switch (result.status) {
    case 'removed':
    // Already out of the world, which is where a defeat was putting it.
    case 'not-placed':
      return { status: 'settled' };

    case 'not-found':
      return {
        status: 'faulty',
        message: `Could not remove ${subject}: ${result.status}`,
      };

    default: {
      const unreported: never = result;
      return {
        status: 'faulty',
        message: `Unhandled removal result: ${JSON.stringify(unreported)}`,
      };
    }
  }
}

function stepAfterPlacing(creature: ICreature, result: PlaceCharacterResult): Step {
  switch (result.status) {
    case 'placed':
      return { status: 'settled' };

    case 'not-found':
    case 'no-room':
      return {
        status: 'faulty',
        message: `Could not return ${creature.id} to ${creature.foe.home}: ${result.status}`,
      };

    default: {
      const unreported: never = result;
      return {
        status: 'faulty',
        message: `Unhandled placement result: ${JSON.stringify(unreported)}`,
      };
    }
  }
}

function stepAfterTeleport(subject: string, result: TeleportResult): Step {
  switch (result.status) {
    case 'moved':
    // The answer inside a pulse hook: the move lands at the start of the next.
    case 'scheduled':
      return { status: 'settled' };

    case 'no-player':
      return { status: 'gone' };

    case 'no-room':
    case 'broken-world':
      return {
        status: 'faulty',
        message: `Could not move ${subject} to ${RECOVERY_ROOM}: ${result.status}`,
      };

    default: {
      const unreported: never = result;
      return {
        status: 'faulty',
        message: `Unhandled teleport result: ${JSON.stringify(unreported)}`,
      };
    }
  }
}

function rollBetween(low: number, high: number): number {
  return low + Math.floor(Math.random() * (high - low + 1));
}

// Checked rather than believed, as a player's vitals are. Anything unusable reads
// as untouched, which is also what the empty value of a new run means.
function readHealth({ id, foe }: ICreature, engine: IEngineAPI): number {
  const stored = engine.getCharacterValue(id, HEALTH_KEY);

  return typeof stored === 'number' &&
    Number.isFinite(stored) &&
    stored >= 0 &&
    stored <= foe.maxHealth
    ? stored
    : foe.maxHealth;
}

function recordHealth({ id, foe }: ICreature, health: number, engine: IEngineAPI): Step {
  const written = stepAfterWrite(id, engine.setCharacterValue(id, HEALTH_KEY, health));

  if (written.status !== 'settled') {
    return written;
  }

  return stepAfterPublish(
    id,
    engine.setCharacterStats(id, [
      { id: 'health', label: 'Health', value: health, max: foe.maxHealth },
    ]),
  );
}

// Both ends present and in one room. Undefined on either side can never match a
// room id, so a player who left and a creature out of the world both fail here.
function sharesRoom(playerId: string, targetId: string, engine: IEngineAPI): boolean {
  const roomId = engine.getPlayerRoomId(playerId);

  return roomId !== undefined && engine.getCharacterRoomId(targetId) === roomId;
}

// Who this player is really fighting. A teleport or a hook can move them between
// rounds without anyone telling this file, so a stale entry is dropped on being
// read and a command never answers from it.
function currentTarget(playerId: string, engine: IEngineAPI): ICreature | undefined {
  const fights = states.get(engine)?.fights;
  const target = fights?.get(playerId);

  if (fights === undefined || target === undefined) {
    return undefined;
  }

  if (!sharesRoom(playerId, target.id, engine)) {
    fights.delete(playerId);
    return undefined;
  }

  return target;
}

function endFightsAgainst(targetId: string, fights: Fights): void {
  for (const [playerId, fought] of fights) {
    if (fought.id === targetId) {
      fights.delete(playerId);
    }
  }
}

// One line for the person it happened to and one for whoever watched. Not
// broadcastToRoom, which would hand the actor the watchers' line as well.
export function narrate(
  playerId: string,
  own: string,
  others: string,
  engine: IEngineAPI,
): void {
  const roomId = engine.getPlayerRoomId(playerId);
  const room = roomId === undefined ? undefined : engine.getRoom(roomId);

  engine.sendTo(playerId, { type: 'combat', content: own });

  for (const occupant of room?.players ?? []) {
    if (occupant.id !== playerId) {
      engine.sendTo(occupant.id, { type: 'combat', content: others });
    }
  }
}

// One member per answer the attack command words differently. A player who can
// fix what they typed and a player who cannot fight at all are told different
// things, so none of these fold together.
export type StartFightResult =
  | { status: 'started' }
  | { status: 'switched' }
  | { status: 'already-fighting' }
  | { status: 'no-player' }
  | { status: 'not-here' }
  | { status: 'not-fightable' }
  | { status: 'target-down' }
  | { status: 'player-down' }
  | { status: 'no-vitals' }
  | { status: 'faulty'; message: string };

// Everything is checked before anything changes, so a refused switch leaves the
// player in the fight they already had.
export function startFight(
  playerId: string,
  targetId: string,
  engine: IEngineAPI,
): StartFightResult {
  const roomId = engine.getPlayerRoomId(playerId);

  if (roomId === undefined) {
    return { status: 'no-player' };
  }

  // Still standing where they fell for one pulse. A fight begun now would be
  // dropped the moment the move lands, with no blow ever struck.
  if (states.get(engine)?.recovering.has(playerId) === true) {
    return { status: 'player-down' };
  }

  const current = currentTarget(playerId, engine);

  if (current?.id === targetId) {
    return { status: 'already-fighting' };
  }

  if (engine.getCharacterRoomId(targetId) !== roomId) {
    return { status: 'not-here' };
  }

  // Read from the room, so the definition is the one this creature really came
  // from. An NPC standing here is in no enemy list and is refused below.
  const present = engine.getRoom(roomId)?.enemies.find((enemy) => enemy.id === targetId);
  const foe = present === undefined ? undefined : foes.get(present.protoId);

  if (foe === undefined) {
    return { status: 'not-fightable' };
  }

  const target: ICreature = { id: targetId, foe };
  const health = readHealth(target, engine);

  // A creature felled in a fight has left the room, so this is a value a world
  // set by hand.
  if (health <= 0) {
    return { status: 'target-down' };
  }

  const vitals = readVitals(playerId, engine);

  if (vitals === undefined) {
    return { status: 'no-vitals' };
  }

  // A defeat restores health, so only a value a world set by hand is zero here.
  // Such a body could otherwise land a free blow each time it re-entered a fight.
  if (vitals.health <= 0) {
    return { status: 'player-down' };
  }

  const recorded = recordHealth(target, health, engine);

  if (recorded.status === 'faulty') {
    return recorded;
  }

  if (recorded.status === 'gone') {
    return { status: 'not-here' };
  }

  // Deleted first so a switch goes to the back of the order: it is a new fight,
  // and Map.set on an existing key would keep the old one's place.
  const { fights } = stateOf(engine);
  fights.delete(playerId);
  fights.set(playerId, target);

  return { status: current === undefined ? 'started' : 'switched' };
}

export function endFight(playerId: string, engine: IEngineAPI): void {
  states.get(engine)?.fights.delete(playerId);
}

export function isFighting(playerId: string, engine: IEngineAPI): boolean {
  return currentTarget(playerId, engine) !== undefined;
}

// What another player is fighting, for a command that joins them. Only the
// creature's own id and its definition's name: the id is what startFight takes,
// the name is what a line says, and the rest of a fight is this file's.
// Read through currentTarget, so a fight its owner walked away from is no
// fight anybody can be brought into.
export function targetOf(
  playerId: string,
  engine: IEngineAPI,
): { readonly id: string; readonly name: string } | undefined {
  const target = currentTarget(playerId, engine);

  return target === undefined ? undefined : { id: target.id, name: target.foe.name };
}

// Down and not yet landed in the recovery room. The set and not the stored
// mark, for the reason startFight reads the set: it is what every rule in this
// file answers to, and resumeRecovery puts a returning player back in it before
// anything they type can run.
export function isRecovering(playerId: string, engine: IEngineAPI): boolean {
  return states.get(engine)?.recovering.has(playerId) === true;
}

// All in one step, so no later blow this round can find the creature half gone.
// Queued only once it is really out, since a return is what follows a removal.
//
// Loot falls after the removal and not before, so the room's update showing the
// creature gone arrives ahead of the one showing what it left, which is the
// order a player reads them in. The room is read first because a creature out of
// the world answers no room at all. One that was already out had nowhere to fall
// and drops nothing, so a creature is never looted twice for one defeat.
function defeatFoe(
  creature: ICreature,
  pulse: number,
  fights: Fights,
  engine: IEngineAPI,
): Step {
  const roomId = engine.getCharacterRoomId(creature.id);

  endFightsAgainst(creature.id, fights);

  const removed = stepAfterRemoval(creature.id, engine.removeCharacter(creature.id));

  if (removed.status !== 'settled') {
    return removed;
  }

  queueReturn(creature.id, creature.foe.id, pulse, creature.foe.returnPulses, engine);

  if (roomId === undefined) {
    return removed;
  }

  return dropLoot(creature.foe.loot, creature.foe.name, roomId, engine);
}

// Half the ceiling, and at least 1 so a tiny maximum cannot bring them back dead.
// Capped at the ceiling because isVitals accepts a maximum below 1 and would
// refuse a health above it, leaving the player with no readable vitals.
function healthAfterDefeat(maxHealth: number): number {
  return Math.min(maxHealth, Math.max(1, Math.floor(maxHealth / 2)));
}

// The order is the rule. The fight ends first because a move asked for inside a
// pulse hook lands on the next pulse, and until then they are still in the room.
// Zero is never written: the one write goes straight to the restored health, so
// neither a save nor a client can catch them at nothing.
//
// A health that could not be stored is no reason to leave them where they fell,
// so a fault there is carried past the move and reported with whatever it found.
function defeatPlayer(
  player: IPlayerPublic,
  foe: IFoe,
  maxHealth: number,
  fights: Fights,
  engine: IEngineAPI,
): Step {
  fights.delete(player.id);

  const restored: Vitals = { health: healthAfterDefeat(maxHealth), maxHealth };
  const written = stepAfterWrite(player.id, writeVitals(player.id, restored, engine));
  const published =
    written.status === 'settled'
      ? stepAfterPublish(player.id, publishStats(player.id, engine))
      : written;

  narrate(
    player.id,
    `The ${foe.name} knocks you down. You come to, hurt but alive.`,
    `The ${foe.name} knocks ${player.username} down.`,
    engine,
  );

  const teleport = engine.movePlayerTo(player.id, RECOVERY_ROOM, { announce: true });
  const moved = stepAfterTeleport(player.id, teleport);
  // Only a move still on its way leaves a pulse to cover.
  const marked: Step =
    teleport.status === 'scheduled'
      ? markRecovering(player.id, engine)
      : { status: 'settled' };
  const faults = [published, moved, marked].flatMap((step) =>
    step.status === 'faulty' ? [step.message] : [],
  );

  return faults.length > 0
    ? { status: 'faulty', message: faults.join('; ') }
    : { status: 'settled' };
}

function markRecovering(playerId: string, engine: IEngineAPI): Step {
  stateOf(engine).recovering.add(playerId);

  return stepAfterWrite(
    `${playerId}'s recovery`,
    engine.setPlayerValue(playerId, RECOVERING_KEY, true),
  );
}

// Runs first on every pulse, after the engine has carried out the moves owed from
// the last one, so whoever was marked has landed. A player who has left keeps the
// stored mark for their next join. Cleared whatever room they are in: a move the
// engine refused must not leave somebody unable to fight for the whole session.
export function settleRecoveries(engine: IEngineAPI): void {
  const recovering = states.get(engine)?.recovering;

  if (recovering === undefined || recovering.size === 0) {
    return;
  }

  const faults: string[] = [];

  for (const playerId of [...recovering]) {
    recovering.delete(playerId);

    if (engine.getPlayerRoomId(playerId) === undefined) {
      continue;
    }

    const step = stepAfterWrite(
      `${playerId}'s recovery`,
      engine.setPlayerValue(playerId, RECOVERING_KEY, false),
    );

    if (step.status === 'faulty') {
      faults.push(step.message);
    }
  }

  if (faults.length > 0) {
    throw new Error(`Recovery failed: ${faults.join('; ')}`);
  }
}

// Finishes a recovery the last session or run did not get to. Marked again so
// they stay out of a fight until this move lands too.
export function resumeRecovery(playerId: string, engine: IEngineAPI): void {
  if (engine.getPlayerValue(playerId, RECOVERING_KEY) !== true) {
    return;
  }

  stateOf(engine).recovering.add(playerId);

  const moved = stepAfterTeleport(
    playerId,
    engine.movePlayerTo(playerId, RECOVERY_ROOM, { announce: true }),
  );

  if (moved.status === 'faulty') {
    throw new Error(moved.message);
  }
}

// One player's blow. Every check a fight has to pass is made here, on the beat
// it matters, because anything could have moved either of them since the last.
function playerStrikes(
  playerId: string,
  target: ICreature,
  pulse: number,
  fights: Fights,
  engine: IEngineAPI,
): Step {
  const player = engine.getPlayer(playerId);
  const vitals = readVitals(playerId, engine);
  const { foe } = target;

  if (
    player === undefined ||
    vitals === undefined ||
    vitals.health <= 0 ||
    !sharesRoom(playerId, target.id, engine)
  ) {
    fights.delete(playerId);
    return { status: 'settled' };
  }

  const before = readHealth(target, engine);

  // Set by hand mid-fight, since a creature felled here has already left.
  if (before <= 0) {
    endFightsAgainst(target.id, fights);
    return { status: 'settled' };
  }

  // Read on the beat it lands, like everything else here, so a blade raised or
  // put away between rounds is the one this blow is struck with.
  const weapon = readWielded(playerId, engine)?.weapon;
  const blow =
    weapon === undefined
      ? rollBetween(PLAYER_MIN_DAMAGE, PLAYER_MAX_DAMAGE)
      : rollBetween(weapon.minDamage, weapon.maxDamage);
  const health = Math.max(0, before - blow);
  const recorded = recordHealth(target, health, engine);

  if (recorded.status !== 'settled') {
    fights.delete(playerId);
    return recorded;
  }

  if (health === 0) {
    narrate(
      playerId,
      `You bring the ${foe.name} down.`,
      `${player.username} brings the ${foe.name} down.`,
      engine,
    );

    // Narrative and to everyone, killer included: not one player's blow but
    // the room changing, which is what the world says rather than the fight.
    // The killer's room, which is the creature's, since a blow is only struck
    // by somebody who shares it. Ahead of the defeat, so what it left and what
    // it was worth are read after the moment it fell.
    const fellIn = engine.getPlayerRoomId(playerId);

    if (foe.fallLine !== undefined && fellIn !== undefined) {
      engine.broadcastToRoom(fellIn, { type: 'narrative', content: foe.fallLine });
    }

    // Decided before the defeat and paid after it. Before, because who shares
    // in the kill is read off the room the creature fell in, and the defeat
    // takes it out of the world. After, so the reward is the last word of the
    // kill: the creature has gone and its loot has fallen by the time the
    // player reads what it was worth.
    const rewards = rewardsFor(foe, playerId, engine);
    const defeated = defeatFoe(target, pulse, fights, engine);
    const paid = payRewards(rewards, engine);
    // Behind the reward, so a quest the kill moved on is the last thing said
    // about it, and with the same recipients, so whoever is paid for a kill is
    // exactly whoever it counts for.
    const credited = creditKill(foe.id, rewards.recipients, engine);
    const faults = [defeated, paid, credited].flatMap((step) =>
      step.status === 'faulty' ? [step.message] : [],
    );

    return faults.length > 0
      ? { status: 'faulty', message: faults.join('; ') }
      : { status: 'settled' };
  }

  narrate(
    playerId,
    `You land a blow on the ${foe.name}.`,
    `${player.username} hits the ${foe.name}.`,
    engine,
  );
  return { status: 'settled' };
}

// What a felled creature was worth, as the shares each kind of reward came to.
interface IRewards {
  // Everybody who shares in the kill, whether or not a share of either came to
  // anything for them, since a quest's credit is not divided.
  readonly recipients: readonly string[];
  readonly experience: readonly IShare[];
  readonly gold: readonly IShare[];
}

// Who is owed what for one creature falling: the killer and the members of their
// party beside them, dividing it as splitReward does, so nobody else in the room
// and no member elsewhere is paid. The killer's room is the creature's, since a
// blow is only struck by somebody who shares it. A creature worth nothing owes
// nobody anything, so it costs no write and no line.
//
// Experience and gold go to the same recipients and are each divided on their
// own, from their own total, so the leftover of one never moves the other: a
// rat's single coin goes to the killer even when its experience reaches the
// whole party.
function rewardsFor(foe: IFoe, killerId: string, engine: IEngineAPI): IRewards {
  const recipients = rewardRecipients(killerId, engine.getPlayerRoomId(killerId), engine);

  return {
    recipients,
    experience: splitReward(foe.experience, killerId, recipients),
    gold: splitReward(foe.gold, killerId, recipients),
  };
}

// One share of experience paid and said. To the player alone, since stats are
// private and what somebody earned is nobody else's to read, and as combat, so a
// client keeps it with the kill it came from. A jump of several levels is one
// line naming where they landed: the levels in between were never stood on.
function payExperience({ playerId, amount }: IShare, engine: IEngineAPI): Step {
  const result = grantExperience(playerId, amount, engine);

  switch (result.status) {
    case 'granted':
      engine.sendTo(playerId, {
        type: 'combat',
        content: `You gain ${result.gained} experience.`,
      });

      if (result.level > result.previousLevel) {
        engine.sendTo(playerId, {
          type: 'combat',
          content: `You reach level ${result.level}.`,
        });
      }

      return result.fault === undefined
        ? { status: 'settled' }
        : { status: 'faulty', message: result.fault };

    case 'no-player':
      // Gone between the blow and the reward. Nobody is left to pay.
      return { status: 'gone' };

    case 'no-experience':
    case 'no-vitals':
      // Only a value a world set by hand mid-session reads as either here, since
      // the join replaces both. Left as they are and reported, so the creator
      // sees which player went unpaid and why.
      return {
        status: 'faulty',
        message: `Could not reward ${playerId}: ${result.status}`,
      };

    case 'faulty':
      return result;

    default: {
      const unreported: never = result;
      return {
        status: 'faulty',
        message: `Unhandled grant result: ${JSON.stringify(unreported)}`,
      };
    }
  }
}

// One share of gold paid and said, to the player alone and as combat, for the
// reasons experience is.
function payGold({ playerId, amount }: IShare, engine: IEngineAPI): Step {
  const result = changeGold(playerId, amount, engine);

  switch (result.status) {
    case 'changed':
      engine.sendTo(playerId, {
        type: 'combat',
        content: `You gain ${amount} gold.`,
      });

      return result.fault === undefined
        ? { status: 'settled' }
        : { status: 'faulty', message: result.fault };

    case 'no-player':
      // Gone between the blow and the reward. Nobody is left to pay.
      return { status: 'gone' };

    case 'no-gold':
      // Only a value a world set by hand mid-session reads as this here, since
      // the join replaces it. Left as it is and reported, as an unreadable
      // experience is.
      return {
        status: 'faulty',
        message: `Could not reward ${playerId}: ${result.status}`,
      };

    case 'insufficient':
      // A share is always positive, so adding it cannot take a purse below
      // zero. Reaching this is a mistake in this world's code.
      return {
        status: 'faulty',
        message: `Could not pay ${amount} gold to ${playerId}: ${result.status}`,
      };

    case 'faulty':
      return result;

    default: {
      const unreported: never = result;
      return {
        status: 'faulty',
        message: `Unhandled gold result: ${JSON.stringify(unreported)}`,
      };
    }
  }
}

// Every share, with a fault held to the end so one player's failing costs no
// other their reward. All the experience first and the gold after it, so each
// player reads what they learned and then what they found, with any level it
// carried them to between the two.
function payRewards(rewards: IRewards, engine: IEngineAPI): Step {
  const paid = [
    ...rewards.experience.map((share) => payExperience(share, engine)),
    ...rewards.gold.map((share) => payGold(share, engine)),
  ];
  const faults = paid.flatMap((step) => (step.status === 'faulty' ? [step.message] : []));

  return faults.length > 0
    ? { status: 'faulty', message: faults.join('; ') }
    : { status: 'settled' };
}

// One creature's blow, on the player already chosen for it.
function foeStrikes(
  foe: IFoe,
  playerId: string,
  fights: Fights,
  engine: IEngineAPI,
): Step {
  const player = engine.getPlayer(playerId);
  const vitals = readVitals(playerId, engine);

  if (player === undefined || vitals === undefined) {
    fights.delete(playerId);
    return { status: 'settled' };
  }

  const blow = rollBetween(Math.ceil(foe.damage / 2), foe.damage);
  const health = Math.max(0, vitals.health - blow);

  if (health === 0) {
    return defeatPlayer(player, foe, vitals.maxHealth, fights, engine);
  }

  const hurt: Vitals = { health, maxHealth: vitals.maxHealth };

  const written = stepAfterWrite(playerId, writeVitals(playerId, hurt, engine));

  if (written.status !== 'settled') {
    fights.delete(playerId);
    return written;
  }

  const published = stepAfterPublish(playerId, publishStats(playerId, engine));

  if (published.status !== 'settled') {
    fights.delete(playerId);
    return published;
  }

  narrate(
    playerId,
    `The ${foe.name} lands a blow on you.`,
    `The ${foe.name} hits ${player.username}.`,
    engine,
  );
  return { status: 'settled' };
}

// Whom a creature hits when more than one is fighting it: one blow a round, on
// one of those still fighting it after every player has struck, chosen at
// random with even odds. The draw indexes them in the order their fights
// began, so the lowest lands on whoever has fought it longest. Nobody is safer
// for having joined late or struck hardest, and nobody is struck twice, so a
// party fighting together spreads the hurt instead of multiplying it.
//
// Its own function so the rule is read in one place. One draw of Math.random,
// taken only when there is somebody to choose, which is the draw a round has
// always made at this point.
function chooseVictim(strikers: readonly string[]): string | undefined {
  if (strikers.length === 0) {
    return undefined;
  }

  return strikers[Math.floor(Math.random() * strikers.length)];
}

// Players first, in the order their fights began, then each creature still
// standing. Held players are in here like anybody else: closing the tab is not a
// way out of a fight.
//
// A player has one target, so one creature at most swings at them in a round, and
// a defeat ends their fight before the pulse is over.
//
// A fault is held until the round is over and raised once, so the engine's hook
// containment logs it and nobody else's blow was lost to it.
export function runCombatRound(pulse: number, engine: IEngineAPI): void {
  const state = states.get(engine);

  if (state === undefined || state.fights.size === 0) {
    return;
  }

  const { fights } = state;
  const faults: string[] = [];
  // By creature and not by definition, so two rats each get their own swing.
  const attackers = new Map<string, { foe: IFoe; strikers: string[] }>();

  for (const [playerId, target] of [...fights]) {
    // Ended earlier in this same walk, by somebody else felling the target.
    if (fights.get(playerId)?.id !== target.id) {
      continue;
    }

    const step = playerStrikes(playerId, target, pulse, fights, engine);

    if (step.status === 'faulty') {
      faults.push(step.message);
    }

    if (fights.get(playerId)?.id === target.id) {
      const entry = attackers.get(target.id) ?? { foe: target.foe, strikers: [] };

      entry.strikers.push(playerId);
      attackers.set(target.id, entry);
    }
  }

  for (const [targetId, { foe, strikers }] of attackers) {
    // Filtered again because a later striker may have felled this creature,
    // which ends the fights of those who hit it first.
    const standing = strikers.filter((playerId) => fights.get(playerId)?.id === targetId);

    if (foe.damage === 0 || standing.length === 0) {
      continue;
    }

    const chosen = chooseVictim(standing);

    if (chosen === undefined) {
      continue;
    }

    const step = foeStrikes(foe, chosen, fights, engine);

    if (step.status === 'faulty') {
      faults.push(step.message);
    }
  }

  if (faults.length > 0) {
    throw new Error(`Combat round failed: ${faults.join('; ')}`);
  }
}

// One creature coming back. Found already standing, it is left exactly as it is:
// the world may have put it back itself, and a return must not reset a creature
// mid-fight.
//
// Stats before placing, because a list set out of the world is held and arrives
// inside the one room:update that placing sends.
function returnFoe(creature: ICreature, engine: IEngineAPI): Step {
  const { id, foe } = creature;

  if (engine.getCharacterRoomId(id) !== undefined) {
    return { status: 'settled' };
  }

  const recorded = recordHealth(creature, foe.maxHealth, engine);

  if (recorded.status !== 'settled') {
    return recorded;
  }

  const placed = stepAfterPlacing(creature, engine.placeCharacter(id, foe.home));

  if (placed.status === 'settled') {
    engine.broadcastToRoom(foe.home, {
      type: 'narrative',
      content: foe.returnLine ?? `The ${foe.name} is back.`,
    });
  }

  return placed;
}

// Every creature due on this pulse, with a fault held to the end as a round holds
// one, so a return that fails costs no other creature theirs. A failed one goes
// back in the queue for a whole period of its own, so a creature that cannot
// return is retried and costs the log one line per period. One whose character
// no longer exists answers `gone` and is dropped, since no retry could bring it
// back.
export function runDueReturns(pulse: number, engine: IEngineAPI): void {
  const faults: string[] = [];

  for (const { characterId, protoId } of takeDueReturns(pulse, engine)) {
    const foe = foes.get(protoId);

    // Only a foe is ever queued, so this is the compiler's case and not a state.
    if (foe === undefined) {
      continue;
    }

    let step: Step;

    // Caught here because the entries are already out of the queue: a throw
    // leaving this loop would lose every creature due behind this one.
    try {
      step = returnFoe({ id: characterId, foe }, engine);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      step = { status: 'faulty', message: `Could not return ${characterId}: ${message}` };
    }

    if (step.status === 'faulty') {
      queueReturn(characterId, protoId, pulse, foe.returnPulses, engine);
      faults.push(step.message);
    }
  }

  if (faults.length > 0) {
    throw new Error(`Enemy return failed: ${faults.join('; ')}`);
  }
}
