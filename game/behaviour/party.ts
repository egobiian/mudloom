import { matchByName } from '@mudloom/shared';
import type { IEngineAPI, IGroupPublic, IPlayerPublic } from '@mudloom/shared';

import { isFighting, isRecovering } from './combat.ts';
import { completesPeriod, ROUND_PULSES } from './rhythm.ts';

// How people band together in this world, written where a rule about one game
// belongs. The engine keeps who is with whom, who leads and how to reach them
// all at once, and nothing else: how many may travel together, that joining
// takes an invitation, who may extend one and how long it stands are this
// world's, and the whole of it is getGroup, createGroup and joinGroup.
//
// Here and not in game/commands/, for the reason combat.ts is in this directory
// too: the loader expects every file in that one to default-export an
// ICommandDef.

// The most people one party holds, its leader included. Four keeps a party
// small enough that everybody in it can follow what everybody else is doing.
export const MAX_PARTY_SIZE = 4;

// How long an invitation stands, in pulses: sixty seconds at the engine's
// default rate. Long enough to finish what you were typing and answer it, short
// enough that one nobody answered does not sit waiting for a player who has
// wandered off to do something else.
export const INVITE_PULSES = 240;

// One standing invitation. Both names are kept with it, because the line that
// says it lapsed or was declined names the other side, and has to read the
// same whatever has happened to that player since.
export interface IInvitation {
  readonly inviterId: string;
  readonly inviterName: string;
  readonly inviteeId: string;
  readonly inviteeName: string;
  // The pulse from which it no longer stands.
  readonly lapsesAt: number;
}

interface IPartyState {
  // The latest pulse the world's onPulse handed over. A command is given no
  // pulse number, and an invitation's lifetime is counted in pulses, so this is
  // what a command stamps a lapse from. Counted off the engine's own number
  // rather than a tally kept here, for the reason rhythm.ts gives: a tally of
  // our own would drift from every other period in the world.
  latestPulse: number;
  // Oldest first, so the most recent one a player received is the last of
  // theirs. In memory and never stored, because the groups an invitation leads
  // to do not survive a restart either.
  invitations: IInvitation[];
  // Who walks behind whoever leads their party. Ids alone, and no leader beside
  // them: following means the party's lead and not one person, so a handover
  // needs nothing rewritten here. In memory for the same reason invitations
  // are: the party it belongs to does not survive a restart.
  readonly followers: Set<string>;
}

// Per engine, because one process can run several and an invitation in one is
// no fact about another. Held weakly so a stopped engine takes its invitations
// with it.
const states = new WeakMap<IEngineAPI, IPartyState>();

function stateOf(engine: IEngineAPI): IPartyState {
  const existing = states.get(engine);

  if (existing !== undefined) {
    return existing;
  }

  const created: IPartyState = { latestPulse: 0, invitations: [], followers: new Set() };
  states.set(engine, created);
  return created;
}

// Called by the world on every pulse, before anything that could invite.
export function recordPulse(pulse: number, engine: IEngineAPI): void {
  stateOf(engine).latestPulse = pulse;
}

// What a player's name resolves against: the whole of who is online, by the
// name they chose. matchByName wants a `name`, and a player has a username.
function byUsername(
  players: readonly IPlayerPublic[],
): Array<{ name: string; player: IPlayerPublic }> {
  return players.map((player) => ({ name: player.username, player }));
}

function leaderOf(group: IGroupPublic): IPlayerPublic | undefined {
  return group.members.find((member) => member.id === group.leaderId);
}

// ── Inviting ─────────────────────────────────────────

export type InviteResult =
  | { status: 'invited'; inviter: IPlayerPublic; invitee: IPlayerPublic }
  | { status: 'no-player' }
  | { status: 'not-online' }
  | { status: 'self' }
  // yours tells "already with you" from "already with somebody else", since the
  // first needs no invitation at all and the second needs one to leave first.
  | { status: 'already-grouped'; invitee: IPlayerPublic; yours: boolean }
  // The leader by name, so the player knows whom to ask instead.
  | { status: 'not-leader'; leader: string }
  | { status: 'party-full' }
  | { status: 'already-invited'; invitee: IPlayerPublic };

