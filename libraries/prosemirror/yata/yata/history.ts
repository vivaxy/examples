import type { Command, Transaction } from 'prosemirror-state';
import { canJoin, ReplaceStep } from 'prosemirror-transform';
import type { Document } from './document.js';
import {
  ClosingTagItem,
  Item,
  OpeningTagItem,
  SetAttrItem,
  TextItem,
} from './item.js';
import type { SetAttrItemJSON } from './types.js';

// Entries reference the original linked items. Each value is the deleted
// flag to write on the next undo or redo, even after a concurrent edit.
type Entry = Map<Item, boolean>;

export class History {
  private readonly done: Entry[] = [];
  private readonly future: Entry[] = [];
  private previous?: { pos: number; time: number; deleting: boolean };

  constructor(private readonly doc: Document) {}

  readonly undo = this.command(this.done, this.future);
  readonly redo = this.command(this.future, this.done);

  applyTransaction(tr: Transaction): void {
    if (!tr.docChanged) return;
    const prior = this.previous;
    this.previous = undefined;
    if (tr.getMeta('sync')) return;
    const changes = this.applyLocal(tr);
    if (!changes.size || tr.getMeta('addToHistory') === false) return;
    this.future.length = 0;

    // Group a run of typing or a run of deletions. Changing direction starts
    // a separate event so undo can restore text just deleted by both peers.
    const [step] = tr.steps;
    if (
      tr.steps.length === 1 &&
      step instanceof ReplaceStep &&
      (step.from === step.to || !step.slice.size) &&
      [...changes.keys()].every((item) => item instanceof TextItem)
    ) {
      const deleting = !step.slice.size;
      this.previous = {
        pos: step.from + step.slice.size,
        time: tr.time,
        deleting,
      };
      if (
        prior &&
        prior.deleting === deleting &&
        tr.time - prior.time <= 500 &&
        (step.from === prior.pos || step.to === prior.pos)
      ) {
        const entry = this.done.at(-1)!;
        for (const [item, value] of changes) entry.set(item, value);
        return;
      }
    }
    this.done.push(changes);
    if (this.done.length > 100) this.done.shift();
  }

  private applyLocal(tr: Transaction): Entry {
    const before = new Set(this.doc.toArray().filter((item) => !item.deleted));
    for (const step of tr.steps) this.doc.applyStep(step);
    const changes: Entry = new Map();
    for (const item of this.doc.toArray()) {
      if (item instanceof SetAttrItem) continue;
      const wasDeleted = !before.has(item);
      if (item.deleted !== wasDeleted) changes.set(item, wasDeleted);
    }
    return changes;
  }

  private command(from: Entry[], to: Entry[]): Command {
    return (state, dispatch) => {
      if (!from.length) return false;
      if (!dispatch) return true;
      const entry = from.at(-1)!;
      const tr = state.tr;
      const boundary =
        from === this.done ? this.replacedBoundary(entry) : undefined;
      if (boundary !== undefined && canJoin(tr.doc, boundary)) {
        // A peer split one side again. Join only the surviving boundary.
        // Redo reverses this join, including the newly paired tags.
        to.push(this.applyLocal(tr.join(boundary)));
      } else {
        this.write(entry, tr);
        for (const [item, value] of entry) entry.set(item, !value);
        to.push(entry);
      }
      from.pop();
      this.previous = undefined;
      dispatch(tr.setMeta('sync', true));
      return true;
    };
  }

  private replacedBoundary(entry: Entry): number | undefined {
    // A split replaces one tag pair with two. All three pairs remain as anchors.
    if (entry.size !== 6) return;
    const added = [...entry].filter(([, hide]) => hide).map(([item]) => item);
    const [, left, right] = added;
    if (
      added.length !== 4 ||
      !(left instanceof ClosingTagItem) ||
      !(right instanceof OpeningTagItem) ||
      (!left.deleted && !right.deleted)
    )
      return;

    // Use the surviving side, even when the other side gained an empty block.
    const end = this.doc.findItemById(left.id)!.pos;
    const start = this.doc.findItemById(right.id)!.pos;
    if (end >= start) return;
    if (!left.deleted) return end + 1;
    if (!right.deleted) return start;
    // Both sides were replaced. The new opening precedes its old anchor.
    return start - 1;
  }

  private write(entry: Entry, tr: Transaction): void {
    const { client, clock } = this.doc;
    const structure = [...entry.keys()].some(isTag)
      ? { client, startClock: clock, endClock: clock + entry.size - 1 }
      : undefined;
    const originalLeft = this.doc
      .toArray()
      .findLast((item) => !(item instanceof SetAttrItem))?.id;
    const writes: SetAttrItemJSON[] = [];
    for (const [item, value] of entry) {
      writes.push({
        type: 'setAttr',
        id: { client, clock: clock + writes.length },
        target: item.id!,
        key: 'deleted',
        value,
        structure,
        originalLeft: originalLeft ?? undefined,
      });
    }
    for (const step of this.doc.applyItems(
      { [client]: writes },
      tr.doc.type.schema,
    ))
      tr.step(step);
  }
}

function isTag(item: Item) {
  return item instanceof OpeningTagItem || item instanceof ClosingTagItem;
}
