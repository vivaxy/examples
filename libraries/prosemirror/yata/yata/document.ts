import type { Schema, Node, Fragment } from 'prosemirror-model';
import { Slice } from 'prosemirror-model';
import type {
  Step,
  AddMarkStep,
  RemoveMarkStep,
  ReplaceAroundStep,
} from 'prosemirror-transform';
import { ReplaceStep } from 'prosemirror-transform';
import {
  ClosingTagItem,
  OpeningTagItem,
  SetAttrItem,
  sliceToItems,
  fragmentToItems,
  itemIdKey,
  itemsToSlice,
  Item,
  TextItem,
  NodeItem,
} from './item.js';
import type {
  AnyItemJSON,
  ItemID,
  ClientMap,
  ItemChange,
  StructureChange,
} from './types.js';

export class Position {
  doc: Document;
  pos: number;
  left: Item | null;
  right: Item | null;
  paths: OpeningTagItem[];

  constructor(doc: Document) {
    this.doc = doc;
    this.pos = 0;
    this.left = null;
    this.right = doc.head;
    this.paths = [];
  }

  canForward(): boolean {
    return this.right !== null;
  }

  forward(): void {
    this.forwardToDeletionEnd();
    this.forwardItem();
    this.forwardToDeletionEnd();
  }

  forwardItem(): void {
    if (!this.canForward()) {
      throw new Error(`Unexpected position ${this.pos + 1}`);
    }
    this.left = this.right;
    this.right = this.right!.right;
    if (!this.left!.deleted && !(this.left instanceof SetAttrItem)) {
      this.pos += 1;
      if (this.left instanceof OpeningTagItem) {
        this.paths.push(this.left);
      }
      if (this.left instanceof ClosingTagItem) {
        this.paths.pop();
      }
    }
  }

  forwardToDeletionEnd(): void {
    while (
      this.right &&
      (this.right.deleted || this.right instanceof SetAttrItem)
    ) {
      this.forwardItem();
    }
  }
}

function structureKey(change: StructureChange): string {
  return itemIdKey({ client: change.client, clock: change.startClock });
}

let docId = 0;

export class Document {
  head: Item | null;
  client: string;
  clock: number;
  // The winning write orders updates. Item.deleted is the visible state.
  readonly deletionWrites = new Map<Item, SetAttrItem>();
  // Group fragments by clock before waiting for external neighbors and targets.
  private readonly fragments = new Map<string, Map<number, AnyItemJSON>>();
  private readonly waiting = new Map<string, Map<string, AnyItemJSON[]>>();

  static fromNodes(nodes: Fragment): Document {
    const doc = new Document();
    doc.replaceItems(0, 0, fragmentToItems(nodes));
    return doc;
  }

  constructor(
    client: string = `doc${docId++}`,
    // Math.random().toString(36).slice(2)
  ) {
    this.head = null;
    this.client = client;
    this.clock = 0;
  }

  replaceItems(from: number, to: number, items: Item[]): void {
    this.replaceAroundItems(from, to, from, from, items, 0);
  }

