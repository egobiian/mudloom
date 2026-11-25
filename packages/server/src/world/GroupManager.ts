import { randomUUID } from 'node:crypto';

// A group as the manager hands it out: ids and nothing else, because ids are
// all it holds. Turning these into the IGroupPublic a client sees takes a
// username for each member, and usernames belong to whoever holds the
// connections, so the projection is the engine's and this shape stays on the
// server. memberIds is in join order, oldest first, and leaderId is always one
// of them.
export interface IGroupSnapshot {
  readonly id: string;
  readonly leaderId: string;
  readonly memberIds: readonly string[];
}

// What became of a create. One failure, already-grouped, but a union all the
// same so it reads like its siblings and can grow a case without every caller
// changing shape. There is no no-player here and in none of the results below:
// the manager cannot see connections, so whether a player is still there is the
// engine's to answer before it calls in.
export type GroupCreateResult =
  | { status: 'created'; group: IGroupSnapshot }
  | { status: 'already-grouped' };

// no-group is an id that names no current group, whether it never existed or
// the group has since dissolved. already-grouped covers being in this very
// group as well as another: either way the answer is to leave first, since a
// player is in at most one.
export type GroupJoinResult =
  | { status: 'joined'; group: IGroupSnapshot }
  | { status: 'no-group' }
  | { status: 'already-grouped' };

// left carries the group as it stands after the departure, because the caller
// is the one who tells the members still in it, and it needs to know who they
// are and who leads them now. Undefined when the departure emptied the group
// and there is nobody left to tell.
export type GroupLeaveResult =
  | { status: 'left'; group: IGroupSnapshot | undefined }
  | { status: 'not-grouped' };

// no-group is a stale group and not-member a wrong choice of person, which is
// why they are two answers rather than one.
export type GroupSetLeaderResult =
  | { status: 'set'; group: IGroupSnapshot }
  | { status: 'no-group' }
  | { status: 'not-member' };

// The manager's own record of a group, mutable where the snapshot is not.
// memberIds is an array rather than a Set because order is part of what it
// records: who has stood in the group longest is who inherits the lead.
interface IGroup {
  readonly id: string;
  leaderId: string;
  readonly memberIds: string[];
}

// Every group currently formed, held by id and nothing more. It knows nothing
// about connections, names, rooms or the transport: it is the bookkeeping of
// who is grouped with whom, and every rule it enforces is one that holds
// whatever the engine around it does — a player is in at most one group, a
// group always has a leader who is a member, and a group with nobody in it does
// not exist.
//
// Groups live in memory only. Nothing here is written to a store, and clear()
// is what the engine calls when it stops, so a group never outlives the run it
// was formed in.
export class GroupManager {
  private readonly groups = new Map<string, IGroup>();
  // playerId -> groupId, kept beside the groups so "which group is this player
  // in?" is one lookup rather than a walk over every group's members. It is
  // asked on every create and join, and by the engine whenever a player acts
  // as a member. The two maps change together in every method below, which is
  // what keeps a player from appearing in one and not the other.
  private readonly membership = new Map<string, string>();

  // The creator leads and is the first member. A random id rather than a
  // counter, so an id a client was once told cannot come to name a different
  // group after the first one dissolves.
  create(playerId: string): GroupCreateResult {
    if (this.membership.has(playerId)) {
      return { status: 'already-grouped' };
    }

    const group: IGroup = { id: randomUUID(), leaderId: playerId, memberIds: [playerId] };
    this.groups.set(group.id, group);
    this.membership.set(playerId, group.id);

    return { status: 'created', group: snapshot(group) };
  }

  // The group is looked up before the player, so a player who is grouped and
  // names a group that has dissolved hears that the group is gone, which is the
  // more specific of the two things wrong with the request.
  join(groupId: string, playerId: string): GroupJoinResult {
    const group = this.groups.get(groupId);
    if (group === undefined) {
      return { status: 'no-group' };
    }

    if (this.membership.has(playerId)) {
      return { status: 'already-grouped' };
    }

    group.memberIds.push(playerId);
    this.membership.set(playerId, group.id);

    return { status: 'joined', group: snapshot(group) };
  }

  // A leader who leaves hands the lead to the longest-standing member left,
  // which is the first in join order: a rule anyone in the group can predict,
  // rather than one that depends on who happened to act next. A group the
  // departure empties is deleted outright, so its id answers as unknown to
  // every method afterwards instead of naming a group with no one in it.
  leave(playerId: string): GroupLeaveResult {
    const groupId = this.membership.get(playerId);
    const group = groupId === undefined ? undefined : this.groups.get(groupId);
    if (group === undefined) {
      return { status: 'not-grouped' };
    }

    const index = group.memberIds.indexOf(playerId);
    if (index !== -1) {
      group.memberIds.splice(index, 1);
    }
    this.membership.delete(playerId);

    const successor = group.memberIds[0];
    if (successor === undefined) {
      this.groups.delete(group.id);
      return { status: 'left', group: undefined };
    }

    if (group.leaderId === playerId) {
      group.leaderId = successor;
    }

    return { status: 'left', group: snapshot(group) };
  }

  // Membership is read off the player's own entry rather than by searching the
  // group's list, which is the same answer in constant time. Naming the
  // current leader again is set and changes nothing: the request asked for a
  // state the group is already in, and calling that a failure would give the
  // caller an error to explain where nothing went wrong.
  setLeader(groupId: string, playerId: string): GroupSetLeaderResult {
    const group = this.groups.get(groupId);
    if (group === undefined) {
      return { status: 'no-group' };
    }

    if (this.membership.get(playerId) !== group.id) {
      return { status: 'not-member' };
    }

    group.leaderId = playerId;

    return { status: 'set', group: snapshot(group) };
  }

  groupOf(playerId: string): IGroupSnapshot | undefined {
    const groupId = this.membership.get(playerId);
    const group = groupId === undefined ? undefined : this.groups.get(groupId);
    return group === undefined ? undefined : snapshot(group);
  }

  get(groupId: string): IGroupSnapshot | undefined {
    const group = this.groups.get(groupId);
    return group === undefined ? undefined : snapshot(group);
  }

  // Every group gone at once, for the engine stopping. Nothing is told: the
  // connections the members would be told over are closing too.
  clear(): void {
    this.groups.clear();
    this.membership.clear();
  }
}

// A fresh frozen copy, members included, so nothing handed out is the
// manager's own record: a caller that pushed onto memberIds would otherwise
// add a member the membership map never heard of, and the two would disagree
// from then on. Frozen at runtime as well as readonly in the type, because
// what the engine passes along may reach code that checks no types.
function snapshot(group: IGroup): IGroupSnapshot {
  return Object.freeze({
    id: group.id,
    leaderId: group.leaderId,
    memberIds: Object.freeze([...group.memberIds]),
  });
}
