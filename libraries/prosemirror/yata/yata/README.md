Document is a Yata Document, which contains items.

A typical scenario:
1. A local edit produces a ProseMirror transaction.
2. `History.applyTransaction` applies its steps to the local `Document`.
3. Send `Document.toItems()` to a peer. Dispatch the steps returned by
   `Document.applyItems()` with `sync` set to `true`.

An item represents:
1. An opening tag.
2. A closing tag.
3. A text.
4. A node.
5. An attribute with a value, an attribute belongs to a parent item and a key.
6. A mark, similar to an attribute, except it belongs to a text item.


## Structural edits

A matched opening and closing tag keep their reciprocal `targetId` values.
A split or join that changes a partner creates new pairs. Both old tags stay
in the linked list as anchors. A `ReplaceAroundStep` preserves the items in
its gap, including text IDs.

Each item in the same structural edit carries
`structure: { client, startClock, endClock }`. Both clock bounds are inclusive.
A receiver waits for the full range and all external origins and targets.
It exposes the result to ProseMirror in a single step if the document changed.
The initial fragment uses the same protocol. Clients must understand this
field to apply structural changes atomically.

The deletion records in a group carry its effects. For example,
`{a:0}.deleted=true` and `{a:6}.deleted=true` can remove the old paragraph.
Sending a derived `deleted` flag on those original items would let an incomplete
delivery remove one side early. Snapshots keep losing operations so a new
replica can make the same choice.

- If replacements compete for an original pair, take the complete replacement
  with the smaller client ID, then the smaller starting clock. Independent
  replacements can both take effect. Text edits still merge by item ID.
- Deleting a whole paragraph takes priority over splitting it. A join can
  retain the other paragraph. Keep a complete pair for concurrent text or
  for the last empty block required by the schema.
- A block inserted or wrapped at the boundary of a concurrent join needs the
  boundary to remain. An empty wrapper that requires a child disappears.

## Local undo and redo

Each editor owns a `History` with up to 100 local events. Adjacent insertions
or consecutive deletions within 500 ms form one event. Switching from typing
to deleting starts a new event. A new local edit clears redo. A remote sync
neither enters the history nor clears redo. Reloading discards both stacks.

Each event remembers the original items and the `deleted` values to write.
Undo and redo append `SetAttrItem` records targeting those items directly.
For example, if A types `AB` and B inserts `X` between them, A can undo to
`X` and redo to `AXB`. The three text IDs stay the same.

For each target, the write with the largest clock wins. A larger client ID
breaks a tie. Receiving an item advances the local clock past its clock.
If A and B both delete the same item and A then receives B's delete, A's
undo writes `{a:5}.deleted=false` for an item with ID `{a:5}`. Both peers
show it after sync. An older snapshot cannot hide it again. The wire format
is unchanged, but both peers must implement this ordering and handle restores.

Undo and redo send tag changes as a complete structural edit. If A splits
`abcd` into `a|bcd` and B splits again into `a|b|cd`, undoing A joins only
A's boundary. Both peers see `ab|cd`. The join creates a matched pair and
keeps B's text and remaining boundary. The same schema and conflict rules
as other structural edits apply.

# Not TODO

- Node attributes are currently stored as plain objects. For proper CRDT behavior with concurrent attribute edits, they should probably be CRDT items themselves.
- ProseMirror Mark Data Structure and Mark Step implementation
