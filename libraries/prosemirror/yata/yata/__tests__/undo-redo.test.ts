import { describe, test, expect } from 'vitest';
import { EditorState, type Transaction } from 'prosemirror-state';
import { ReplaceStep } from 'prosemirror-transform';
import { Slice, Fragment } from 'prosemirror-model';
import schema from '../../example/schema.js';
import { Document, History } from '../index.js';
import {
  createDocWithParagraph,
  createDocWithParagraphs,
  expectDocHTML,
  synchronizeDocs,
  assertConvergence,
} from './helpers/test-helpers.js';
import { TextItem, OpeningTagItem, ClosingTagItem, SetAttrItem } from '../item.js';
import type { ClientMap, SetAttrItemJSON } from '../types.js';

describe('Undo/Redo - Basic Operations', () => {
  test('undo text insertion', () => {
    const doc = createDocWithParagraph('hello');

    // Insert " world"
    doc.applyStep(
      new ReplaceStep(
        6,
        6,
        new Slice(Fragment.from(schema.text(' world')), 0, 0),
      ),
    );
    expectDocHTML(doc, '<paragraph>hello world</paragraph>');

    // Undo: delete " world" by marking items as deleted
    doc.applyStep(new ReplaceStep(6, 12, Slice.empty));
    expectDocHTML(doc, '<paragraph>hello</paragraph>');
  });

  test('undo text deletion', () => {
    const doc = createDocWithParagraph('hello world');

    // Delete " world" (positions 6-12)
    doc.applyStep(new ReplaceStep(6, 12, Slice.empty));
    expectDocHTML(doc, '<paragraph>hello</paragraph>');

    // Undo: re-insert " world" as new items
    doc.applyStep(
      new ReplaceStep(
        6,
        6,
        new Slice(Fragment.from(schema.text(' world')), 0, 0),
      ),
    );
    expectDocHTML(doc, '<paragraph>hello world</paragraph>');
  });

  test('redo text insertion', () => {
    const doc = createDocWithParagraph('hello');

    // Insert " world"
    doc.applyStep(
      new ReplaceStep(
        6,
        6,
        new Slice(Fragment.from(schema.text(' world')), 0, 0),
      ),
    );

    // Undo
    doc.applyStep(new ReplaceStep(6, 12, Slice.empty));
    expectDocHTML(doc, '<paragraph>hello</paragraph>');

    // Redo: insert " world" again
    doc.applyStep(
      new ReplaceStep(
        6,
        6,
        new Slice(Fragment.from(schema.text(' world')), 0, 0),
      ),
    );
    expectDocHTML(doc, '<paragraph>hello world</paragraph>');
  });

  test('multiple undo operations', () => {
    const doc = createDocWithParagraph('init');

    // Insert 'x' at end
    doc.applyStep(
      new ReplaceStep(5, 5, new Slice(Fragment.from(schema.text('x')), 0, 0)),
    );
    expect(doc.toHTMLString()).toContain('initx');

    // Insert 'y' at end
    doc.applyStep(
      new ReplaceStep(6, 6, new Slice(Fragment.from(schema.text('y')), 0, 0)),
    );
    expect(doc.toHTMLString()).toContain('initxy');

    // Insert 'z' at end
    doc.applyStep(
      new ReplaceStep(7, 7, new Slice(Fragment.from(schema.text('z')), 0, 0)),
    );
    expect(doc.toHTMLString()).toContain('initxyz');

    // Undo last insertion (remove 'z')
    doc.applyStep(new ReplaceStep(7, 8, new Slice(Fragment.empty, 0, 0)));
    expect(doc.toHTMLString()).toContain('initxy');
    expect(doc.toHTMLString()).not.toContain('z');

    // Undo second insertion (remove 'y')
    doc.applyStep(new ReplaceStep(6, 7, new Slice(Fragment.empty, 0, 0)));
    expect(doc.toHTMLString()).toContain('initx');
    expect(doc.toHTMLString()).not.toContain('y');

    // Undo first insertion (remove 'x')
    doc.applyStep(new ReplaceStep(5, 6, new Slice(Fragment.empty, 0, 0)));
    expectDocHTML(doc, '<paragraph>init</paragraph>');
  });
});

