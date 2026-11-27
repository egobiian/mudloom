import { matchByName } from '@mudloom/shared';
import type {
  CreateItemResult,
  DestroyItemResult,
  IEngineAPI,
  IItemDef,
  IItemPublic,
  INPCDef,
  ItemPlace,
  SetStatsResult,
  SetValueResult,
} from '@mudloom/shared';

import healingDraught from '../items/healing-draught.ts';
import ironSword from '../items/iron-sword.ts';
import rustySword from '../items/rusty-sword.ts';
import oldMerchant from '../npcs/old-merchant.ts';
import { readWielded } from './equipment.ts';
import { publishStats } from './progression.ts';
import { GOLD_KEY, readGold } from './purse.ts';

// How a player's gold changes, which is this world's idea and none of the
// engine's. Every change to it goes through changeGold below, whoever makes it
// — a kill paying out, the merchant taking coin or giving it back — so the rule
// that a purse never goes below nothing is held in one place and every one of
// them publishes the same list afterwards.
//
// Here and not in game/commands/, for the reason combat.ts is in this directory
// too: the loader expects every file in that one to default-export an
// ICommandDef.
//
// Above progression.ts in the import graph, since a change has to publish the
// stat list built there, and that list reads gold from purse.ts rather than from
// here. Above equipment.ts too, since the trade further down has to know which
// blade is in hand before it buys one back. Nothing in this world imports this
// file but what changes gold, and the merchant's own file, whose import of the
// shape below is type-only and erased before Node sees it.

function writeGold(playerId: string, gold: number, engine: IEngineAPI): SetValueResult {
  return engine.setPlayerValue(playerId, GOLD_KEY, gold);
}

// How one engine call ended, as every file in this directory carries its own.
type Step =
  | { status: 'settled' }
  | { status: 'gone' }
  | { status: 'faulty'; message: string };