// Checked in the order a player would want to hear about it: whether the name
// found anyone at all comes before anything about that person, and anything
// about them before what the inviter's own party allows.
//
// Inviting forms no group. A party of one waiting on an answer that never
// comes would be a party nobody asked for, so it is formed when somebody
// accepts, and not a moment before.
export function invite(inviterId: string, typed: string, engine: IEngineAPI): InviteResult {
  const inviter = engine.getPlayer(inviterId);

  if (inviter === undefined) {
    return { status: 'no-player' };
  }

  // Everybody online, wherever they stand: a party is for people who are not
  // in the same room as well as for those who are.
  const invitee = matchByName(byUsername(engine.getPlayers()), typed)?.player;

  if (invitee === undefined) {
    return { status: 'not-online' };
  }

  if (invitee.id === inviterId) {
    return { status: 'self' };
  }

  const own = engine.getGroup(inviterId);
  const theirs = engine.getGroup(invitee.id);

  if (theirs !== undefined) {
    return { status: 'already-grouped', invitee, yours: theirs.id === own?.id };
  }

  if (own !== undefined && own.leaderId !== inviterId) {
    return { status: 'not-leader', leader: leaderOf(own)?.username ?? 'someone else' };
  }

  // An inviter with no party is the first member of the one an acceptance
  // forms, so they count as one.
  if ((own?.members.length ?? 1) >= MAX_PARTY_SIZE) {
    return { status: 'party-full' };
  }

  const state = stateOf(engine);
  const pending = state.invitations.some(
    (invitation) => invitation.inviterId === inviterId && invitation.inviteeId === invitee.id,
  );

  // One per inviter, so that answering by name always means one invitation.
  // Refused rather than renewed: a second invite is far more often a repeated
  // keystroke than a wish to wind the clock back.
  if (pending) {
    return { status: 'already-invited', invitee };
  }

  state.invitations.push({
    inviterId,
    inviterName: inviter.username,
    inviteeId: invitee.id,
    inviteeName: invitee.username,
    lapsesAt: state.latestPulse + INVITE_PULSES,
  });

  return { status: 'invited', inviter, invitee };
}

// ── Answering ────────────────────────────────────────

// Which of a player's invitations an answer is about, for accept and decline
// alike. inviters carries the names that would have matched, so a name that
// missed is answered with the ones that would not have.
export type PickResult =
  | { status: 'picked'; invitation: IInvitation }
  | { status: 'none-pending' }
  | { status: 'not-found'; inviters: string[] };

// With no name, the most recent, which is the one whose line the player has
// just read. With one, matched most recent first, so that two inviters sharing
// a prefix resolve to the same one the bare word would.
function pick(inviteeId: string, typed: string, engine: IEngineAPI): PickResult {
  const pending = stateOf(engine)
    .invitations.filter((invitation) => invitation.inviteeId === inviteeId)
    .reverse();

  const latest = pending[0];

  if (latest === undefined) {
    return { status: 'none-pending' };
  }

  if (typed === '') {
    return { status: 'picked', invitation: latest };
  }

  const candidates = pending.map((invitation) => ({ name: invitation.inviterName, invitation }));
  const match = matchByName(candidates, typed);

  if (match === undefined) {
    return { status: 'not-found', inviters: pending.map((invitation) => invitation.inviterName) };
  }

  return { status: 'picked', invitation: match.invitation };
}

function consume(invitation: IInvitation, engine: IEngineAPI): void {
  const state = stateOf(engine);
  state.invitations = state.invitations.filter((standing) => standing !== invitation);
}

// The two refusals accept and decline share, worded once so the two commands
// cannot drift apart over the same mistake.
export function refusePick(
  playerId: string,
  typed: string,
  result: Exclude<PickResult, { status: 'picked' }>,
  engine: IEngineAPI,
): void {
  switch (result.status) {
    case 'none-pending':
      engine.sendTo(playerId, {
        type: 'error',
        content: 'You have no pending invitation.',
      });
      return;

    case 'not-found':
      engine.sendTo(playerId, {
        type: 'error',
        content:
          `You have no invitation from '${typed}'. ` +
          `Invitations from: ${result.inviters.join(', ')}.`,
      });
      return;

    default: {
      const unreported: never = result;
      throw new Error(`Unhandled pick result: ${JSON.stringify(unreported)}`);
    }
  }
}

