import { EditorState, type Command } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { buildMenuItems, exampleSetup } from 'prosemirror-example-setup';
import { keymap } from 'prosemirror-keymap';
import { MenuItem, redoItem, undoItem } from 'prosemirror-menu';
import schema from './schema.js';
import { Document, History } from '../yata/index.js';

function historyItem(item: MenuItem, run: Command) {
  return new MenuItem({ ...item.spec, run, enable: (state) => run(state) });
}

function createEditor(id: number, doc: Document) {
  const history = new History(doc);
  const { undo, redo } = history;
  const menuContent = buildMenuItems(schema).fullMenu.map((group) =>
    group.map((item) => {
      if (item === undoItem) return historyItem(undoItem, undo);
      if (item === redoItem) return historyItem(redoItem, redo);
      return item;
    }),
  );
  const state = EditorState.create({
    doc: doc.toProseMirrorDoc(schema),
    plugins: [
      keymap({ 'Mod-z': undo, 'Shift-Mod-z': redo, 'Mod-y': redo }),
      ...exampleSetup({
        schema,
        history: false,
        mapKeys: { 'Mod-z': false, 'Shift-Mod-z': false, 'Mod-y': false },
        menuContent,
      }),
    ],
  });

  const view = new EditorView(
    document.querySelector(`.editor[data-id="${id}"]`),
    {
      state,
      dispatchTransaction(tr) {
        history.applyTransaction(tr);
        view.updateState(view.state.apply(tr));
      },
    },
  );
  for (const [name, command] of Object.entries({ undo, redo })) {
    document
      .querySelector(`.${name}[data-id="${id}"]`)!
      .addEventListener('click', () => {
        command(view.state, view.dispatch);
        view.focus();
      });
  }
  return {
    view,
    undo: () => undo(view.state, view.dispatch),
    redo: () => redo(view.state, view.dispatch),
  };
}

const doc1 = Document.fromNodes(schema.topNodeType.createAndFill()!.content);
const doc2 = new Document();
doc2.applyItems(doc1.toItems(), schema);
const { view: view1, undo: undo1, redo: redo1 } = createEditor(1, doc1);
const { view: view2, undo: undo2, redo: redo2 } = createEditor(2, doc2);

document
  .querySelector('.sync[data-id="1"]')!
  .addEventListener('click', function () {
    const data1 = doc1.toItems();
    const steps = doc2.applyItems(data1, schema);
    let tr = view2.state.tr;
    for (const step of steps) {
      tr = tr.step(step);
    }
    tr = tr.setMeta('sync', true);
    view2.dispatch(tr);
    view2.focus();
    console.log('sync doc1 to doc2', steps.length, 'steps');
  });

document
  .querySelector('.sync[data-id="2"]')!
  .addEventListener('click', function () {
    const data2 = doc2.toItems();
    const steps = doc1.applyItems(data2, schema);
    let tr = view1.state.tr;
    for (const step of steps) {
      tr = tr.step(step);
    }
    tr = tr.setMeta('sync', true);
    view1.dispatch(tr);
    view1.focus();
    console.log('sync doc2 to doc1', steps.length, 'steps');
  });

// Expose to window for debugging
declare global {
  interface Window {
    view1: EditorView;
    doc1: Document;
    view2: EditorView;
    doc2: Document;
    undo1: () => boolean;
    redo1: () => boolean;
    undo2: () => boolean;
    redo2: () => boolean;
  }
}

Object.assign(window, { view1, doc1, view2, doc2, undo1, redo1, undo2, redo2 });