  replaceAroundItems(
    from: number,
    to: number,
    gapFrom: number,
    gapTo: number,
    items: Item[],
    insert: number,
  ): void {
    const before = this.toArray().filter(
      (item) => !item.deleted && !(item instanceof SetAttrItem),
    );
    const after = [
      ...before.slice(0, from),
      ...items.slice(0, insert),
      ...before.slice(gapFrom, gapTo),
      ...items.slice(insert),
      ...before.slice(to),
    ];
    // Match the final sequence, including the retained gap of a ReplaceAroundStep.
    // If either end changes, both ends need fresh IDs. Never redirect an old pair.
    const stack: number[] = [];
    for (let i = 0; i < after.length; i++) {
      const item = after[i];
      if (item instanceof OpeningTagItem) stack.push(i);
      if (!(item instanceof ClosingTagItem)) continue;
      const start = stack.pop();
      if (start === undefined) throw new Error('Missing opening tag');
      const open = after[start] as OpeningTagItem;
      if (
        open.targetId &&
        item.id &&
        itemIdKey(open.targetId) === itemIdKey(item.id)
      )
        continue;
      if (open.id) after[start] = new OpeningTagItem(open.tagName, open.attrs);
      if (item.id || item.tagName !== open.tagName)
        after[i] = new ClosingTagItem(open.tagName);
    }
    if (stack.length) throw new Error('Missing closing tag');

    const pos = this.resolvePosition(0);
    const created: Item[] = [];
    let structural = false;
    const integrate = (item: Item) => {
      item.integrate(pos);
      created.push(item);
      if (item instanceof OpeningTagItem) structural = true;
    };
    // Keep each replacement just outside the original pair. Its deletion
    // record anchors the new boundary at a gap shared with adjacent blocks.
    for (let i = 0; i <= after.length; i++) {
      let start = i;
      while (i < after.length && !after[i].id) i++;
      while (pos.right && pos.right !== after[i]) {
        const removed = pos.right;
        if (removed instanceof ClosingTagItem) {
          structural = true;
          removed.delete();
          pos.forwardItem();
        }
        integrate(new SetAttrItem(removed.id!, 'deleted', true));
        if (removed instanceof OpeningTagItem) {
          while (start < i && after[start] instanceof OpeningTagItem)
            integrate(after[start++]);
        }
        pos.forwardToDeletionEnd();
      }
      for (let j = start; j < i; j++) integrate(after[j]);
      if (pos.right) pos.forward();
    }

    if (structural) {
      const structure = {
        client: this.client,
        startClock: created[0].id!.clock,
        endClock: this.clock - 1,
      };
      for (const item of created) item.structure = structure;
    }
  }

  resolvePosition(value: number = 0): Position {
    const pos = new Position(this);
    pos.forwardToDeletionEnd();
    while (pos.pos < value) {
      pos.forward();
    }
    return pos;
  }

  applyStep(step: Step): void {
    if ('slice' in step && 'from' in step && 'to' in step) {
      if ('gapFrom' in step && 'gapTo' in step && 'insert' in step) {
        this.applyReplaceAroundStep(step as ReplaceAroundStep);
      } else {
        this.applyReplaceStep(step as ReplaceStep);
      }
    } else if ('mark' in step) {
      throw new Error('Mark steps are not implemented');
    } else {
      throw new Error('Unexpected step');
    }
  }

  applyReplaceStep(step: ReplaceStep): void {
    this.replaceItems(step.from, step.to, sliceToItems(step.slice));
  }

  applyReplaceAroundStep(step: ReplaceAroundStep): void {
    this.replaceAroundItems(
      step.from,
      step.to,
      step.gapFrom,
      step.gapTo,
      sliceToItems(step.slice),
      step.insert,
    );
  }

  applyAddMarkStep(_step: AddMarkStep): void {
    throw new Error('applyAddMarkStep is not implemented');
  }

  applyRemoveMarkStep(_step: RemoveMarkStep): void {
    throw new Error('applyRemoveMarkStep is not implemented');
  }

  toHTMLString(): string {
    let item = this.head;
    let output = '';
    while (item) {
      output += item.toHTMLString();
      item = item.right;
    }
    return output;
  }

  toArray(): Item[] {
    const output: Item[] = [];
    let item = this.head;
    while (item) {
      output.push(item);
      item = item.right;
    }
    return output;
  }