export type AcceptResult =
  | { status: 'joined'; group: IGroupPublic; acceptor: IPlayerPublic }
  | { status: 'no-player' }
  | Exclude<PickResult, { status: 'picked' }>
  // Kept, unlike the rest: leaving is something the acceptor can do, and the
  // invitation is still good once they have.
  | { status: 'already-grouped' }
  // Each of these is about the inviter's side, and each consumes the
  // invitation, because what was offered is no longer there to accept.
  | { status: 'inviter-gone'; inviterName: string }
  | { status: 'inviter-not-leader'; inviterName: string }
  | { status: 'party-full'; inviterName: string }
  | { status: 'party-gone'; inviterName: string }
  | { status: 'party-changed'; inviterName: string }
  | { status: 'faulty'; message: string };

// Everything invite checked is checked again, because any of it can have
// changed while the invitation stood: the inviter left, handed the lead on or
// filled the party with somebody else's acceptance.
export function accept(acceptorId: string, typed: string, engine: IEngineAPI): AcceptResult {
  const acceptor = engine.getPlayer(acceptorId);

  if (acceptor === undefined) {
    return { status: 'no-player' };
  }

  const picked = pick(acceptorId, typed, engine);

  if (picked.status !== 'picked') {
    return picked;
  }

  const { invitation } = picked;
  const { inviterId, inviterName } = invitation;

  if (engine.getGroup(acceptorId) !== undefined) {
    return { status: 'already-grouped' };
  }

  if (engine.getPlayer(inviterId) === undefined) {
    consume(invitation, engine);
    return { status: 'inviter-gone', inviterName };
  }

  const existing = engine.getGroup(inviterId);

  if (existing !== undefined && existing.leaderId !== inviterId) {
    consume(invitation, engine);
    return { status: 'inviter-not-leader', inviterName };
  }

  if ((existing?.members.length ?? 1) >= MAX_PARTY_SIZE) {
    consume(invitation, engine);
    return { status: 'party-full', inviterName };
  }

  let group = existing;

  if (group === undefined) {
    const created = engine.createGroup(inviterId);

    switch (created.status) {
      case 'created':
        group = created.group;
        break;

      case 'no-player':
        consume(invitation, engine);
        return { status: 'inviter-gone', inviterName };

      // Checked ungrouped a moment ago with nothing in between, so only a
      // change this world did not foresee lands here. Answered as one, since
      // the acceptor cannot tell which party they would have been joining.
      case 'already-grouped':
        consume(invitation, engine);
        return { status: 'party-changed', inviterName };

      default: {
        const unreported: never = created;
        return {
          status: 'faulty',
          message: `Unhandled create group result: ${JSON.stringify(unreported)}`,
        };
      }
    }
  }

  // Undone if the join below fails, so that an acceptance that came to nothing
  // leaves the inviter as it found them rather than leading a party of one they
  // never formed. Whatever leaveGroup answers, they end up in no party, which is
  // the whole of what is wanted, so the answer is not read.
  const formed = existing === undefined;
  const undo = (): void => {
    if (formed) {
      engine.leaveGroup(inviterId);
    }
  };

  const joined = engine.joinGroup(acceptorId, group.id);

  switch (joined.status) {
    case 'joined': {
      // Every invitation to them goes, not only this one: they are in a party
      // now, and any other they accepted would be refused on that ground.
      const state = stateOf(engine);
      state.invitations = state.invitations.filter(
        (standing) => standing.inviteeId !== acceptorId,
      );
      return { status: 'joined', group: joined.group, acceptor };
    }

    case 'no-player':
      undo();
      return { status: 'no-player' };

    case 'no-group':
      undo();
      consume(invitation, engine);
      return { status: 'party-gone', inviterName };

    case 'already-grouped':
      undo();
      return { status: 'already-grouped' };

    default: {
      undo();
      const unreported: never = joined;
      return {
        status: 'faulty',
        message: `Unhandled join group result: ${JSON.stringify(unreported)}`,
      };
    }
  }
}

