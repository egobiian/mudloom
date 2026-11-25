import { describe, expect, it } from 'vitest';

import type { IGroupSnapshot } from '../packages/server/src/world/GroupManager.ts';
import { GroupManager } from '../packages/server/src/world/GroupManager.ts';

// Unwraps a create so a test can carry on with the group it formed, failing
// loudly if the manager answered anything else.
function createGroup(manager: GroupManager, playerId: string): IGroupSnapshot {
  const result = manager.create(playerId);
  if (result.status !== 'created') {
    throw new Error(`expected created, got ${result.status}`);
  }
  return result.group;
}

// A group of the leader plus the given members, joined in the order listed.
function formGroup(manager: GroupManager, leaderId: string, ...others: string[]): string {
  const group = createGroup(manager, leaderId);
  for (const playerId of others) {
    expect(manager.join(group.id, playerId).status).toBe('joined');
  }
  return group.id;
}

describe('GroupManager.create', () => {
  it('makes the creator the leader and the only member', () => {
    const manager = new GroupManager();

    const group = createGroup(manager, 'alice');

    expect(group.leaderId).toBe('alice');
    expect(group.memberIds).toEqual(['alice']);
  });

  it('gives the group a uuid-shaped id', () => {
    const manager = new GroupManager();

    const group = createGroup(manager, 'alice');

    expect(group.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it('gives two creates different ids', () => {
    const manager = new GroupManager();

    const first = createGroup(manager, 'alice');
    const second = createGroup(manager, 'bob');

    expect(first.id).not.toBe(second.id);
  });

  it('answers already-grouped when the creator is already in a group, and changes nothing', () => {
    const manager = new GroupManager();
    const group = createGroup(manager, 'alice');

    const result = manager.create('alice');

    expect(result).toEqual({ status: 'already-grouped' });
    expect(manager.groupOf('alice')).toEqual(group);
    expect(manager.get(group.id)).toEqual(group);
  });

  it('answers already-grouped to a member who is not the leader, and changes nothing', () => {
    const manager = new GroupManager();
    const groupId = formGroup(manager, 'alice', 'bob');
    const before = manager.get(groupId);

    const result = manager.create('bob');

    expect(result).toEqual({ status: 'already-grouped' });
    expect(manager.get(groupId)).toEqual(before);
  });
});

describe('GroupManager.join', () => {
  it('lists members in the order they joined', () => {
    const manager = new GroupManager();
    const group = createGroup(manager, 'alice');

    manager.join(group.id, 'bob');
    const result = manager.join(group.id, 'carol');

    expect(result.status).toBe('joined');
    if (result.status === 'joined') {
      expect(result.group.memberIds).toEqual(['alice', 'bob', 'carol']);
      expect(result.group.leaderId).toBe('alice');
    }
  });

  it('answers no-group for an id that names no group', () => {
    const manager = new GroupManager();

    expect(manager.join('missing', 'alice')).toEqual({ status: 'no-group' });
    expect(manager.groupOf('alice')).toBeUndefined();
  });

  it('answers already-grouped for a player who is in another group', () => {
    const manager = new GroupManager();
    const first = createGroup(manager, 'alice');
    const second = createGroup(manager, 'bob');

    const result = manager.join(first.id, 'bob');

    expect(result).toEqual({ status: 'already-grouped' });
    expect(manager.get(first.id)?.memberIds).toEqual(['alice']);
    expect(manager.get(second.id)?.memberIds).toEqual(['bob']);
  });

  it('answers already-grouped for a player who is already in this same group', () => {
    const manager = new GroupManager();
    const groupId = formGroup(manager, 'alice', 'bob');

    const result = manager.join(groupId, 'bob');

    expect(result).toEqual({ status: 'already-grouped' });
    expect(manager.get(groupId)?.memberIds).toEqual(['alice', 'bob']);
  });

  it('answers no-group, not already-grouped, to a grouped player naming an unknown group', () => {
    const manager = new GroupManager();
    createGroup(manager, 'alice');

    expect(manager.join('missing', 'alice')).toEqual({ status: 'no-group' });
  });
});

describe('GroupManager membership', () => {
  it('keeps a player in at most one group across create and join', () => {
    const manager = new GroupManager();
    const first = createGroup(manager, 'alice');
    const second = createGroup(manager, 'bob');

    expect(manager.create('alice').status).toBe('already-grouped');
    expect(manager.join(second.id, 'alice').status).toBe('already-grouped');
    expect(manager.join(first.id, 'bob').status).toBe('already-grouped');

    expect(manager.groupOf('alice')?.id).toBe(first.id);
    expect(manager.groupOf('bob')?.id).toBe(second.id);
    expect(manager.get(first.id)?.memberIds).toEqual(['alice']);
    expect(manager.get(second.id)?.memberIds).toEqual(['bob']);
  });
});

describe('GroupManager.groupOf and get', () => {
  it('answer the same snapshot for a grouped player and the group id', () => {
    const manager = new GroupManager();
    const groupId = formGroup(manager, 'alice', 'bob');

    const byPlayer = manager.groupOf('bob');
    const byId = manager.get(groupId);

    expect(byPlayer).toBeDefined();
    expect(byPlayer).toEqual(byId);
    expect(byPlayer?.memberIds).toEqual(['alice', 'bob']);
  });

  it('answer undefined for an ungrouped player and for an unknown id', () => {
    const manager = new GroupManager();
    createGroup(manager, 'alice');

    expect(manager.groupOf('stranger')).toBeUndefined();
    expect(manager.get('missing')).toBeUndefined();
  });
});

describe('GroupManager.leave', () => {
  it('answers not-grouped for a player who is in no group', () => {
    const manager = new GroupManager();

    expect(manager.leave('alice')).toEqual({ status: 'not-grouped' });
  });

  it('keeps the leader when a non-leader leaves', () => {
    const manager = new GroupManager();
    const groupId = formGroup(manager, 'alice', 'bob', 'carol');

    const result = manager.leave('bob');

    expect(result.status).toBe('left');
    if (result.status === 'left') {
      expect(result.group?.leaderId).toBe('alice');
      expect(result.group?.memberIds).toEqual(['alice', 'carol']);
    }
    expect(manager.groupOf('bob')).toBeUndefined();
    expect(manager.get(groupId)?.leaderId).toBe('alice');
  });

  it('hands the lead to the longest-standing remaining member when the leader leaves', () => {
    const manager = new GroupManager();
    formGroup(manager, 'alice', 'bob', 'carol', 'dave');

    const result = manager.leave('alice');

    expect(result.status).toBe('left');
    if (result.status === 'left') {
      expect(result.group?.leaderId).toBe('bob');
      expect(result.group?.memberIds).toEqual(['bob', 'carol', 'dave']);
    }
  });

  it('still hands the lead by join order after a member in the middle has left', () => {
    const manager = new GroupManager();
    formGroup(manager, 'alice', 'bob', 'carol', 'dave');

    manager.leave('bob');
    const result = manager.leave('alice');

    expect(result.status).toBe('left');
    if (result.status === 'left') {
      expect(result.group?.leaderId).toBe('carol');
      expect(result.group?.memberIds).toEqual(['carol', 'dave']);
    }
  });

  it('dissolves the group when the last member leaves', () => {
    const manager = new GroupManager();
    const groupId = formGroup(manager, 'alice', 'bob');
    manager.leave('bob');

    const result = manager.leave('alice');

    expect(result).toEqual({ status: 'left', group: undefined });
    expect(manager.get(groupId)).toBeUndefined();
    expect(manager.groupOf('alice')).toBeUndefined();
    expect(manager.join(groupId, 'carol')).toEqual({ status: 'no-group' });
    expect(manager.setLeader(groupId, 'alice')).toEqual({ status: 'no-group' });
  });

  it('lets a player who left create a new group', () => {
    const manager = new GroupManager();
    const first = createGroup(manager, 'alice');
    manager.leave('alice');

    const second = createGroup(manager, 'alice');

    expect(second.id).not.toBe(first.id);
    expect(second.memberIds).toEqual(['alice']);
  });

  it('lets a player who left join another group', () => {
    const manager = new GroupManager();
    const first = formGroup(manager, 'alice', 'bob');
    const second = createGroup(manager, 'carol');
    manager.leave('bob');

    const result = manager.join(second.id, 'bob');

    expect(result.status).toBe('joined');
    expect(manager.get(first)?.memberIds).toEqual(['alice']);
    expect(manager.get(second.id)?.memberIds).toEqual(['carol', 'bob']);
  });
});

describe('GroupManager.setLeader', () => {
  it('makes a member the leader', () => {
    const manager = new GroupManager();
    const groupId = formGroup(manager, 'alice', 'bob');

    const result = manager.setLeader(groupId, 'bob');

    expect(result.status).toBe('set');
    if (result.status === 'set') {
      expect(result.group.leaderId).toBe('bob');
      expect(result.group.memberIds).toEqual(['alice', 'bob']);
    }
    expect(manager.get(groupId)?.leaderId).toBe('bob');
  });

  it('answers not-member for a player who is in no group', () => {
    const manager = new GroupManager();
    const groupId = formGroup(manager, 'alice');

    expect(manager.setLeader(groupId, 'stranger')).toEqual({ status: 'not-member' });
    expect(manager.get(groupId)?.leaderId).toBe('alice');
  });

  it('answers not-member for a member of a different group', () => {
    const manager = new GroupManager();
    const first = formGroup(manager, 'alice');
    formGroup(manager, 'bob');

    expect(manager.setLeader(first, 'bob')).toEqual({ status: 'not-member' });
    expect(manager.get(first)?.leaderId).toBe('alice');
  });

  it('answers no-group for an unknown id', () => {
    const manager = new GroupManager();
    createGroup(manager, 'alice');

    expect(manager.setLeader('missing', 'alice')).toEqual({ status: 'no-group' });
  });

  it('answers set and changes nothing when naming the current leader again', () => {
    const manager = new GroupManager();
    const groupId = formGroup(manager, 'alice', 'bob');
    const before = manager.get(groupId);

    const result = manager.setLeader(groupId, 'alice');

    expect(result.status).toBe('set');
    if (result.status === 'set') {
      expect(result.group).toEqual(before);
    }
    expect(manager.get(groupId)).toEqual(before);
  });

  it('hands the lead by join order when the new leader later leaves', () => {
    const manager = new GroupManager();
    const groupId = formGroup(manager, 'alice', 'bob', 'carol');
    manager.setLeader(groupId, 'carol');

    const result = manager.leave('carol');

    expect(result.status).toBe('left');
    if (result.status === 'left') {
      expect(result.group?.leaderId).toBe('alice');
      expect(result.group?.memberIds).toEqual(['alice', 'bob']);
    }
  });
});

describe('GroupManager snapshots', () => {
  it('are frozen, members included', () => {
    const manager = new GroupManager();
    const created = createGroup(manager, 'alice');
    const joined = manager.join(created.id, 'bob');
    const left = manager.leave('bob');
    const set = manager.setLeader(created.id, 'alice');

    const snapshots: (IGroupSnapshot | undefined)[] = [
      created,
      joined.status === 'joined' ? joined.group : undefined,
      left.status === 'left' ? left.group : undefined,
      set.status === 'set' ? set.group : undefined,
      manager.get(created.id),
      manager.groupOf('alice'),
    ];

    for (const snap of snapshots) {
      expect(snap).toBeDefined();
      expect(Object.isFrozen(snap)).toBe(true);
      expect(Object.isFrozen(snap?.memberIds)).toBe(true);
    }
  });

  it('do not change when the group changes after they were taken', () => {
    const manager = new GroupManager();
    const early = createGroup(manager, 'alice');

    manager.join(early.id, 'bob');
    manager.setLeader(early.id, 'bob');
    manager.leave('alice');

    expect(early.leaderId).toBe('alice');
    expect(early.memberIds).toEqual(['alice']);
    expect(manager.get(early.id)?.leaderId).toBe('bob');
    expect(manager.get(early.id)?.memberIds).toEqual(['bob']);
  });

  it('are fresh copies on every read', () => {
    const manager = new GroupManager();
    const group = createGroup(manager, 'alice');

    const first = manager.get(group.id);
    const second = manager.get(group.id);

    expect(first).toEqual(second);
    expect(first).not.toBe(second);
    expect(first?.memberIds).not.toBe(second?.memberIds);
  });
});

describe('GroupManager.clear', () => {
  it('forgets every group and every membership', () => {
    const manager = new GroupManager();
    const first = formGroup(manager, 'alice', 'bob');
    const second = formGroup(manager, 'carol');

    manager.clear();

    expect(manager.get(first)).toBeUndefined();
    expect(manager.get(second)).toBeUndefined();
    expect(manager.groupOf('alice')).toBeUndefined();
    expect(manager.groupOf('bob')).toBeUndefined();
    expect(manager.groupOf('carol')).toBeUndefined();
    expect(manager.join(first, 'dave')).toEqual({ status: 'no-group' });
    expect(manager.leave('alice')).toEqual({ status: 'not-grouped' });
  });

  it('lets previously grouped players create again', () => {
    const manager = new GroupManager();
    formGroup(manager, 'alice', 'bob');
    manager.clear();

    const alice = manager.create('alice');
    const bob = manager.create('bob');

    expect(alice.status).toBe('created');
    expect(bob.status).toBe('created');
  });
});