  /**
   * Converts the document to a string representation.
   * Includes the document's client ID, clock value, and a visualization of all items
   * with their individual client:clock IDs.
   *
   * @returns String representation of the document
   * @example
   * const doc = createDocWithParagraph('hi');
   * console.log(doc.toString());
   * // Output:
   * // Document(client: abc123, clock: 4)
   * // Open(paragraph){abc123:0} -> Text(h){abc123:1} -> Text(i){abc123:2} -> Close(paragraph){abc123:3}
   */
  toString(): string {
    const itemsStr = this.toArray()
      .map((item) => {
        let repr = '';
        if (item instanceof TextItem) {
          repr = `Text(${item.text})`;
        } else if (item instanceof OpeningTagItem) {
          const targetInfo = item.targetId
            ? `→{${item.targetId.client}:${item.targetId.clock}}`
            : '';
          repr = `Open(${item.tagName}${targetInfo})`;
        } else if (item instanceof ClosingTagItem) {
          const targetInfo = item.targetId
            ? `←{${item.targetId.client}:${item.targetId.clock}}`
            : '';
          repr = `Close(${item.tagName}${targetInfo})`;
        } else if (item instanceof NodeItem) {
          repr = `Node(${item.tagName})`;
        } else if (item instanceof SetAttrItem) {
          // Format value based on type
          let valueStr;
          if (
            typeof item.value === 'object' &&
            item.value !== null &&
            'client' in item.value &&
            'clock' in item.value
          ) {
            // It's an ItemID
            valueStr = `{${item.value.client}:${item.value.clock}}`;
          } else {
            valueStr = JSON.stringify(item.value);
          }
          repr = `setAttr({${item.target.client}:${item.target.clock}}.${item.key}:${valueStr})`;
        } else {
          repr = 'Item';
        }

        // Add client:clock ID
        const idStr = item.id
          ? `{${item.id.client}:${item.id.clock}}`
          : '{no-id}';
        repr += idStr;

        return item.deleted ? `${repr}[DEL]` : repr;
      })
      .join(' -> ');

    return `Document(client: ${this.client}, clock: ${this.clock})\n${itemsStr}`;
  }

  toItems(): ClientMap {
    const clientMap: ClientMap = {};
    const items = this.toArray();
    // A partial snapshot must not apply a deletion or a conflict decision early.
    const structuralDeletes = new Set<string>();
    for (const item of items) {
      if (
        item.structure &&
        item instanceof SetAttrItem &&
        item.key === 'deleted'
      ) {
        structuralDeletes.add(itemIdKey(item.target));
      }
    }
    items.forEach(function (item) {
      if (!clientMap[item.id!.client]) {
        clientMap[item.id!.client] = [];
      }
      const json = item.toJSON();
      if (
        structuralDeletes.has(itemIdKey(json.id)) ||
        (item.structure &&
          (item instanceof OpeningTagItem || item instanceof ClosingTagItem))
      ) {
        delete json.deleted;
      }
      clientMap[item.id!.client].push(json);
    });
    Object.keys(clientMap).forEach(function (client) {
      clientMap[client] = clientMap[client].sort(function (a, b) {
        return a.id.clock - b.id.clock;
      });
    });
    return clientMap;
  }

  applyItems(clientMap: ClientMap, schema: Schema): ReplaceStep[] {
    // Structural edits are projected as a single diff from this document.
    const pmDoc = this.toProseMirrorDoc(schema);

    const changes: ItemChange[] = [];

    const known = new Map<string, Item>();
    for (let item = this.head; item; item = item.right) {
      known.set(itemIdKey(item.id!), item);
    }
    const queue = this.collectBatches(clientMap, known);
    let structural = false;
    for (const batch of queue) {
      const first = batch[0];
      const key = itemIdKey(first.id);
      const existing = known.get(key);
      if (existing && (!first.deleted || existing.deleted)) continue;
      const missing = !existing && this.missingDependency(batch, known);
      if (missing) {
        const pending =
          this.waiting.get(missing) ?? new Map<string, AnyItemJSON[]>();
        if (!pending.get(key)?.[0].deleted) pending.set(key, batch);
        this.waiting.set(missing, pending);
        continue;
      }

      for (const json of batch) {
        const id = itemIdKey(json.id);
        const item = Item.fromJSON(json);
        const change = item.putIntoDocument(this);
        if (change) {
          changes.push(change);
          // Tags integrated directly can arrive without a StructureChange.
          if (
            change.item instanceof OpeningTagItem ||
            change.item instanceof ClosingTagItem
          ) {
            structural = true;
          }
        }
        if (!known.has(id)) known.set(id, item);
        const waiting = this.waiting.get(id);
        if (waiting) {
          this.waiting.delete(id);
          for (const dependent of waiting.values()) queue.push(dependent);
        }
      }
      if (!existing && first.structure) {
        this.fragments.delete(key);
        structural = true;
      }
    }

    if (changes.length === 0 && !structural) return [];
    if (this.resolveStructures(known, schema) || structural) {
      // One step exposes only the final, balanced structure to ProseMirror.
      const next = this.toProseMirrorDoc(schema);
      const start = pmDoc.content.findDiffStart(next.content);
      if (start === null) return [];
      const end = pmDoc.content.findDiffEnd(next.content)!;
      const overlap = Math.max(0, start - Math.min(end.a, end.b));
      return [
        new ReplaceStep(
          start,
          end.a + overlap,
          next.slice(start, end.b + overlap),
        ),
      ];
    }
    return this.changesToSteps(changes, schema);
  }

