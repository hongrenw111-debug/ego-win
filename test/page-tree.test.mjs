import test from "node:test";
import assert from "node:assert/strict";

import { flattenDomTree, indexAxNodes } from "../src/page-tree.mjs";
import { buildSnapshotTree } from "../src/snapshot.mjs";

const ax = (role, name, backend, nodeId) => ({
  nodeId: String(nodeId),
  ignored: false,
  role: { value: role },
  name: { value: name },
  backendDOMNodeId: backend,
  properties: [],
});

const dom = (nodeName, backendNodeId, children = [], contentDocument = null) => ({
  nodeName,
  backendNodeId,
  children,
  ...(contentDocument ? { contentDocument } : {}),
});

function shape(nodes) {
  return nodes.map((node) => `${node.parentId ?? "-"}>${node.nodeId}:${node.role?.value}`);
}

test("the document nests its indexed descendants", () => {
  const pageAx = [ax("RootWebArea", "Host", 2, "a"), ax("heading", "Host", 8, "b")];
  const tree = dom("HTML", 2, [dom("H1", 8)]);
  const nodes = flattenDomTree({
    domRoot: dom("#document", 1, [tree]),
    axIndex: indexAxNodes(pageAx),
    frameIndexes: new Map(),
  });
  assert.deepEqual(shape(nodes), ["->1:RootWebArea", "1>2:heading"]);
});

test("a same-process frame nests under its iframe node", () => {
  const pageAx = [ax("RootWebArea", "", 2, "a"), ax("Iframe", "", 9, "b")];
  const frameAx = [ax("RootWebArea", "", 4, "c"), ax("button", "Frame Button", 17, "d")];
  const frameDoc = dom("#document", 4, [dom("HTML", 5, [dom("BUTTON", 17)])]);
  const nodes = flattenDomTree({
    domRoot: dom("#document", 1, [dom("HTML", 2, [dom("IFRAME", 9, [], frameDoc)])]),
    axIndex: indexAxNodes(pageAx),
    frameIndexes: new Map([[9, { frameId: "frame-1", nodes: indexAxNodes(frameAx) }]]),
  });
  assert.deepEqual(shape(nodes), [
    "->1:RootWebArea",
    "1>2:Iframe",
    "2>3:RootWebArea",
    "3>4:button",
  ]);
  const rendered = buildSnapshotTree(nodes).content;
  assert.equal(
    rendered,
    'root\n  iframe [ref=1]\n    root\n      button "Frame Button" [ref=2]',
  );
});

test("a frame without an index keeps the iframe and adds no children", () => {
  const pageAx = [ax("RootWebArea", "", 2, "a"), ax("Iframe", "", 9, "b")];
  const nodes = flattenDomTree({
    domRoot: dom("#document", 1, [
      dom("HTML", 2, [dom("IFRAME", 9, [], dom("#document", 4, [dom("HTML", 5)]))]),
    ]),
    axIndex: indexAxNodes(pageAx),
    frameIndexes: new Map(),
  });
  assert.deepEqual(shape(nodes), ["->1:RootWebArea", "1>2:Iframe"]);
});

test("nodes without an accessibility entry are skipped, not their children", () => {
  const pageAx = [ax("RootWebArea", "", 2, "a"), ax("button", "Deep", 30, "b")];
  const nodes = flattenDomTree({
    domRoot: dom("#document", 1, [dom("HTML", 2, [dom("DIV", 20, [dom("SPAN", 25, [dom("BUTTON", 30)])])])]),
    axIndex: indexAxNodes(pageAx),
    frameIndexes: new Map(),
  });
  assert.deepEqual(shape(nodes), ["->1:RootWebArea", "1>2:button"]);
});

test("ignored accessibility nodes never reach the tree", () => {
  const ignored = { ...ax("button", "Hidden", 30, "b"), ignored: true };
  const pageAx = [ax("RootWebArea", "", 2, "a"), ignored];
  const nodes = flattenDomTree({
    domRoot: dom("#document", 1, [dom("HTML", 2, [dom("BUTTON", 30)])]),
    axIndex: indexAxNodes(pageAx),
    frameIndexes: new Map(),
  });
  assert.deepEqual(shape(nodes), ["->1:RootWebArea"]);
});

test("indexing keeps the first entry for a repeated backend node id", () => {
  const index = indexAxNodes([ax("button", "First", 5, "a"), ax("button", "Second", 5, "b")]);
  assert.equal(index.get(5).name.value, "First");
});

test("an empty DOM document flattens to nothing", () => {
  const nodes = flattenDomTree({
    domRoot: dom("#document", 1),
    axIndex: indexAxNodes([ax("RootWebArea", "", 1, "a")]),
    frameIndexes: new Map(),
  });
  assert.deepEqual(shape(nodes), ["->1:RootWebArea"]);
});

test("missing RootWebArea wraps top-level nodes under a synthetic root", () => {
  const pageAx = [ax("heading", "Title", 8, "a"), ax("button", "Go", 9, "b")];
  const nodes = flattenDomTree({
    domRoot: dom("#document", 1, [dom("HTML", 2, [dom("H1", 8), dom("BUTTON", 9)])]),
    axIndex: indexAxNodes(pageAx),
    frameIndexes: new Map(),
  });
  assert.deepEqual(shape(nodes), ["->3:RootWebArea", "3>1:heading", "3>2:button"]);
  assert.equal(
    buildSnapshotTree(nodes).content,
    'root\n  heading "Title" [ref=1]\n  button "Go" [ref=2]',
  );
});