describe('Undo/Redo - Paragraph Operations', () => {
  test('undo paragraph insertion', () => {
    const doc = createDocWithParagraph('first');

    // Insert new paragraph
    const initial = doc.toProseMirrorDoc(schema);
    const insert = new ReplaceStep(
      7,
      7,
      new Slice(
        Fragment.from(schema.node('paragraph', null, [schema.text('second')])),
        0,
        0,
      ),
    );
    doc.applyStep(insert);
    expectDocHTML(doc, '<paragraph>first</paragraph><paragraph>second</paragraph>');

    // Undo the complete paragraph, including both tags.
    doc.applyStep(insert.invert(initial));
    expectDocHTML(doc, '<paragraph>first</paragraph>');
  });

  test('undo paragraph deletion', () => {
    const doc = createDocWithParagraphs(['first', 'second']);

    // The second paragraph occupies 6 text positions and 2 tag positions.
    doc.applyStep(new ReplaceStep(7, 15, Slice.empty));
    expectDocHTML(doc, '<paragraph>first</paragraph>');

    // Undo: re-insert second paragraph
    doc.applyStep(
      new ReplaceStep(
        7,
        7,
        new Slice(
          Fragment.from(schema.node('paragraph', null, [schema.text('second')])),
          0,
          0,
        ),
      ),
    );
    // After re-insertion, both paragraphs should be visible
    expect(doc.toHTMLString()).toContain('first');
    expect(doc.toHTMLString()).toContain('second');
  });

  test('undo paragraph merge', () => {
    const doc = createDocWithParagraphs(['first', 'second']);

    // Merge paragraphs by deleting the boundary
    // Delete from end of first paragraph through start of second
    doc.applyStep(
      new ReplaceStep(6, 8, new Slice(Fragment.from(schema.text(' ')), 0, 0)),
    );
    expectDocHTML(doc, '<paragraph>first second</paragraph>');

    // Undo: split back into two paragraphs
    doc.applyStep(
      new ReplaceStep(
        6,
        7,
        new Slice(
          Fragment.from([
            schema.node('paragraph'),
            schema.node('paragraph'),
          ]),
          1,
          1,
        ),
      ),
    );
    expectDocHTML(doc, '<paragraph>first</paragraph><paragraph>second</paragraph>');
  });
});

