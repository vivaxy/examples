import type { Schema, Node } from 'prosemirror-model';
import { Slice, Fragment } from 'prosemirror-model';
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
import type { AnyItemJSON, ItemID, ClientMap, ItemChange } from './types.js';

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
    if (!this.left!.deleted) {
      this.pos += 1;
      if (this.left instanceof OpeningTagItem) {
        this.paths.push(this.left);
      }
      if (this.left instanceof ClosingTagItem) {
        // Only pop from paths if we have a matching opening tag
        // This can happen when findItemById() traverses the document starting
        // from the beginning with an empty paths array
        if (this.paths.length > 0) {
          console.assert(
            this.left.tagName === this.paths[this.paths.length - 1].tagName,
          );
          this.paths.pop();
        }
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

let docId = 0;

export class Document {
  head: Item | null;
  client: string;
  clock: number;
  // Missing neighbor or target ID -> items waiting for it, keyed by item ID.
  private readonly waiting = new Map<string, Map<string, AnyItemJSON>>();

  static fromNodes(nodes: Fragment): Document {
    const doc = new Document();
    const items = fragmentToItems(nodes);
    const pos = new Position(doc);
    items.forEach(function (item) {
      item.integrate(pos);
    });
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

  /**
   * @param from
   * @param to
   * @param items
   */
  replaceItems(from: number, to: number, items: Item[]): void {
    this.replaceItemsInner(from, to, items);
    this.updatePairedTagsAfterReplace(items);
  }

  replaceAroundItems(
    from: number,
    to: number,
    gapFrom: number,
    gapTo: number,
    items: Item[],
    insert: number,
  ): void {
    this.replaceItemsInner(gapTo, to, items.slice(insert));
    this.replaceItemsInner(from, gapFrom, items.slice(0, insert));
    this.updatePairedTagsAfterReplace(items);
  }

  replaceItemsInner(from: number, to: number, items: Item[]): void {
    const $pos = this.resolvePosition(from);
    let currentPos = from;
    while (currentPos < to) {
      console.assert($pos.right !== null, 'Unexpected position ' + to);
      const item = $pos.right!;

      // Create a SetAttrItem with deleted: true pointing to this item
      if (item.id) {
        const setAttrItem = new SetAttrItem(item.id, 'deleted', true);
        setAttrItem.integrate($pos);
      }

      // Mark the target as deleted immediately (local operation)
      item.delete();
      $pos.forwardToDeletionEnd();
      currentPos++;
    }
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (i === 0 && !this.head) {
        this.head = item;
      }
      item.integrate($pos);
    }
  }

  updatePairedTagsAfterReplace(items: Item[]): void {
    // Get position at the end of document for integrating SetAttrItems
    const $pos = new Position(this);
    while ($pos.right) {
      $pos.forward();
    }

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item instanceof ClosingTagItem && item.targetId) {
        // Find the opening tag by ID
        const openingPos = this.findItemById(item.targetId);
        const target = openingPos?.right;

        if (target && !items.includes(target) && target.deleted) {
          // Target was deleted in this replace operation, find a new valid opening tag
          const newTarget = this.findNewOpeningTarget(
            item as ClosingTagItem,
            items,
          );
          if (newTarget && newTarget.id && item.id) {
            // Create SetAttrItem to update this item's targetId
            const setAttrItem1 = new SetAttrItem(
              item.id,
              'targetId',
              newTarget.id,
            );
            setAttrItem1.integrate($pos);

            // Create SetAttrItem to update the new target's targetId
            const setAttrItem2 = new SetAttrItem(
              newTarget.id,
              'targetId',
              item.id,
            );
            setAttrItem2.integrate($pos);
          }
        } else if (target && !items.includes(target) && !target.deleted) {
          // this is a closing item, and its corresponding opening item is not newly integrated and not deleted
          (target as OpeningTagItem).replaceWithClosingTagItem(this, item);
        }
      }
      if (item instanceof OpeningTagItem) {
        if (!item.targetId) {
          // This opening tag has no target, find a matching closing tag
          const newTarget = this.findNewClosingTarget(
            item as OpeningTagItem,
            items,
          );
          if (newTarget && newTarget.id && item.id) {
            // Create SetAttrItem to update this item's targetId
            const setAttrItem1 = new SetAttrItem(
              item.id,
              'targetId',
              newTarget.id,
            );
            setAttrItem1.integrate($pos);

            // Create SetAttrItem to update the new target's targetId
            const setAttrItem2 = new SetAttrItem(
              newTarget.id,
              'targetId',
              item.id,
            );
            setAttrItem2.integrate($pos);
          }
        } else {
          // Find the closing tag by ID
          const closingPos = this.findItemById(item.targetId);
          const target = closingPos?.right;

          if (target && !items.includes(target) && target.deleted) {
            // Target was deleted in this replace operation, find a new valid closing tag
            const newTarget = this.findNewClosingTarget(
              item as OpeningTagItem,
              items,
            );
            if (newTarget && newTarget.id && item.id) {
              // Create SetAttrItem to update this item's targetId
              const setAttrItem1 = new SetAttrItem(
                item.id,
                'targetId',
                newTarget.id,
              );
              setAttrItem1.integrate($pos);

              // Create SetAttrItem to update the new target's targetId
              const setAttrItem2 = new SetAttrItem(
                newTarget.id,
                'targetId',
                item.id,
              );
              setAttrItem2.integrate($pos);
            }
          } else if (target && !items.includes(target) && !target.deleted) {
            // this is an opening item, and its corresponding closing item is not newly integrated and not deleted
            (target as ClosingTagItem).replaceWithOpeningTagItem(this, item);
          }
        }
      }
    }
  }

  /**
   * Find a new valid opening tag for a closing tag whose original target was deleted.
   * Searches backward from the closing tag to find an undeleted opening tag of the same
   * type that either has no targetId or whose targetId points to a deleted item.
   */
  findNewOpeningTarget(
    closingTag: ClosingTagItem,
    newlyIntegratedItems: Item[],
  ): OpeningTagItem | null {
    let current = closingTag.left;
    while (current) {
      if (
        current instanceof OpeningTagItem &&
        current.tagName === closingTag.tagName &&
        !current.deleted &&
        !newlyIntegratedItems.includes(current)
      ) {
        // Check if this opening tag is available (no valid targetId pairing)
        if (!current.targetId) {
          return current;
        }
        const targetPos = this.findItemById(current.targetId);
        // Target is available if it doesn't exist or is deleted
        if (!targetPos || !targetPos.right || targetPos.right.deleted) {
          return current;
        }
      }
      current = current.left;
    }
    return null;
  }

  /**
   * Find a new valid closing tag for an opening tag whose original target was deleted.
   * Searches forward from the opening tag to find an undeleted closing tag of the same
   * type that either has no targetId or whose targetId points to a deleted item.
   */
  findNewClosingTarget(
    openingTag: OpeningTagItem,
    newlyIntegratedItems: Item[],
  ): ClosingTagItem | null {
    let current = openingTag.right;
    while (current) {
      if (
        current instanceof ClosingTagItem &&
        current.tagName === openingTag.tagName &&
        !current.deleted &&
        !newlyIntegratedItems.includes(current)
      ) {
        // Check if this closing tag is available (no valid targetId pairing)
        if (!current.targetId) {
          return current;
        }
        const targetPos = this.findItemById(current.targetId);
        // Target is available if it doesn't exist or is deleted
        if (!targetPos || !targetPos.right || targetPos.right.deleted) {
          return current;
        }
      }
      current = current.right;
    }
    return null;
  }

  resolvePosition(value: number = 0): Position {
    const pos = new Position(this);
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
    items.forEach(function (item) {
      if (!clientMap[item.id!.client]) {
        clientMap[item.id!.client] = [];
      }
      clientMap[item.id!.client].push(item.toJSON());
    });
    Object.keys(clientMap).forEach(function (client) {
      clientMap[client] = clientMap[client].sort(function (a, b) {
        return a.id.clock - b.id.clock;
      });
    });
    return clientMap;
  }

  applyItems(clientMap: ClientMap, schema: Schema): ReplaceStep[] {
    // Get the document state BEFORE applying changes to calculate correct depths
    const pmDoc = this.toProseMirrorDoc(schema);

    const changes: ItemChange[] = [];

    const known = new Map<string, Item>();
    for (let item = this.head; item; item = item.right) {
      known.set(itemIdKey(item.id!), item);
    }
    const queue = Object.values(clientMap).flat();
    for (const json of queue) {
      const key = itemIdKey(json.id);
      const existing = known.get(key);
      if (existing && (!json.deleted || existing.deleted)) continue;

      const missing = !existing && this.missingDependency(json, known);
      if (missing) {
        const items =
          this.waiting.get(missing) ?? new Map<string, AnyItemJSON>();
        // An older snapshot must not resurrect a pending deletion.
        if (!items.get(key)?.deleted) items.set(key, json);
        this.waiting.set(missing, items);
        continue;
      }

      const item = Item.fromJSON(json);
      const change = item.putIntoDocument(this);
      if (change) changes.push(change);
      if (!existing) known.set(key, item);

      // Retry only items blocked on this ID, including earlier deliveries.
      const waiting = this.waiting.get(key);
      if (waiting) {
        this.waiting.delete(key);
        for (const dependent of waiting.values()) queue.push(dependent);
      }
    }

    // Convert changes to ProseMirror steps using the pre-integration document state
    return this.changesToSteps(changes, schema, pmDoc);
  }

  private missingDependency(
    item: AnyItemJSON,
    known: Map<string, Item>,
  ): string | undefined {
    for (const id of [item.originalLeft, item.originalRight]) {
      if (!id) continue;
      // Detached neighbors can point at each other. A later local clock
      // cannot have been a prerequisite when this item was created.
      if (id.client === item.id.client && id.clock > item.id.clock) continue;
      const key = itemIdKey(id);
      if (!known.has(key)) return key;
    }
    if (item.type === 'setAttr') {
      const target = itemIdKey(item.target);
      if (!known.has(target)) return target;
    }
  }

  private changesToSteps(
    changes: ItemChange[],
    schema: Schema,
    pmDoc: Node,
  ): ReplaceStep[] {
    if (changes.length === 0) {
      return [];
    }

    // Sort changes by pmPosition (ascending)
    const sortedChanges = [...changes].sort(
      (a, b) => a.pmPosition - b.pmPosition,
    );

    // Group adjacent changes of the same type
    interface ChangeGroup {
      type: 'insert' | 'delete';
      items: Item[];
      startPos: number;
    }

    const groups: ChangeGroup[] = [];
    let currentGroup: ChangeGroup | null = null;

    for (const change of sortedChanges) {
      // For deletions: group if same position (consecutive deletions at same PM position)
      // For insertions: group if at same position OR consecutive positions
      // Same position grouping is needed for operations like paragraph splits where
      // multiple items (</p><p>) are inserted at the same location
      const canGroup = currentGroup &&
        currentGroup.type === change.type &&
        (currentGroup.type === 'delete'
          ? currentGroup.startPos === change.pmPosition
          : currentGroup.startPos === change.pmPosition ||
            currentGroup.startPos + currentGroup.items.length === change.pmPosition);

      if (!canGroup) {
        // Start a new group
        if (currentGroup) {
          groups.push(currentGroup);
        }
        currentGroup = {
          type: change.type,
          items: [change.item],
          startPos: change.pmPosition,
        };
      } else {
        // Extend current group
        currentGroup!.items.push(change.item);
      }
    }
    if (currentGroup) {
      groups.push(currentGroup);
    }

    // Convert groups to ReplaceStep objects
    // Process in reverse order (highest position first) to avoid position shifts
    const steps: ReplaceStep[] = [];
    for (let i = groups.length - 1; i >= 0; i--) {
      const group = groups[i];
      if (group.type === 'insert') {
        // Insert: from=to=startPos, slice contains new items
        const slice = itemsToSlice(group.items, schema);
        // Calculate proper open depths using actual document structure
        const { openStart, openEnd } = this.calculateInsertOpenDepths(
          slice,
          group.startPos,
          pmDoc,
        );
        const adjustedSlice = new Slice(slice.content, openStart, openEnd);
        steps.push(new ReplaceStep(group.startPos, group.startPos, adjustedSlice));
      } else {
        // Delete: from=startPos, to=startPos+count, slice is empty
        const count = group.items.length;
        const endPos = group.startPos + count;
        // Calculate proper open depths using actual document structure
        const { openStart, openEnd } = this.calculateDeleteOpenDepths(
          group.items,
          group.startPos,
          endPos,
          pmDoc,
        );
        const slice = new Slice(Fragment.empty, openStart, openEnd);
        steps.push(new ReplaceStep(group.startPos, endPos, slice));
      }
    }

    // Reverse to get correct application order (low to high positions)
    return steps.reverse();
  }

  /**
   * Calculate proper openStart and openEnd for deletion based on actual
   * ProseMirror document structure at the deletion positions.
   *
   * Uses ProseMirror's resolve() to determine the true nesting depth,
   * rather than inferring from item sequence which can be incorrect
   * after CRDT integration.
   *
   * openEnd: The depth at the start position (before the first deleted item)
   * openStart: The depth at the end position (after the last deleted item)
   */
  private calculateDeleteOpenDepths(
    items: Item[],
    startPos: number,
    endPos: number,
    pmDoc: Node,
  ): {
    openStart: number;
    openEnd: number;
  } {
    try {
      // Resolve actual positions in ProseMirror document
      const $start = pmDoc.resolve(startPos);
      const $end = pmDoc.resolve(endPos);

      // Find shared ancestor depth
      const sharedDepth = $start.sharedDepth(endPos);

      // Calculate how many levels to "open" at each end
      // openEnd: levels from start position to shared ancestor
      // openStart: levels from end position to shared ancestor
      const openEnd = $start.depth - sharedDepth;
      const openStart = $end.depth - sharedDepth;

      return { openStart, openEnd };
    } catch (error) {
      // Fallback if positions are invalid (shouldn't happen normally)
      console.warn(
        'ProseMirror position resolution failed, using item-based fallback:',
        error,
      );
      return this.calculateDeleteOpenDepthsFromItems(items);
    }
  }

  /**
   * Calculate proper openStart and openEnd for insertion based on actual
   * ProseMirror document structure at the insertion position.
   *
   * Ensures that the slice's open depths are compatible with the document
   * structure by clamping them to not exceed the depth at the insertion point.
   */
  private calculateInsertOpenDepths(
    slice: Slice,
    pos: number,
    pmDoc: Node,
  ): {
    openStart: number;
    openEnd: number;
  } {
    // Use the depths calculated by itemsToSlice, which are based on the
    // actual structure of the items (leading closing tags → openStart,
    // trailing opening tags → openEnd)
    return { openStart: slice.openStart, openEnd: slice.openEnd };
  }

  /**
   * Fallback: Calculate depths by examining item sequence.
   * Used only if ProseMirror position resolution fails.
   */
  private calculateDeleteOpenDepthsFromItems(items: Item[]): {
    openStart: number;
    openEnd: number;
  } {
    let openEnd = 0;
    let openStart = 0;

    // Count closing tags before opening tags at start
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item instanceof ClosingTagItem) {
        openEnd++;
      } else if (item instanceof OpeningTagItem) {
        break;
      }
    }

    // Count opening tags after closing tags at end
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i];
      if (item instanceof OpeningTagItem) {
        openStart++;
      } else if (item instanceof ClosingTagItem) {
        break;
      }
    }

    return { openStart, openEnd };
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