  private collectBatches(
    clientMap: ClientMap,
    known: Map<string, Item>,
  ): AnyItemJSON[][] {
    const queue: AnyItemJSON[][] = [];
    const ready = new Set<string>();
    for (const json of Object.values(clientMap).flat()) {
      // clock is the next unused local ID, even if this write must wait.
      this.clock = Math.max(this.clock, json.id.clock + 1);
      const existing = known.get(itemIdKey(json.id));
      if (existing && (!json.deleted || existing.deleted)) continue;
      if (!json.structure || existing) {
        queue.push([json]);
        continue;
      }
      const key = structureKey(json.structure);
      const parts = this.fragments.get(key) ?? new Map<number, AnyItemJSON>();
      this.fragments.set(key, parts);
      if (!parts.get(json.id.clock)?.deleted) parts.set(json.id.clock, json);
      if (
        parts.size ===
        json.structure.endClock - json.structure.startClock + 1
      ) {
        ready.add(key);
      }
    }

    for (const key of ready) {
      const parts = this.fragments.get(key)!;
      queue.push([...parts.values()].sort((a, b) => a.id.clock - b.id.clock));
    }
    return queue;
  }

  private missingDependency(
    batch: AnyItemJSON[],
    known: Map<string, Item>,
  ): string | undefined {
    for (const item of batch) {
      const refs = [item.originalLeft, item.originalRight];
      if (item.type === 'setAttr') refs.push(item.target);
      for (const id of refs) {
        if (!id) continue;
        // A later local neighbor cannot have been a prerequisite at creation.
        if (id.client === item.id.client && id.clock > item.id.clock) continue;
        if (
          item.structure &&
          id.client === item.structure.client &&
          id.clock >= item.structure.startClock &&
          id.clock <= item.structure.endClock
        )
          continue;
        const key = itemIdKey(id);
        if (!known.has(key)) return key;
      }
    }
  }