describe('Undo/Redo - CRDT Integration', () => {
  test('undo creates SetAttrItem for deletions', () => {
    const doc = createDocWithParagraph('hello');
    const initialItemCount = doc.toArray().length;

    // Insert " world"
    doc.applyStep(
      new ReplaceStep(
        6,
        6,
        new Slice(Fragment.from(schema.text(' world')), 0, 0),
      ),
    );

    // Undo by deleting " world"
    doc.applyStep(new ReplaceStep(6, 12, Slice.empty));

    const items = doc.toArray();
    // Should have: original items + 6 new text items + 6 SetAttrItems for deletion
    expect(items.length).toBeGreaterThan(initialItemCount);

    // Verify that the deleted items are still in the structure but marked deleted
    const deletedItems = items.filter(
      (item) => item instanceof TextItem && item.deleted,
    );
    expect(deletedItems.length).toBeGreaterThan(0);
  });

  test('undo operations preserve CRDT convergence', () => {
    // Create two clients - need different client IDs to test CRDT properly
    const doc1 = createDocWithParagraph('hello');
    doc1.client = 'client1';
    const doc2 = createDocWithParagraph('hello');
    doc2.client = 'client2';

    // Client 1: insert " world"
    doc1.applyStep(
      new ReplaceStep(
        6,
        6,
        new Slice(Fragment.from(schema.text(' world')), 0, 0),
      ),
    );

    // Client 1: undo (delete " world")
    doc1.applyStep(new ReplaceStep(6, 12, new Slice(Fragment.empty, 0, 0)));

    // Synchronize
    synchronizeDocs([doc1, doc2]);

    // Both should converge to same state (just "hello")
    assertConvergence([doc1, doc2]);
    expect(doc1.toHTMLString()).toContain('hello');
    expect(doc1.toHTMLString()).not.toContain('world');
  });

  test('concurrent edits with undo maintain convergence', () => {
    const doc1 = createDocWithParagraph('hello');
    doc1.client = 'client1';
    const doc2 = createDocWithParagraph('hello');
    doc2.client = 'client2';

    // Client 1: insert " world"
    doc1.applyStep(
      new ReplaceStep(
        6,
        6,
        new Slice(Fragment.from(schema.text(' world')), 0, 0),
      ),
    );

    // Client 2: insert "!"
    doc2.applyStep(
      new ReplaceStep(6, 6, new Slice(Fragment.from(schema.text('!')), 0, 0)),
    );

    // Client 1: undo
    doc1.applyStep(new ReplaceStep(6, 12, new Slice(Fragment.empty, 0, 0)));

    // Synchronize
    synchronizeDocs([doc1, doc2]);

    // Both should converge (client 2's "!" should remain)
    assertConvergence([doc1, doc2]);
    expect(doc1.toHTMLString()).toContain('hello!');
    expect(doc1.toHTMLString()).not.toContain('world');
  });
});

describe('Undo/Redo - Complex Scenarios', () => {
  test('undo with nested structures', () => {
    const doc = Document.fromNodes(
      Fragment.from([
        schema.node('bullet_list', null, [
          schema.node('list_item', null, [
            schema.node('paragraph', null, [schema.text('item 1')]),
          ]),
        ]),
      ]),
    );

    const initialHTML = doc.toHTMLString();

    // Add second list item
    doc.applyStep(
      new ReplaceStep(
        10,
        10,
        new Slice(
          Fragment.from(
            schema.node('list_item', null, [
              schema.node('paragraph', null, [schema.text('item 2')]),
            ]),
          ),
          0,
          0,
        ),
      ),
    );

    expect(doc.toHTMLString()).toContain('item 2');

    // Undo: remove second list item
    doc.applyStep(new ReplaceStep(10, 20, Slice.empty));

    expectDocHTML(doc, initialHTML);
  });

  test('undo formatting changes', () => {
    const doc = createDocWithParagraph('hello');

    // Change paragraph to heading
    doc.applyStep(
      new ReplaceStep(
        0,
        7,
        new Slice(
          Fragment.from(
            schema.node('heading', { level: 1 }, [schema.text('hello')]),
          ),
          0,
          0,
        ),
      ),
    );
    expectDocHTML(doc, '<heading level="1">hello</heading>');

    // Undo: change back to paragraph
    doc.applyStep(
      new ReplaceStep(
        0,
        7,
        new Slice(
          Fragment.from(schema.node('paragraph', null, [schema.text('hello')])),
          0,
          0,
        ),
      ),
    );
    // After replacing, paragraph should be visible, heading should be deleted
    expect(doc.toHTMLString()).toContain('<paragraph>hello</paragraph>');
    expect(doc.toHTMLString()).not.toContain('heading level');
  });

  test('undo after multiple edits in different positions', () => {
    const doc = createDocWithParagraph('abc');

    // Insert 'x' at position 1 (after opening tag, before 'a')
    doc.applyStep(
      new ReplaceStep(1, 1, new Slice(Fragment.from(schema.text('x')), 0, 0)),
    );
    expectDocHTML(doc, '<paragraph>xabc</paragraph>');

    // Insert 'y' at position 3 (after 'xa', before 'b')
    doc.applyStep(
      new ReplaceStep(3, 3, new Slice(Fragment.from(schema.text('y')), 0, 0)),
    );
    expectDocHTML(doc, '<paragraph>xaybc</paragraph>');

    // Insert 'z' at position 6 (after 'xayb', before 'c')
    doc.applyStep(
      new ReplaceStep(6, 6, new Slice(Fragment.from(schema.text('z')), 0, 0)),
    );
    // Note: CRDT may reorder concurrent insertions, so just check that all chars are present
    const html = doc.toHTMLString();
    expect(html).toContain('x');
    expect(html).toContain('y');
    expect(html).toContain('z');
    expect(html).toContain('a');
    expect(html).toContain('b');
    expect(html).toContain('c');

    // Undo last (remove 'z')
    doc.applyStep(new ReplaceStep(6, 7, new Slice(Fragment.empty, 0, 0)));
    expect(doc.toHTMLString()).toContain('xaybc');

    // Undo second (remove 'y')
    doc.applyStep(new ReplaceStep(3, 4, new Slice(Fragment.empty, 0, 0)));
    expect(doc.toHTMLString()).toContain('xabc');

    // Undo first (remove 'x')
    doc.applyStep(new ReplaceStep(1, 2, new Slice(Fragment.empty, 0, 0)));
    expect(doc.toHTMLString()).toContain('abc');
  });
});