export type DeclineResult =
  | { status: 'declined'; invitation: IInvitation }
  | { status: 'no-player' }
  | Exclude<PickResult, { status: 'picked' }>;

export function decline(inviteeId: string, typed: string, engine: IEngineAPI): DeclineResult {
  if (engine.getPlayer(inviteeId) === undefined) {
    return { status: 'no-player' };
  }

  const picked = pick(inviteeId, typed, engine);

  if (picked.status !== 'picked') {
    return picked;
  }

  consume(picked.invitation, engine);
  return { status: 'declined', invitation: picked.invitation };
}

// ── Following ────────────────────────────────────────

export type FollowResult =
  // The leader is carried so the line can name who they will be walking behind.
  | { status: 'following'; leader: IPlayerPublic }
  | { status: 'stopped' }
  | { status: 'no-player' }
  | { status: 'not-grouped' }
  // Told apart from not-grouped because the answer is a different sentence: a
  // leader is in a party, and is the one person in it there is nobody to follow.
  | { status: 'leader' };

// One word for both ways, as the command is: a player who has forgotten
// whether they follow types it again and reads which way it went.
export function toggleFollow(playerId: string, engine: IEngineAPI): FollowResult {
  if (engine.getPlayer(playerId) === undefined) {
    return { status: 'no-player' };
  }

  const group = engine.getGroup(playerId);

  if (group === undefined) {
    return { status: 'not-grouped' };
  }

  const { followers } = stateOf(engine);

  if (group.leaderId === playerId) {
    // A flag a leader still carries came from before they took the lead, by a
    // handover this file was not told about. Dropped here so that it cannot
    // come back to life the day they hand the lead on again.
    followers.delete(playerId);
    return { status: 'leader' };
  }

  if (followers.delete(playerId)) {
    return { status: 'stopped' };
  }

  const leader = leaderOf(group);

  // Read off the same group that named the leader, so only a group this world
  // did not foresee lands here. Answered as no party at all rather than as a
  // follow behind nobody.
  if (leader === undefined) {
    return { status: 'not-grouped' };
  }

  followers.add(playerId);
  return { status: 'following', leader };
}

// For every way out of a party or a lead: leaving, both sides of a handover,
// and the session ending. An ex-member's flag is harmless while they are
// in no party, since bringFollowers reads only the leader's current members,
// but it would come back to life in the next party they joined.
export function stopFollowing(playerId: string, engine: IEngineAPI): void {
  states.get(engine)?.followers.delete(playerId);
}

