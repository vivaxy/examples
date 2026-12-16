import { describe, expect, test } from 'vitest';
import type { Node } from 'prosemirror-model';
import { Transform } from 'prosemirror-transform';
import schema from '../../example/schema.js';
import { Document } from '../document.js';
import { ClosingTagItem, OpeningTagItem, TextItem } from '../item.js';
import type { ClientMap } from '../types.js';

function paragraphs(...texts: string[]): Node {
  return schema.node(
    'doc',
    null,
    texts.map((text) =>
      schema.node('paragraph', null, text ? schema.text(text) : undefined),
    ),
  );
}

function snapshot(doc: Document): ClientMap {
  return JSON.parse(JSON.stringify(doc.toItems()));
}

function replica(client: string, initial: Document): Document {
  const doc = new Document(client);
  doc.applyItems(snapshot(initial), schema);
  return doc;
}

type Edit = (tr: Transform) => Transform;

function edit(doc: Document, change: Edit): Node {
  const tr = change(new Transform(doc.toProseMirrorDoc(schema)));
  for (const step of tr.steps) doc.applyStep(step);
  check(doc, tr.doc);
  return tr.doc;
}

function receive(doc: Document, update: ClientMap): void {
  const tr = new Transform(doc.toProseMirrorDoc(schema));
  for (const step of doc.applyItems(update, schema)) tr.step(step);
  check(doc, tr.doc);
}

function check(doc: Document, expected: Node): void {
  const stack: OpeningTagItem[] = [];
  for (const item of doc.toArray()) {
    if (item instanceof OpeningTagItem) {
      const close = item.getClosingTagItem(doc)!;
      expect(close.targetId).toEqual(item.id);
      expect(close.deleted).toBe(item.deleted);
      if (!item.deleted) stack.push(item);
    }
    if (item instanceof ClosingTagItem && !item.deleted) {
      const open = stack.pop()!;
      expect(item.tagName).toBe(open.tagName);
      expect(item.targetId).toEqual(open.id);
    }
  }
  expect(stack).toEqual([]);
  const mapped = doc.toProseMirrorDoc(schema);
  mapped.check();
  expect(mapped.eq(expected), mapped.toString()).toBe(true);
}

const single = paragraphs('hello');
const wrap: Edit = (tr) =>
  tr.wrap(tr.doc.resolve(1).blockRange(tr.doc.resolve(3))!, [
    { type: schema.nodes.blockquote },
  ]);
const list = schema.node(
  'doc',
  null,
  schema.node(
    'bullet_list',
    null,
    schema.node('list_item', null, single.firstChild!),
  ),
);

describe('structural replacement', () => {
  const cases: [string, Node, Edit][] = [
    ['split', single, (tr) => tr.split(4)],
    ['join', paragraphs('a', 'b'), (tr) => tr.join(3)],
    [
      'change type',
      single,
      (tr) => tr.setBlockType(1, 6, schema.nodes.heading, { level: 2 }),
    ],
    ['wrap', single, wrap],
    ['split list item', list, (tr) => tr.split(5, 2)],
    ['split then join', single, (tr) => tr.split(4).join(5)],
    [
      'insert then remove a block before joining',
      paragraphs('ab', 'cd'),
      (tr) => tr.insert(4, paragraphs('X').firstChild!).delete(4, 7).join(4),
    ],
  ];

  test.each(cases)(
    '%s preserves anchors on existing and new replicas',
    (_, initial, change) => {
      // Arrange
      const a = Document.fromNodes(initial.content);
      const b = replica('b', a);
      const old = a.toArray();
      const before = snapshot(a);

      // Act
      const expected = edit(a, change);
      const update = snapshot(a);
      receive(b, update);
      const fresh = replica('fresh', a);

      // Assert
      for (const doc of [a, b, fresh]) {
        check(doc, expected);
        for (const item of old) {
          const retained = doc.findItemById(item.id)!.right!;
          if (item instanceof TextItem) expect(retained.deleted).toBe(false);
          if (retained instanceof OpeningTagItem) {
            const original = before[a.client][item.id!.clock];
            expect(retained.targetId).toEqual(
              original.type === 'openingTag' && original.closingTagItem,
            );
          }
        }
        expect(doc.applyItems(update, schema)).toEqual([]);
      }
    },
  );

  test('retries a complete split and its dependent text after the initial document arrives', () => {
    // Arrange
    const base = Document.fromNodes(single.content);
    const a = replica('a', base);
    const b = new Document('b');
    const expected = edit(a, (tr) => tr.split(3).insert(5, schema.text('X')));
    const update = snapshot(a);

    // Act
    const pending = b.applyItems({ a: update.a.slice().reverse() }, schema);
    const before = b.toArray();
    const initial = update[base.client].slice().reverse();
    for (const item of initial.slice(1)) {
      expect(b.applyItems({ [base.client]: [item] }, schema)).toEqual([]);
      expect(b.head).toBeNull();
    }
    receive(b, { [base.client]: [initial[0]] });

    // Assert
    expect(pending).toEqual([]);
    expect(before).toEqual([]);
    check(b, expected);
    expect(snapshot(b)).toEqual(update);
  });

  test('no old tag or text disappears before the complete replacement arrives', () => {
    // Arrange
    const base = Document.fromNodes(single.content);
    const a = replica('a', base);
    const b = replica('b', base);
    const expected = edit(a, (tr) =>
      tr.replace(2, 4, paragraphs('', '').slice(1, 3)),
    );
    const update = snapshot(a);
    const parts = update.a.slice().reverse();
    const last = parts.pop()!;

    // Act
    expect(
      b.applyItems({ [base.client]: update[base.client] }, schema),
    ).toEqual([]);
    check(b, single);
    for (const item of parts) {
      expect(b.applyItems({ a: [item, item] }, schema)).toEqual([]);
      check(b, single);
    }
    receive(b, { a: [last] });

    // Assert
    check(b, expected);
    expect(b.applyItems(update, schema)).toEqual([]);
  });
});