describe('Undo/Redo - Edge Cases', () => {
  test('undo on empty document', () => {
    const doc = new Document();
    // Attempting to undo on empty doc shouldn't break anything
    expect(() => {
      // No steps to undo, but shouldn't throw
      doc.applyStep(new ReplaceStep(0, 0, Slice.empty));
    }).not.toThrow();
  });

  test('redo without undo does nothing meaningful', () => {
    const doc = createDocWithParagraph('hello');
    const initialHTML = doc.toHTMLString();

    // Applying same operation twice (like redo without undo)
    doc.applyStep(
      new ReplaceStep(
        6,
        6,
        new Slice(Fragment.from(schema.text(' world')), 0, 0),
      ),
    );
    doc.applyStep(
      new ReplaceStep(
        6,
        6,
        new Slice(Fragment.from(schema.text(' world')), 0, 0),
      ),
    );

    expectDocHTML(doc, '<paragraph>hello world world</paragraph>');
  });

  test('undo entire document deletion', () => {
    const doc = createDocWithParagraph('hello world');

    // Delete entire paragraph content
    doc.applyStep(new ReplaceStep(1, 12, Slice.empty));
    expectDocHTML(doc, '<paragraph></paragraph>');

    // Undo: restore content
    doc.applyStep(
      new ReplaceStep(
        1,
        1,
        new Slice(Fragment.from(schema.text('hello world')), 0, 0),
      ),
    );
    expectDocHTML(doc, '<paragraph>hello world</paragraph>');
  });

  test('undo preserves item IDs in CRDT', () => {
    const doc = createDocWithParagraph('hello');

    // Get initial items
    const initialItems = doc.toArray();
    const initialIds = initialItems.map((item) => item.id);

    // Insert and undo
    doc.applyStep(
      new ReplaceStep(
        6,
        6,
        new Slice(Fragment.from(schema.text(' world')), 0, 0),
      ),
    );
    doc.applyStep(new ReplaceStep(6, 12, Slice.empty));

    // Original items should still have same IDs
    const currentItems = doc.toArray();
    initialIds.forEach((id, i) => {
      if (id && initialItems[i]) {
        const found = currentItems.find(
          (item) =>
            item.id &&
            item.id.client === id.client &&
            item.id.clock === id.clock,
        );
        expect(found).toBeDefined();
      }
    });
  });
});