// Called by a step once the leader has arrived, and only by a step: following
// is walking behind somebody, so a teleport, a respawn or a creature's return
// takes nobody along. Fleeing is a step, so a leader who runs brings whoever
// is following and not fighting, and that is meant: the party runs with them.
//
// Each follower is moved with movePlayer and not with a step, so that their
// arrival can never set off another round of following; only the leader's
// step brings anybody. The group is read after the leader's move, which is the
// world as their arrival left it.
export function bringFollowers(
  leaderId: string,
  originRoomId: string,
  direction: string,
  engine: IEngineAPI,
): void {
  const group = engine.getGroup(leaderId);

  if (group === undefined || group.leaderId !== leaderId) {
    return;
  }

  const leader = leaderOf(group);
  const { followers } = stateOf(engine);

  // They cannot follow themselves, so a flag left from before they led means
  // nothing, and it is cheaper to drop it here than to explain it later.
  followers.delete(leaderId);

  if (leader === undefined) {
    return;
  }

  // Join order, which is the order getGroup hands members out in, so the
  // longest-standing member is the first through the door behind the leader.
  for (const member of group.members) {
    if (member.id === leaderId || !followers.has(member.id)) {
      continue;
    }

    // Only those who were beside the leader when they set off. A follower
    // elsewhere has no door to walk through behind them, and their flag stays
    // for the next time the two of them stand together.
    if (engine.getPlayerRoomId(member.id) !== originRoomId) {
      continue;
    }

    // Down and waiting on the move to the recovery room, which is already on
    // its way: dragging them along would only show them a room they leave a
    // pulse later. Silent, since the line that knocked them down has said what
    // is happening to them, and still following once they are back on their feet.
    if (isRecovering(member.id, engine)) {
      continue;
    }

    // Walking off would end their fight, which is a decision of theirs and
    // not their leader's. Still following, so the next step brings them once
    // the fight is over.
    if (isFighting(member.id, engine)) {
      engine.sendTo(member.id, { type: 'combat', content: 'You stay behind to fight.' });
      continue;
    }

    const result = engine.movePlayer(member.id, direction, { announce: true });

    switch (result.status) {
      case 'moved':
        // After the move rather than before it, as flee words its own line: a
        // refused move means they never went. The room's name has gone out
        // behind its state already, so this is the line that says why.
        engine.sendTo(member.id, { type: 'info', content: `You follow ${leader.username}.` });
        break;

      // The leader walked through the same exit from the same room a moment
      // ago, so either of these means something about the room changed under
      // the leader's arrival. Still following: the next step may well work.
      case 'no-exit':
      case 'broken-world':
        engine.sendTo(member.id, {
          type: 'error',
          content: `You could not follow ${leader.username} ${direction}.`,
        });
        break;

      case 'no-player':
        // Gone between the leader's step and theirs. Nobody left to tell.
        break;

      case 'scheduled':
        // A command is never running inside a move, and this runs from one, so
        // only a hook that called a command's step could be handed this. The
        // move happens on the next pulse and announces itself then; there is
        // nothing to say before it does.
        break;

      default: {
        const unreported: never = result;
        throw new Error(`Unhandled move result: ${JSON.stringify(unreported)}`);
      }
    }
  }
}

// ── Lapsing and leaving ──────────────────────────────

// Invitations whose time is up, removed and both sides told. Run from the
// world's pulse on the round and not on every beat: a lifetime of a minute
// loses nothing to being checked every two seconds. Removed before anybody is
// told, so nothing a line sets off can find one that has already lapsed.
export function sweepLapsedInvitations(pulse: number, engine: IEngineAPI): void {
  const state = stateOf(engine);
  const lapsed = state.invitations.filter((invitation) => invitation.lapsesAt <= pulse);

  if (lapsed.length === 0) {
    return;
  }

  state.invitations = state.invitations.filter((invitation) => invitation.lapsesAt > pulse);

  for (const { inviterId, inviterName, inviteeId, inviteeName } of lapsed) {
    if (engine.getPlayer(inviterId) !== undefined) {
      engine.sendTo(inviterId, {
        type: 'info',
        content: `Your invitation to ${inviteeName} has lapsed.`,
      });
    }

    if (engine.getPlayer(inviteeId) !== undefined) {
      engine.sendTo(inviteeId, {
        type: 'info',
        content: `${inviterName}'s invitation has lapsed.`,
      });
    }
  }
}

// Every invitation a player sent or received, gone with their session, and
// silently: the other side will read that they left the game, which says it
// already, and an invitation from somebody who is not there cannot be answered.
export function forgetInvitations(playerId: string, engine: IEngineAPI): void {
  const state = stateOf(engine);
  state.invitations = state.invitations.filter(
    (invitation) => invitation.inviterId !== playerId && invitation.inviteeId !== playerId,
  );
}

// Run from the world's onPlayerLeave, which comes before the engine takes the
// player out of their group, so the group can still be read. Sent to the
// members staying and not through broadcastToGroup, because that reaches the
// leaver too, and their session is over: the engine itself tells the leaver
// nothing at this point, and a line about their own departure arriving after
// it would read as something still going on.
export function announceDeparture(playerId: string, engine: IEngineAPI): void {
  const player = engine.getPlayer(playerId);
  const group = engine.getGroup(playerId);

  if (player === undefined || group === undefined) {
    return;
  }

  for (const member of group.members) {
    if (member.id !== playerId) {
      engine.sendTo(member.id, {
        type: 'system',
        content: `${player.username} has left the game.`,
      });
    }
  }
}
