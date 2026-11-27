import type { IItemPublic } from '@mudloom/shared';

// One row per prototype rather than one per instance. IItemPublic.protoId is
// what makes two instances of the same rusty sword interchangeable, and
// count is the only thing that tells them apart once grouped — the name
// and the portable flag come from whichever instance is seen first, since a
// prototype's instances agree on them.
export interface ItemGroup {
  protoId: string;
  name: string;
  // Carried from the first instance, which its siblings agree with. Present
  // only as false: absent means the item can be taken.
  portable?: boolean;
  // The command word the item proposes to its holder, from the first instance.
  verb?: string;
  count: number;
}

// Insertion order, not sorted: a group takes the position of its first
// instance in `items`, the order the server sent. Shared by the floor list
// and the inventory so both agree on what "the same item" means.
export function groupByProto(items: IItemPublic[]): ItemGroup[] {
  const groups = new Map<string, ItemGroup>();

  for (const item of items) {
    const existing = groups.get(item.protoId);
    if (existing !== undefined) {
      existing.count += 1;
      continue;
    }
    groups.set(item.protoId, {
      protoId: item.protoId,
      name: item.name,
      count: 1,
      // exactOptionalPropertyTypes: a property built with `undefined` is not
      // the same as one left off, so an absent field is spread away rather
      // than assigned.
      ...(item.portable === false ? { portable: false } : {}),
      ...(item.verb !== undefined ? { verb: item.verb } : {}),
    });
  }

  return [...groups.values()];
}