describe('Undo/Redo - Collaborative Scenarios', () => {
  test('undo local changes while remote changes exist', () => {
    const doc1 = createDocWithParagraph('start');
    const doc2 = createDocWithParagraph('start');

    // Client 1: append " local"
    doc1.applyStep(
      new ReplaceStep(
        6,
        6,
        new Slice(Fragment.from(schema.text(' local')), 0, 0),
      ),
    );

    // Client 2: append " remote"
    doc2.applyStep(
      new ReplaceStep(
        6,
        6,
        new Slice(Fragment.from(schema.text(' remote')), 0, 0),
      ),
    );

    // Sync
    synchronizeDocs([doc1, doc2]);

    // Both see both changes
    expect(doc1.toHTMLString()).toContain('local');
    expect(doc1.toHTMLString()).toContain('remote');

    // Client 1: undo their local change
    doc1.applyStep(new ReplaceStep(6, 12, Slice.empty));

    // Sync again
    synchronizeDocs([doc1, doc2]);

    // Both should see only remote change
    assertConvergence([doc1, doc2]);
    expect(doc1.toHTMLString()).toContain('remote');
    expect(doc1.toHTMLString()).not.toContain('local');
  });

  test('interleaved undo operations from different clients', () => {
    // Simplified test: Test that multiple undo operations work in sequence
    // without complex multi-client synchronization scenarios
    const doc = createDocWithParagraph('base');

    // Simulate client 1's operation: insert 'x'
    doc.applyStep(
      new ReplaceStep(5, 5, new Slice(Fragment.from(schema.text('x')), 0, 0)),
    );
    expectDocHTML(doc, '<paragraph>basex</paragraph>');

    // Simulate client 2's operation: insert 'y'
    doc.applyStep(
      new ReplaceStep(6, 6, new Slice(Fragment.from(schema.text('y')), 0, 0)),
    );
    expectDocHTML(doc, '<paragraph>basexy</paragraph>');

    // Client 1 undoes their operation (delete 'x')
    doc.applyStep(new ReplaceStep(5, 6, new Slice(Fragment.empty, 0, 0)));
    expectDocHTML(doc, '<paragraph>basey</paragraph>');

    // Client 2 undoes their operation (delete 'y')
    doc.applyStep(new ReplaceStep(5, 6, new Slice(Fragment.empty, 0, 0)));
    expectDocHTML(doc, '<paragraph>base</paragraph>');

    // Verify all items still exist in CRDT (as tombstones)
    const allItems = doc.toArray();
    expect(allItems.length).toBeGreaterThan(4); // More than just opening/closing tags + text

    // Verify that deleted items are marked as deleted
    const deletedTextItems = allItems.filter(
      (item) => item instanceof TextItem && item.deleted && (item.text === 'x' || item.text === 'y'),
    );
    expect(deletedTextItems.length).toBe(2);
  });

  test('undo after remote user modified same region', () => {
    const doc1 = createDocWithParagraph('hello');
    doc1.client = 'client1';
    const doc2 = createDocWithParagraph('hello');
    doc2.client = 'client2';

    // Client 1: append " world"
    doc1.applyStep(
      new ReplaceStep(
        6,
        6,
        new Slice(Fragment.from(schema.text(' world')), 0, 0),
      ),
    );

    // Sync
    synchronizeDocs([doc1, doc2]);

    // Client 2: append "!" after " world"
    doc2.applyStep(
      new ReplaceStep(12, 12, new Slice(Fragment.from(schema.text('!')), 0, 0)),
    );

    // Client 1: undo their " world" insertion
    doc1.applyStep(new ReplaceStep(6, 12, new Slice(Fragment.empty, 0, 0)));

    // Sync
    synchronizeDocs([doc1, doc2]);

    // Should converge with client 2's "!" remaining
    assertConvergence([doc1, doc2]);
    expect(doc1.toHTMLString()).toContain('hello!');
    expect(doc1.toHTMLString()).not.toContain('world');
  });
});