function stepAfterWrite(playerId: string, result: SetValueResult): Step {
  switch (result.status) {
    case 'set':
      return { status: 'settled' };

    case 'no-target':
      return { status: 'gone' };

    case 'invalid-key':
    case 'invalid-value':
      // The key and the shape are this world's own, so neither is anything a
      // player did.
      return {
        status: 'faulty',
        message: `Could not store gold for ${playerId}: ${result.status}`,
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

function stepAfterPublish(playerId: string, result: SetStatsResult): Step {
  switch (result.status) {
    case 'set':
      return { status: 'settled' };

    case 'no-target':
      // Gone before the publish. The gold is stored and the next join publishes
      // it, so nothing is lost by stopping here.
      return { status: 'gone' };

    case 'invalid-stats':
      // statsFor builds only what the engine accepts, so reaching this means the
      // two have drifted apart, which is a mistake in this world's code.
      return {
        status: 'faulty',
        message: `Could not publish stats for ${playerId}: ${result.status}`,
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

// One member per answer a caller acts on differently.
//
// `insufficient` carries what the player has, because the one who asked for more
// than that is about to tell them so, and a refusal that cannot say how short
// they fell sends them off to type score to find out. Nothing is written for it.
//
// `no-gold` is the player's purse failing the guard, which is no mistake of the
// caller's and nothing the player can fix by trying again; the value is left
// exactly as it is, as a refused grant leaves experience, and the next join is
// what replaces it.
//
// A fault in the publish rides on `changed` rather than replacing it, as it rides
// on grantExperience's `granted`, because by then the gold is stored and the
// player is owed whatever line the caller says about it.
//
// `faulty` alone is this world's own code getting it wrong: a delta that is not a
// whole number of coins, or none at all, or a total past the safe range.
export type ChangeGoldResult =
  | { status: 'changed'; gold: number; fault: string | undefined }
  | { status: 'insufficient'; gold: number }
  | { status: 'no-player' }
  | { status: 'no-gold' }
  | { status: 'faulty'; message: string };

// Adding to one player's gold, or taking from it, by a signed whole number of
// coins. One player and one delta, so that whoever decides who is owed what or
// who owes it calls this once for each and nothing here knows why.
//
// A delta of 0 is refused as faulty rather than answered as a change: a caller
// that asks to move nothing has worked something out wrong, and answering
// `changed` would hide that while costing a publish for nothing. A delta that is
// not a safe integer is refused the same way, since coins only come whole.
//
// Everything that can refuse is checked before anything is written, so a
// refusal leaves the purse as it was. A delta that would take it below zero is
// refused whole rather than clamped at zero: a counter charging five to somebody
// holding three has not been paid three, and saying `changed` would let it hand
// over the goods.
export function changeGold(playerId: string, delta: number, engine: IEngineAPI): ChangeGoldResult {
  if (!Number.isSafeInteger(delta) || delta === 0) {
    return {
      status: 'faulty',
      message: `Could not change gold for ${playerId} by ${delta}: not a non-zero whole number`,
    };
  }

  if (engine.getPlayer(playerId) === undefined) {
    return { status: 'no-player' };
  }

  const before = readGold(playerId, engine);

  if (before === undefined) {
    return { status: 'no-gold' };
  }

  const gold = before + delta;

  if (gold < 0) {
    return { status: 'insufficient', gold: before };
  }

  // Past the safe range the guard would refuse what was written, and the player
  // would read as unreadable from the next join on.
  if (!Number.isSafeInteger(gold)) {
    return {
      status: 'faulty',
      message: `Could not change gold for ${playerId} by ${delta}: the total is out of range`,
    };
  }

  const written = stepAfterWrite(playerId, writeGold(playerId, gold, engine));

  switch (written.status) {
    case 'settled':
      break;

    case 'gone':
      return { status: 'no-player' };

    case 'faulty':
      return written;

    default: {
      const unreported: never = written;
      return { status: 'faulty', message: `Unhandled step: ${JSON.stringify(unreported)}` };
    }
  }

  const published = stepAfterPublish(playerId, publishStats(playerId, engine));

  return {
    status: 'changed',
    gold,
    fault: published.status === 'faulty' ? published.message : undefined,
  };
}

// What a join found, for world.ts to act on, in settleExperience's shape and for
// its reason: `replaced` is its own member because the player carries on the
// same either way, but the creator has to hear that coin was lost.
export type SettleGoldResult =
  | { status: 'settled'; gold: number }
  | { status: 'replaced'; gold: number }
  | { status: 'gone' }
  | { status: 'faulty'; message: string };

// The gold this player enters with, settled as settleExperience settles
// experience. Nothing stored costs no write, since 0 is what it already reads
// as. A value the guard refuses is replaced with 0 here and only here: left in
// place it would refuse every coin earned or spent for as long as the row
// survives, and anywhere but the join the guard refusing one is no licence to
// write over it.
export function settleGold(playerId: string, engine: IEngineAPI): SettleGoldResult {
  const stored = readGold(playerId, engine);

  if (stored !== undefined) {
    return { status: 'settled', gold: stored };
  }

  const step = stepAfterWrite(playerId, writeGold(playerId, 0, engine));

  switch (step.status) {
    case 'settled':
      return { status: 'replaced', gold: 0 };

    case 'gone':
    case 'faulty':
      return step;

    default: {
      const unreported: never = step;
      return { status: 'faulty', message: `Unhandled step: ${JSON.stringify(unreported)}` };
    }
  }
}

// ── Trade ─────────────────────────────────────────────

// The world extending the contract for itself, as ILootBearer extends IEnemyDef.
// The loader takes the fields INPCDef declares and leaves the rest untouched, so
// a trader carries his prices in his own file and the engine never learns a
// price exists. Declared here and not in his file, for the reason IWeaponDef is
// in equipment.ts: two files have to agree about this shape, the one that writes
// a price list and this one, which reads it.
export interface IMerchantDef extends INPCDef {
  prices: readonly IPriceEntry[];
}

// One thing a trader deals in.
export interface IPriceEntry {
  // The id of an item definition, which becomes an instance's protoId.
  readonly item: string;
  // Whole coins asked for one. What he pays for one is half of this, rounded
  // down, so that buying a thing and selling it straight back always costs the
  // player the difference and never makes them anything.
  readonly price: number;
  // Whether he sells it. One he does not sell he still buys back, at half.
  readonly sells: boolean;
}

// What a trader can name, by import, as loot.ts lists its drops and for its
// reason: a second walk of game/items/ would be a loader to keep in step with
// the engine's. A new item a price list names goes here as well, or the entry
// naming it is skipped.
const goods: readonly IItemDef[] = [healingDraught, ironSword, rustySword];

// One usable line of a price list, joined to the name its item goes by, since
// that name is what a player types and what every answer spells back.
export interface IWare {
  readonly protoId: string;
  readonly name: string;
  // What he asks, whether or not he sells it.
  readonly price: number;
  readonly sells: boolean;
  // What he pays, which is 0 for something worth too little to halve: he takes
  // no gift of it and gives nothing for it, so that is a refusal.
  readonly buysFor: number;
}

// The usable part of one trader's list, read once at load as lootTableOf reads a
// creature's table and for its reasons. Checked rather than believed, because
// his file runs type-stripped: an id naming nothing in goods, a price that is not
// a positive whole number of coins, or a second entry for an item already priced
// is skipped, so one mistake costs that line and never the stall. Anything but
// `sells: true` is read as not for sale, since selling something by accident
// would hand out an item the creator never priced on purpose.
function waresOf(merchant: INPCDef): readonly IWare[] {
  const prices: unknown = (merchant as Partial<IMerchantDef>).prices;

  if (!Array.isArray(prices)) {
    return [];
  }

  const seen = new Set<string>();

  return prices.flatMap((entry: unknown): IWare[] => {
    if (typeof entry !== 'object' || entry === null) {
      return [];
    }

    const { item, price, sells } = entry as Partial<IPriceEntry>;
    const def = goods.find((good) => good.id === item);

    if (
      def === undefined ||
      seen.has(def.id) ||
      price === undefined ||
      !Number.isSafeInteger(price) ||
      price <= 0
    ) {
      return [];
    }

    seen.add(def.id);

    return [
      {
        protoId: def.id,
        name: def.name,
        price,
        sells: sells === true,
        buysFor: Math.floor(price / 2),
      },
    ];
  });
}

// The old merchant's list, in the order his file writes it, which is the order
// `list` reads it out in. One trader, so one list; a second would get a list of
// his own and a counter that knew which of them it was standing at.
const wares = waresOf(oldMerchant);

// Where a trade can happen at all: the room the player is in, when the merchant
// is standing in it too. Asked of the engine every time rather than read off his
// file, so the stall is wherever he is and nowhere he has been. His definition
// places one character, so its id is his id; a count on it would make his
// copies `old-merchant#2` and onwards, and only the first would keep a stall.
type Counter = { status: 'open' } | { status: 'no-merchant' } | { status: 'no-player' };

function counterFor(playerId: string, engine: IEngineAPI): Counter {
  const roomId = engine.getPlayerRoomId(playerId);

  if (roomId === undefined) {
    return { status: 'no-player' };
  }

  return engine.getCharacterRoomId(oldMerchant.id) === roomId
    ? { status: 'open' }
    : { status: 'no-merchant' };
}

// What `list` reads out. The purse rides along so a player reading prices can
// see what they can afford in the same answer, undefined when there is no
// readable record of it, for score's reason: a player told they have nothing
// would believe they had lost it.
export type ListResult =
  | {
      status: 'listed';
      selling: readonly IWare[];
      buying: readonly IWare[];
      gold: number | undefined;
    }
  | { status: 'no-merchant' }
  | { status: 'no-player' };

export function listWares(playerId: string, engine: IEngineAPI): ListResult {
  const counter = counterFor(playerId, engine);

  if (counter.status !== 'open') {
    return counter;
  }

  return {
    status: 'listed',
    selling: wares.filter((ware) => ware.sells),
    buying: wares.filter((ware) => ware.buysFor > 0),
    gold: readGold(playerId, engine),
  };
}

// One member per answer the buy command words differently.
//
// `refunded` is a sale that charged and then could not make the item, with the
// coin given back: the player is owed a line saying nothing changed, and the
// creator is owed the fault, which always rides on it. `faulty` alone is a
// failure nothing could undo, or one before anything was charged.
export type BuyResult =
  | {
      status: 'bought';
      item: IItemPublic;
      price: number;
      gold: number;
      fault: string | undefined;
    }
  | { status: 'refunded'; ware: IWare; gold: number; fault: string }
  | { status: 'not-sold'; selling: string[] }
  | { status: 'insufficient'; ware: IWare; gold: number }
  | { status: 'no-gold'; ware: IWare }
  | { status: 'no-merchant' }
  | { status: 'no-player' }
  | { status: 'faulty'; message: string };

// Buying one thing off the merchant's trestle, matched by name among what he
// sells the way the engine matches a take, so a fragment that would find the
// draught on a floor finds it here.
//
// Everything that can refuse is checked before any coin moves, so a refusal
// leaves the purse and the pack as they were. Then the charge, then the item,
// and never the other way round: an item made ahead of a charge that failed is
// a sword given away, while a charge ahead of an item that failed is coin the
// refund below can hand straight back.
export function buy(playerId: string, target: string, engine: IEngineAPI): BuyResult {
  const counter = counterFor(playerId, engine);

  if (counter.status !== 'open') {
    return counter;
  }

  const selling = wares.filter((ware) => ware.sells);
  const ware = matchByName(selling, target);

  if (ware === undefined) {
    return { status: 'not-sold', selling: selling.map((offered) => offered.name) };
  }

  const before = readGold(playerId, engine);

  if (before === undefined) {
    return { status: 'no-gold', ware };
  }

  // Asked here and not left to changeGold's own guard, which would answer the
  // same thing: here is where the answer is the refusal, before anything else
  // runs.
  if (before < ware.price) {
    return { status: 'insufficient', ware, gold: before };
  }

  const charged = changeGold(playerId, -ware.price, engine);

  switch (charged.status) {
    case 'changed':
      break;

    case 'insufficient':
      return { status: 'insufficient', ware, gold: charged.gold };

    case 'no-gold':
      return { status: 'no-gold', ware };

    case 'no-player':
    case 'faulty':
      return charged;

    default: {
      const unreported: never = charged;
      return { status: 'faulty', message: `Unhandled gold result: ${JSON.stringify(unreported)}` };
    }
  }

  const place: ItemPlace = { kind: 'player', id: playerId };
  const made = engine.createItem(ware.protoId, place);

  switch (made.status) {
    case 'created':
      return {
        status: 'bought',
        item: made.item,
        price: ware.price,
        gold: charged.gold,
        fault: charged.fault,
      };

    case 'no-prototype':
    case 'no-place':
      return refund(playerId, ware, createFault(ware.protoId, playerId, made), engine);

    default: {
      const unreported: never = made;
      return refund(
        playerId,
        ware,
        `Unhandled create result: ${JSON.stringify(unreported)}`,
        engine,
      );
    }
  }
}

// Why an item could not be made. Both answers are this world's mistake and not
// the player's: the id was checked against goods at load, and the player was
// connected for the charge a moment ago, with nothing in between that runs a
// hook.
function createFault(protoId: string, playerId: string, result: CreateItemResult): string {
  return `Could not make ${protoId} for ${playerId}: ${result.status}`;
}

// The charge given back after an item that could not be made. The cause rides on
// `refunded` either way, since the player is whole again but the creator still
// has a mistake to find. A refund that fails too is the one outcome that leaves
// the player short, and is a fault carrying both halves, so the log says what
// was taken as well as why.
function refund(playerId: string, ware: IWare, cause: string, engine: IEngineAPI): BuyResult {
  const back = changeGold(playerId, ware.price, engine);

  switch (back.status) {
    case 'changed':
      return {
        status: 'refunded',
        ware,
        gold: back.gold,
        fault: back.fault === undefined ? cause : `${cause}; ${back.fault}`,
      };

    case 'insufficient':
    case 'no-player':
    case 'no-gold':
      return {
        status: 'faulty',
        message: `${cause}; could not refund ${ware.price} gold to ${playerId}: ${back.status}`,
      };

    case 'faulty':
      return {
        status: 'faulty',
        message: `${cause}; could not refund ${ware.price} gold to ${playerId}: ${back.message}`,
      };

    default: {
      const unreported: never = back;
      return {
        status: 'faulty',
        message: `${cause}; unhandled gold result: ${JSON.stringify(unreported)}`,
      };
    }
  }
}

// One member per answer the sell command words differently.
//
// `restored` is a sale that took the item and then could not pay for it, with a
// copy put back in the pack: as `refunded` is for a purchase, the player is
// whole and the fault always rides on it.
export type SellResult =
  | {
      status: 'sold';
      item: IItemPublic;
      price: number;
      gold: number;
      fault: string | undefined;
    }
  | { status: 'restored'; item: IItemPublic; fault: string }
  | { status: 'not-carried'; carried: string[] }
  | { status: 'not-wanted'; item: IItemPublic }
  | { status: 'wielded'; item: IItemPublic }
  | { status: 'no-gold'; item: IItemPublic }
  | { status: 'no-merchant' }
  | { status: 'no-player' }
  | { status: 'faulty'; message: string };

// Selling one thing the player is carrying, matched by name the way the engine
// matches a drop. First match, as there: two of one thing share a name. The one
// difference is the blade in hand: when the name lands on it and the pack holds
// another of the same thing, the other is the one sold, since a player holding
// one sword and carrying a second means the spare.
//
// With no spare, the blade in hand is refused rather than lowered for the
// player, as drop lowers it, because a sale cannot be taken back by picking the
// thing up again: the player puts it away themselves, and is in no doubt about
// which one they gave up. Anything with no price on his list is refused,
// whatever it is worth to anybody else.
//
// Everything that can refuse is checked before anything is destroyed, the purse
// included, so a refusal leaves both as they were. Then the item, then the coin,
// and never the other way round: coin paid ahead of a destroy that failed is
// gold made from nothing, while a destroy ahead of a payment that failed is an
// item the restore below can put back.
export function sell(playerId: string, target: string, engine: IEngineAPI): SellResult {
  const counter = counterFor(playerId, engine);

  if (counter.status !== 'open') {
    return counter;
  }

  const carried = engine.getInventory(playerId);

  if (carried === undefined) {
    return { status: 'no-player' };
  }

  const named = matchByName(carried, target);

  if (named === undefined) {
    return { status: 'not-carried', carried: carried.map((held) => held.name) };
  }

  // The instance and not the prototype, as equipment.ts compares them: a second
  // sword in the pack is a different blade, and selling it leaves this one held.
  // So a name that lands on the blade in hand is read as its spare when there is
  // one, and only a blade with no spare is refused below.
  const wieldedId = readWielded(playerId, engine)?.item.id;
  const spare =
    named.id === wieldedId
      ? carried.find((held) => held.protoId === named.protoId && held.id !== wieldedId)
      : undefined;
  const item = spare ?? named;

  const ware = wares.find((priced) => priced.protoId === item.protoId && priced.buysFor > 0);

  if (ware === undefined) {
    return { status: 'not-wanted', item };
  }

  if (item.id === wieldedId) {
    return { status: 'wielded', item };
  }

  const before = readGold(playerId, engine);

  if (before === undefined) {
    return { status: 'no-gold', item };
  }

  // changeGold would refuse this as well, but only after the item had gone, so
  // it is asked here while refusing still costs nothing.
  if (!Number.isSafeInteger(before + ware.buysFor)) {
    return {
      status: 'faulty',
      message: `Could not pay ${playerId} ${ware.buysFor} gold: the total is out of range`,
    };
  }

  const place: ItemPlace = { kind: 'player', id: playerId };
  const destroyed = engine.destroyItem(place, item.id);

  switch (destroyed.status) {
    case 'destroyed':
      break;

    // Not connected any more, so the pack cannot be reached and nothing was
    // taken.
    case 'no-place':
      return { status: 'no-player' };

    // Matched out of this same pack a moment ago, with nothing in between that
    // runs a hook, so only a mistake in this world reaches here.
    case 'not-found':
      return { status: 'faulty', message: destroyFault(item, destroyed) };

    default: {
      const unreported: never = destroyed;
      return {
        status: 'faulty',
        message: `Unhandled destroy result: ${JSON.stringify(unreported)}`,
      };
    }
  }

  const paid = changeGold(playerId, ware.buysFor, engine);

  switch (paid.status) {
    case 'changed':
      return { status: 'sold', item, price: ware.buysFor, gold: paid.gold, fault: paid.fault };

    case 'insufficient':
    case 'no-player':
    case 'no-gold':
      return restore(
        playerId,
        item,
        `Could not pay ${playerId} ${ware.buysFor} gold: ${paid.status}`,
        engine,
      );

    case 'faulty':
      return restore(playerId, item, paid.message, engine);

    default: {
      const unreported: never = paid;
      return restore(
        playerId,
        item,
        `Unhandled gold result: ${JSON.stringify(unreported)}`,
        engine,
      );
    }
  }
}

function destroyFault(item: IItemPublic, result: DestroyItemResult): string {
  return `Could not take ${item.id} in trade: ${result.status}`;
}

// The item put back after a payment that failed. A fresh instance of the same
// prototype, because the engine has no call to undo a destroy: it has a new id
// and none of the values the old one carried. In this world that is at most a
// draught's loot expiry, which nothing reads while it is carried, and which the
// sweep in loot.ts stamps afresh if the copy is ever set down. The same thing to
// the player, who held one and holds one. A restore that fails too is the one
// outcome that leaves them short, and is a fault carrying both halves.
function restore(
  playerId: string,
  item: IItemPublic,
  cause: string,
  engine: IEngineAPI,
): SellResult {
  const made = engine.createItem(item.protoId, { kind: 'player', id: playerId });

  switch (made.status) {
    case 'created':
      return { status: 'restored', item: made.item, fault: cause };

    case 'no-prototype':
    case 'no-place':
      return {
        status: 'faulty',
        message: `${cause}; ${createFault(item.protoId, playerId, made)}, so ${item.id} is lost`,
      };

    default: {
      const unreported: never = made;
      return {
        status: 'faulty',
        message: `${cause}; unhandled create result: ${JSON.stringify(unreported)}`,
      };
    }
  }
}
