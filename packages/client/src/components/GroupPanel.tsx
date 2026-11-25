import type { IGroupPublic } from '@mudloom/shared';

export interface GroupPanelProps {
  // The group as group:update last sent it, null when the player has none —
  // authoritative and replacing, the same rule room:update follows for a room.
  group: IGroupPublic | null;
  // Only used to mark the player's own entry; nothing is decided from it.
  playerId: string;
}

// Who the player is grouped with. Hidden entirely when there is no group, the
// same rule Sidebar's other panels follow: a heading over nothing would
// describe the feature, not the player's situation.
//
// Members are plain text and not buttons: there is no verb aimed at another
// player, so a click would be a control that does nothing. They are drawn in
// the order received, which is join order; the leader is marked and never
// moved. Keyed by player id, which is what the group itself names members by.
export function GroupPanel({ group, playerId }: GroupPanelProps) {
  if (group === null) {
    return null;
  }

  return (
    <div className="panel presence presence-group">
      <div className="presence-header">
        <span className="section-label">Group</span>
        <span className="presence-count">{group.members.length}</span>
      </div>
      {group.members.map((member) => (
        <div key={member.id} className="presence-row">
          <span className="presence-marker presence-marker-dot" aria-hidden="true">●</span>
          <div className="presence-body presence-line">
            <span className="presence-name">
              {member.username}
              {member.id === playerId && <span className="presence-self">{' (you)'}</span>}
            </span>
            {member.id === group.leaderId && <span className="presence-tag">leader</span>}
          </div>
        </div>
      ))}
    </div>
  );
}