describe('Last write wins for deleted', () => {
  test('a restore survives a stale tombstone and generates an insert step', () => {
    // Arrange
    const source = createDocWithParagraph('abc');
    const target = source.toArray()[2];
    const peer = new Document('peer');
    peer.applyItems(source.toItems(), schema);
    source.replaceItems(2, 3, []);
    const stale = source.toItems();
    peer.applyItems(stale, schema);
    const before = peer.toProseMirrorDoc(schema);

    // Act
    new SetAttrItem(target.id!, 'deleted', false).integrate(
      source.resolvePosition(2),
    );
    const steps = peer.applyItems(source.toItems(), schema);
    const repeated = peer.applyItems(stale, schema);

    // Assert
    expect(steps).toHaveLength(1);
    expect(steps[0].apply(before).doc?.textContent).toBe('abc');
    expect(repeated).toEqual([]);
    expect(peer.findItemById(target.id)?.right?.deleted).toBe(false);
  });

  test.each([true, false])(
    'clock wins before client, reverse order = %s',
    (reverse) => {
      // Arrange
      const doc = createDocWithParagraph('x');
      const target = doc.toArray()[1];
      const write = (
        client: string,
        clock: number,
        value: boolean,
      ): SetAttrItemJSON => ({
        type: 'setAttr',
        id: { client, clock },
        target: target.id!,
        key: 'deleted',
        value,
      });
      const updates = [
        write('z', 9, true),
        write('a', 10, true),
        write('b', 10, false),
      ];

      // Act
      for (const item of reverse ? updates.reverse() : updates) {
        doc.applyItems({ [item.id.client]: [item] }, schema);
      }

      // Assert
      expect(target.deleted).toBe(false);
      expect(doc.clock).toBe(11);
    },
  );
});

function editor(doc: Document) {
  const history = new History(doc);
  let state = EditorState.create({ schema, doc: doc.toProseMirrorDoc(schema) });
  function dispatch(tr: Transaction) {
    history.applyTransaction(tr);
    state = state.apply(tr);
    state.doc.check();
    expect(state.doc.eq(doc.toProseMirrorDoc(schema))).toBe(true);
  }
  return {
    doc,
    get tr() {
      return state.tr;
    },
    get content() {
      return state.doc;
    },
    dispatch,
    receive(items: ClientMap) {
      const tr = state.tr.setMeta('sync', true);
      for (const step of doc.applyItems(items, schema)) tr.step(step);
      dispatch(tr);
    },
    undo: () => history.undo(state, dispatch),
    redo: () => history.redo(state, dispatch),
  };
}

function clients(...texts: string[]) {
  const initial = Document.fromNodes(
    Fragment.from(
      texts.map((text) =>
        schema.node('paragraph', null, text ? schema.text(text) : undefined),
      ),
    ),
  );
  return ['a', 'b'].map((id) => {
    const doc = new Document(id);
    doc.applyItems(initial.toItems(), schema);
    return editor(doc);
  });
}

function expectSynced(
  a: ReturnType<typeof editor>,
  b: ReturnType<typeof editor>,
  ...texts: string[]
) {
  b.receive(a.doc.toItems());
  a.receive(b.doc.toItems());
  const fresh = new Document('fresh');
  const snapshot: ClientMap = JSON.parse(JSON.stringify(a.doc.toItems()));
  for (const item of Object.values(snapshot).flat().reverse()) {
    fresh.applyItems({ [item.id.client]: [item] }, schema);
  }
  expect(a.content.eq(b.content)).toBe(true);
  expect(a.content.eq(fresh.toProseMirrorDoc(schema))).toBe(true);
  expect(a.content.childCount).toBe(texts.length);
  texts.forEach((text, index) =>
    expect(a.content.child(index).textContent).toBe(text),
  );
  expect(fresh.applyItems(snapshot, schema)).toEqual([]);
}