describe('concurrent structural edits', () => {
  const cases: [string, Node, Edit, Edit, Node][] = [
    [
      'same split',
      single,
      (tr) => tr.split(3),
      (tr) => tr.split(3),
      paragraphs('he', 'llo'),
    ],
    [
      'different splits',
      single,
      (tr) => tr.split(3),
      (tr) => tr.split(5),
      paragraphs('he', 'llo'),
    ],
    [
      'independent splits',
      paragraphs('ab', 'cd'),
      (tr) => tr.split(2),
      (tr) => tr.split(6),
      paragraphs('a', 'b', 'c', 'd'),
    ],
    [
      'adjacent splits in reverse client order',
      paragraphs('ab', 'cd'),
      (tr) => tr.split(5),
      (tr) => tr.split(1),
      paragraphs('', 'ab', '', 'cd'),
    ],
    [
      'split a losing replacement again',
      single,
      (tr) => tr.split(4),
      (tr) => tr.split(3).split(6),
      paragraphs('hel', 'lo'),
    ],
    [
      'split and clear the only paragraph',
      single,
      (tr) => tr.split(4),
      (tr) => tr.delete(0, 7),
      paragraphs(''),
    ],
    [
      'delete both paragraphs',
      paragraphs('ab', 'cd'),
      (tr) => tr.delete(0, 4),
      (tr) => tr.delete(4, 8),
      paragraphs(''),
    ],
    [
      'join and insert at the same boundary',
      paragraphs('ab', 'cd'),
      (tr) => tr.join(4),
      (tr) => tr.insert(4, paragraphs('X').firstChild!),
      paragraphs('ab', 'X', 'cd'),
    ],
    [
      'wrap and delete',
      paragraphs('ab', 'cd'),
      wrap,
      (tr) => tr.delete(0, 4),
      paragraphs('cd'),
    ],
    [
      'split and wrap',
      single,
      (tr) => tr.split(4),
      wrap,
      schema.node(
        'doc',
        null,
        schema.node('blockquote', null, paragraphs('hel', 'lo').content),
      ),
    ],
    [
      'join and delete first',
      paragraphs('a', 'b'),
      (tr) => tr.join(3),
      (tr) => tr.delete(0, 3),
      paragraphs('b'),
    ],
    [
      'join and delete second',
      paragraphs('a', 'b'),
      (tr) => tr.join(3),
      (tr) => tr.delete(3, 6),
      paragraphs('a'),
    ],
    [
      'split and delete',
      paragraphs('ab', 'c'),
      (tr) => tr.split(2),
      (tr) => tr.delete(0, 4),
      paragraphs('c'),
    ],
    [
      'split, type at the new end and delete the source',
      paragraphs('ab', 'c'),
      (tr) => tr.split(2).insert(5, schema.text('X')),
      (tr) => tr.delete(0, 4),
      paragraphs('X', 'c'),
    ],
    [
      'split and type at start',
      single,
      (tr) => tr.split(3),
      (tr) => tr.insert(1, schema.text('X')),
      paragraphs('Xhe', 'llo'),
    ],
    [
      'split and type at end',
      single,
      (tr) => tr.split(3),
      (tr) => tr.insert(6, schema.text('X')),
      paragraphs('he', 'lloX'),
    ],
    [
      'delete and type',
      paragraphs('ab', 'c'),
      (tr) => tr.delete(0, 4),
      (tr) => tr.insert(2, schema.text('X')),
      paragraphs('X', 'c'),
    ],
  ];

  test.each(cases)(
    '%s converges in either order',
    (_, initial, first, second, expected) => {
      // Arrange
      const base = Document.fromNodes(initial.content);
      const a = replica('a', base);
      const b = replica('b', base);
      edit(a, first);
      edit(b, second);
      const left = snapshot(a);
      const right = snapshot(b);

      // Act
      receive(a, right);
      receive(b, left);
      const fresh = replica('fresh', b);

      // Assert
      for (const doc of [a, b, fresh]) {
        check(doc, expected);
        expect(doc.toArray().map((item) => [item.id, item.deleted])).toEqual(
          a.toArray().map((item) => [item.id, item.deleted]),
        );
        expect(snapshot(doc)).toEqual(snapshot(a));
        expect(doc.applyItems(left, schema)).toEqual([]);
        expect(doc.applyItems(right, schema)).toEqual([]);
      }
    },
  );
});