  private resolveStructures(known: Map<string, Item>, schema: Schema): boolean {
    // Recompute from all complete edits, including earlier losing edits.
    // Each opening represents a pair. The two ends always change together.
    interface Replacement {
      first: Item;
      removed: OpeningTagItem[];
      restored: OpeningTagItem[];
      added: OpeningTagItem[];
      deletedText: boolean;
      insertedText: boolean;
    }
    const groups = new Map<string, Replacement>();
    const tags: OpeningTagItem[] = [];
    const writes: {
      open: OpeningTagItem;
      item: SetAttrItem;
      group: Replacement;
    }[] = [];
    for (let item = this.head; item; item = item.right) {
      if (item instanceof OpeningTagItem) tags.push(item);
      if (!item.structure) continue;
      const key = structureKey(item.structure);
      let group = groups.get(key);
      if (!group) {
        group = {
          first: known.get(key)!,
          removed: [],
          restored: [],
          added: [],
          deletedText: false,
          insertedText: false,
        };
        groups.set(key, group);
      }
      if (item instanceof OpeningTagItem) group.added.push(item);
      if (item instanceof TextItem) group.insertedText = true;
      if (item instanceof SetAttrItem && item.key === 'deleted') {
        const target = known.get(itemIdKey(item.target));
        if (target instanceof OpeningTagItem) {
          writes.push({ open: target, item, group });
          if (item.value) group.removed.push(target);
          else group.restored.push(target);
        }
        if (target instanceof TextItem && item.value) group.deletedText = true;
      }
    }

    if (!writes.length) return false;
    // Replacing a pair also hides it, but it doesn't delete the whole block.
    // A split after restoring a block must not revive its earlier deletion.
    const deleted = new Set<OpeningTagItem>();
    for (const { open, item, group } of writes.sort((a, b) =>
      a.item.compareVersion(b.item),
    )) {
      if (group.added.length || (group.removed.length && group.restored.length))
        continue;
      if (item.value && this.deletionWrites.get(open)?.value) deleted.add(open);
      else deleted.delete(open);
    }
    const replacements: Replacement[] = [];
    const occupied = new Map<OpeningTagItem, OpeningTagItem>();
    const rejected = new Set<OpeningTagItem>();
    for (const group of groups.values()) {
      // A batch that switches pairs back on is replaying an earlier edit.
      // It supplies visibility writes, not a new competing replacement.
      if (group.restored.length) continue;
      if (!group.removed.length) {
        // A block inserted or wrapped at a paragraph boundary needs that
        // boundary. A concurrent join across it would nest or cross blocks.
        for (const open of group.added) {
          if (this.deletionWrites.get(open)?.value) continue;
          for (const tag of [open, known.get(itemIdKey(open.targetId!))!]) {
            const left =
              tag.originalLeft && known.get(itemIdKey(tag.originalLeft));
            const right =
              tag.originalRight && known.get(itemIdKey(tag.originalRight));
            if (
              left instanceof ClosingTagItem &&
              right instanceof OpeningTagItem
            ) {
              occupied.set(
                known.get(itemIdKey(left.targetId!)) as OpeningTagItem,
                right,
              );
            }
          }
        }
      } else if (group.added.length) {
        // Undo hides the new pairs and restores their source pairs together.
        // Other edits competing for the same source can now win.
        const reversed = group.added.some((open) => {
          const write = this.deletionWrites.get(open);
          if (!write?.value || !write.structure) return false;
          const batch = groups.get(structureKey(write.structure))!;
          return batch.restored.some((source) =>
            group.removed.includes(source),
          );
        });
        if (reversed) {
          for (const open of group.added) rejected.add(open);
        } else replacements.push(group);
      }
    }

    const containsText = (open: OpeningTagItem) => {
      const close = known.get(itemIdKey(open.targetId!));
      for (let item = open.right; item && item !== close; item = item.right) {
        if (
          !item.deleted &&
          (item instanceof TextItem ||
            (item instanceof NodeItem && schema.nodes[item.tagName]?.isInline))
        )
          return true;
      }
      return false;
    };
    const claimed = new Set<OpeningTagItem>();
    // Clearing the only paragraph inserts an empty block to satisfy the schema.
    const clears = (group: Replacement) =>
      !group.insertedText &&
      group.added.length === 1 &&
      group.removed.length === 1 &&
      group.added[0].tagName === group.removed[0].tagName &&
      (group.deletedText || !containsText(group.removed[0]));
    replacements.sort(
      (a, b) =>
        Number(clears(b)) - Number(clears(a)) ||
        (a.first.lessThan(b.first) ? -1 : 1),
    );
    for (const group of replacements) {
      // A join can still cover a surviving paragraph. A split of a deleted
      // paragraph cannot create empty blocks.
      if (
        group.removed.some((open) => {
          const next = occupied.get(open);
          return claimed.has(open) || (next && group.removed.includes(next));
        })
      ) {
        for (const open of group.added) rejected.add(open);
        continue;
      }
      for (const open of group.removed) claimed.add(open);
      if (group.removed.every((open) => deleted.has(open))) {
        for (const open of group.added) {
          if (!containsText(open)) rejected.add(open);
        }
      }
    }
    // Descendants of a losing replacement cannot bring its structure back.
    let previousSize = 0;
    while (previousSize !== rejected.size) {
      previousSize = rejected.size;
      for (const group of replacements) {
        if (group.removed.some((open) => rejected.has(open))) {
          for (const open of group.added) rejected.add(open);
        }
      }
    }

    const hidden = new Set([...claimed, ...rejected]);
    for (const open of deleted) {
      // Keep the entire original pair if it is the only container for
      // concurrently inserted text. Text deletions remain independent.
      if (!schema.nodes[open.tagName]?.isTextblock || !containsText(open))
        hidden.add(open);
    }

    this.keepRequiredBlocks(known, schema, hidden, deleted, tags);
    let changed = false;
    for (const open of tags) {
      const close = known.get(itemIdKey(open.targetId!))!;
      const hide = hidden.has(open);
      if (open.deleted !== hide || close.deleted !== hide) changed = true;
      open.deleted = close.deleted = hide;
    }
    return changed;
  }