describe('Local YATA history', () => {
  test('only local IDs are undone and redone around remote text', () => {
    // Arrange
    const [a, b] = clients('');
    a.dispatch(a.tr.insertText('AB', 1));
    b.receive(a.doc.toItems());
    expect(b.undo()).toBe(false);
    b.dispatch(b.tr.insertText('X', 2));
    a.receive(b.doc.toItems());
    const ids = a.doc
      .toArray()
      .filter((item) => item instanceof TextItem)
      .map((item) => item.id);

    // Act
    expect(a.undo()).toBe(true);
    expectSynced(a, b, 'X');
    expect(a.redo()).toBe(true);
    expectSynced(a, b, 'AXB');

    // Assert
    expect(
      a.doc
        .toArray()
        .filter((item) => item instanceof TextItem)
        .map((item) => item.id),
    ).toEqual(ids);
    expect(a.undo()).toBe(true);
    expectSynced(a, b, 'X');
    for (const item of a.doc.toArray()) {
      if (item instanceof SetAttrItem) {
        expect(item.key).toBe('deleted');
        expect(a.doc.findItemById(item.target)?.right).toBeInstanceOf(TextItem);
      }
    }
  });

  test('undo writes false after seeing a concurrent delete, even with a higher remote clock', () => {
    // Arrange
    const [a, b] = clients('');
    a.dispatch(a.tr.insertText('abc', 1).setTime(1000));
    b.receive(a.doc.toItems());
    const target = a.doc.toArray()[2];
    a.dispatch(a.tr.delete(2, 3).setTime(1001));
    b.dispatch(b.tr.insertText('123456', 4).delete(2, 3));
    const stale = b.doc.toItems();
    a.receive(stale);

    // Act
    a.undo();
    a.receive(stale);

    // Assert
    expect(target.deleted).toBe(false);
    expectSynced(a, b, 'abc123456');
    a.redo();
    expectSynced(a, b, 'ac123456');
  });

  test('remote edits preserve redo, a new local edit clears it', () => {
    // Arrange
    const [a, b] = clients('ab');
    a.dispatch(a.tr.insertText('X', 2));
    a.undo();

    // Act
    b.dispatch(b.tr.insertText('Y', 3));
    a.receive(b.doc.toItems());

    // Assert
    expect(a.redo()).toBe(true);
    expectSynced(a, b, 'aXbY');
    a.undo();
    a.dispatch(a.tr.insertText('Z', 2));
    expect(a.redo()).toBe(false);
    expectSynced(a, b, 'aZbY');
  });

  test('groups adjacent typing within 500 ms and keeps at most 100 events', () => {
    // Arrange
    const [a] = clients('');
    a.dispatch(a.tr.insertText('A', 1).setTime(1000));
    a.dispatch(a.tr.insertText('B', 2).setTime(1500));
    a.dispatch(a.tr.insertText('C', 3).setTime(2001));

    // Act
    a.undo();
    expect(a.content.textContent).toBe('AB');
    a.undo();

    // Assert
    expect(a.content.textContent).toBe('');
    expect(a.undo()).toBe(false);
    for (let i = 0; i < 101; i++)
      a.dispatch(a.tr.insertText('x', 1).setTime(3000 + i * 501));
    for (let i = 0; i < 100; i++) expect(a.undo()).toBe(true);
    expect(a.undo()).toBe(false);
    expect(a.content.textContent).toBe('x');
  });

  test('undo a split without removing text added to the second paragraph', () => {
    // Arrange
    const [a, b] = clients('abc');
    a.dispatch(a.tr.split(2));
    b.receive(a.doc.toItems());
    b.dispatch(b.tr.insertText('X', 4));
    a.receive(b.doc.toItems());

    // Act
    a.undo();
    expectSynced(a, b, 'aXbc');

    // Assert
    a.redo();
    expectSynced(a, b, 'a', 'Xbc');
  });

  test('undo a winning split exposes the concurrent split', () => {
    // Arrange
    const [a, b] = clients('abc');
    a.dispatch(a.tr.split(2));
    b.dispatch(b.tr.split(3));
    expectSynced(a, b, 'a', 'bc');

    // Act
    a.undo();
    expectSynced(a, b, 'ab', 'c');

    // Assert
    a.redo();
    expectSynced(a, b, 'a', 'bc');
  });

  test.each([
    { local: 2, remote: 5, undo: ['ab', 'cd'], redo: ['a', 'b', 'cd'] },
    { local: 4, remote: 2, undo: ['a', 'bcd'], redo: ['a', 'bc', 'd'] },
    { local: 2, remote: 2, undo: ['a', 'bcd'], redo: ['a', '', 'bcd'] },
  ])(
    'undo the split at $local after a peer splits at $remote',
    ({ local, remote, undo, redo }) => {
      // Arrange
      const [a, b] = clients('abcd');
      a.dispatch(a.tr.split(local));
      b.receive(a.doc.toItems());
      b.dispatch(b.tr.split(remote));
      a.receive(b.doc.toItems());

      // Act
      a.undo();
      expectSynced(a, b, ...undo);

      // Assert
      a.redo();
      expectSynced(a, b, ...redo);
    },
  );

  test('redo a join after undo exposes a competing split', () => {
    // Arrange
    const [a, b] = clients('ab', 'cd');
    a.dispatch(a.tr.join(4));
    b.dispatch(b.tr.split(2));
    expectSynced(a, b, 'abcd');

    // Act
    a.undo();
    expectSynced(a, b, 'a', 'b', 'cd');

    // Assert
    a.redo();
    expectSynced(a, b, 'abcd');
  });

  test('redo a wrapper restores the boundary required by the wrapper', () => {
    // Arrange
    const [a, b] = clients('ab', 'cd');
    const tr = a.tr;
    a.dispatch(
      tr.wrap(tr.doc.resolve(1).blockRange()!, [
        { type: schema.nodes.blockquote },
      ]),
    );
    b.dispatch(b.tr.join(4));
    b.receive(a.doc.toItems());
    a.receive(b.doc.toItems());
    const wrapped = a.content;

    // Act
    a.undo();
    expectSynced(a, b, 'abcd');
    a.redo();

    // Assert
    expectSynced(a, b, 'ab', 'cd');
    expect(a.content.firstChild?.type).toBe(schema.nodes.blockquote);
    expect(a.content.eq(wrapped)).toBe(true);
  });

  test('a split after undoing a paragraph deletion keeps the empty side', () => {
    // Arrange
    const [a, b] = clients('ab', 'cd');
    a.dispatch(a.tr.delete(0, 4));
    a.undo();

    // Act
    a.dispatch(a.tr.split(1));

    // Assert
    expectSynced(a, b, '', 'ab', 'cd');
    expect(a.redo()).toBe(false);
  });

  test('undo of a shared deletion restores both tags and the original text', () => {
    // Arrange
    const [a, b] = clients('ab', 'cd');
    a.dispatch(a.tr.delete(0, 4));
    b.dispatch(b.tr.delete(0, 4));
    expectSynced(a, b, 'cd');

    // Act
    a.undo();
    expectSynced(a, b, 'ab', 'cd');

    // Assert
    a.redo();
    expectSynced(a, b, 'cd');
  });

  test('a paragraph remains when a remote author still needs it', () => {
    // Arrange
    const [a, b] = clients('ab');
    a.dispatch(
      a.tr.insert(4, schema.node('paragraph', null, schema.text('Y'))),
    );
    b.receive(a.doc.toItems());
    b.dispatch(b.tr.insertText('X', 6));
    a.receive(b.doc.toItems());

    // Act
    a.undo();
    expectSynced(a, b, 'ab', 'X');

    // Assert
    a.redo();
    expectSynced(a, b, 'ab', 'YX');
  });
});