  private keepRequiredBlocks(
    known: Map<string, Item>,
    schema: Schema,
    hidden: Set<OpeningTagItem>,
    deleted: Set<OpeningTagItem>,
    tags: OpeningTagItem[],
  ): void {
    // A concurrent deletion may remove the last child of a wrapper, or
    // remove all blocks from the document. Respect the schema at both levels.
    const stack: { open: OpeningTagItem; content: boolean }[] = [];
    let hasBlock = false;
    for (let item = this.head; item; item = item.right) {
      const parent = stack.at(-1);
      if (item instanceof OpeningTagItem && !hidden.has(item)) {
        if (parent && schema.nodes[parent.open.tagName]?.isTextblock) {
          // A block inserted at a losing split is now inside the winning
          // paragraph. Keep its text without nesting two text blocks.
          hidden.add(item);
        } else {
          stack.push({ open: item, content: false });
        }
      } else if (item instanceof ClosingTagItem) {
        if (
          !parent ||
          !item.targetId ||
          parent.open !== known.get(itemIdKey(item.targetId))
        )
          continue;
        stack.pop();
        if (
          !parent.content &&
          !schema.nodes[parent.open.tagName].contentMatch.validEnd
        ) {
          hidden.add(parent.open);
          continue;
        }
        if (stack.length) stack[stack.length - 1].content = true;
        else hasBlock = true;
      } else if (item instanceof NodeItem && !item.deleted) {
        if (parent) parent.content = true;
        else hasBlock = true;
      }
    }
    if (!hasBlock && !schema.topNodeType.contentMatch.validEnd) {
      const fallback = tags.find(
        (open) => deleted.has(open) && schema.nodes[open.tagName]?.isTextblock,
      );
      if (fallback) hidden.delete(fallback);
    }
  }

  private changesToSteps(changes: ItemChange[], schema: Schema): ReplaceStep[] {
    const steps: ReplaceStep[] = [];
    // Each position already includes the effects of all preceding changes.
    for (const { type, item, pmPosition: pos } of changes) {
      const step =
        type === 'insert'
          ? new ReplaceStep(pos, pos, itemsToSlice([item], schema))
          : new ReplaceStep(pos, pos + 1, Slice.empty);
      const merged = steps.at(-1)?.merge(step);
      if (merged) steps[steps.length - 1] = merged;
      else steps.push(step);
    }
    return steps;
  }

  findItemById(id: ItemID | null): Position | null {
    if (!id) {
      return null;
    }
    const targetId = id;

    const pos = new Position(this);
    const item = this.head;
    if (
      item &&
      item.id &&
      item.id.client === targetId.client &&
      item.id.clock === targetId.clock
    ) {
      return pos;
    }
    // Use forwardItem() directly to traverse ALL items including deleted ones
    while (pos.right) {
      if (
        pos.right.id &&
        pos.right.id.clock === targetId.clock &&
        pos.right.id.client === targetId.client
      ) {
        return pos;
      }
      // Use forwardItem() instead of forward() to not skip deleted items
      pos.forwardItem();
    }
    return null;
  }

  findSetAttrItemsByTarget(target: ItemID): SetAttrItem[] {
    const results: SetAttrItem[] = [];
    let item = this.head;
    while (item) {
      if (
        item instanceof SetAttrItem &&
        item.target.client === target.client &&
        item.target.clock === target.clock
      ) {
        results.push(item);
      }
      item = item.right;
    }
    return results;
  }

  toProseMirrorDoc(schema: Schema): Node {
    const items: Item[] = [];
    let item = this.head;

    // Collect all non-deleted items from the linked list, excluding SetAttrItems
    while (item) {
      if (!item.deleted && !(item instanceof SetAttrItem)) {
        items.push(item);
      }
      item = item.right;
    }

    // Convert items to a Slice, then extract the content as a document
    const slice = itemsToSlice(items, schema);
    return schema.nodeFromJSON({
      type: 'doc',
      content: slice.content.toJSON(),
    });
  }
}
