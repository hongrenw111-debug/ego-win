import test from "node:test";
import assert from "node:assert/strict";

import { buildSnapshotTree, visibleBackendNodeIdsInViewport } from "../src/snapshot.mjs";

function axNode(nodeId, role, name, backendNodeId, parentId = null, extra = {}) {
  return {
    nodeId,
    parentId,
    ignored: false,
    role: { value: role },
    name: { value: name },
    backendDOMNodeId: backendNodeId,
    ...extra,
  };
}

test("snapshot renders the role/name/ref line shape the SDK parses", () => {
  const nodes = [
    axNode("1", "RootWebArea", "Fixture", 5),
    axNode("2", "button", "Press me", 6, "1"),
  ];
  const { content, refs } = buildSnapshotTree(nodes);
  // The document root stays a bare `root`: the SDK parses its compaction from
  // exactly that line, so metadata on it would break frame nesting.
  assert.deepEqual(content.split("\n"), ["root", '  button "Press me" [ref=1]']);
  assert.deepEqual(
    refs.map((ref) => [ref.refId, ref.backendNodeId, ref.role]),
    [["1", 6, "button"]],
  );
});

test("snapshot drops inline text boxes but keeps page text", () => {
  const nodes = [
    axNode("1", "RootWebArea", "Page", 5),
    axNode("2", "staticText", "Real sentence", 6, "1"),
    axNode("3", "InlineTextBox", "Real sentence", 7, "2"),
  ];
  const { content } = buildSnapshotTree(nodes);
  assert.match(content, /text "Real sentence"/);
  assert.doesNotMatch(content, /InlineTextBox/);
});

test("snapshot escapes quotes so names cannot break metadata", () => {
  const nodes = [axNode("1", "button", 'Say "hi"', 6)];
  const { content, refs } = buildSnapshotTree(nodes);
  assert.equal(content, 'button "Say \\"hi\\"" [ref=1]');
  assert.equal(refs[0].name, 'Say "hi"');
});

test("snapshot omits empty unnamed containers", () => {
  const nodes = [
    axNode("1", "RootWebArea", "Page", 5),
    axNode("2", "generic", "", 6, "1"),
  ];
  const { content } = buildSnapshotTree(nodes);
  assert.equal(content, "root");
});

test("snapshot replaces a single-child unnamed container with that child", () => {
  const nodes = [
    axNode("1", "generic", "", 5),
    axNode("2", "button", "Only", 6, "1"),
  ];
  const { content } = buildSnapshotTree(nodes);
  assert.equal(content, 'button "Only" [ref=1]');
});

test("subtree scope starts at the requested backend node", () => {
  const nodes = [
    axNode("1", "RootWebArea", "Page", 5),
    axNode("2", "generic", "", 6, "1"),
    axNode("3", "button", "Inner", 7, "2"),
  ];
  const { content, refs } = buildSnapshotTree(nodes, { rootBackendNodeId: 6 });
  // The unnamed root collapses into its only child, as it does at any depth.
  assert.equal(content, 'button "Inner" [ref=1]');
  assert.deepEqual(
    refs.map((ref) => ref.backendNodeId),
    [7],
  );
});

test("subtree scope keeps siblings under a named root", () => {
  const nodes = [
    axNode("1", "RootWebArea", "Page", 5),
    axNode("2", "generic", "Panel", 6, "1"),
    axNode("3", "button", "One", 7, "2"),
    axNode("4", "button", "Two", 8, "2"),
  ];
  const { content, refs } = buildSnapshotTree(nodes, { rootBackendNodeId: 6 });
  assert.equal(
    content,
    'container "Panel" [ref=1]\n  button "One" [ref=2]\n  button "Two" [ref=3]',
  );
  assert.deepEqual(
    refs.map((ref) => ref.backendNodeId),
    [6, 7, 8],
  );
});

test("viewport scope removes invisible subtrees and their refs", () => {
  const nodes = [
    axNode("1", "RootWebArea", "Page", 5),
    axNode("2", "button", "Visible", 6, "1"),
    axNode("3", "button", "Offscreen", 7, "1"),
  ];
  const { content, refs } = buildSnapshotTree(nodes, {
    visibleBackendNodeIds: new Set([5, 6]),
  });
  assert.match(content, /Visible/);
  assert.doesNotMatch(content, /Offscreen/);
  assert.deepEqual(
    refs.map((ref) => ref.backendNodeId),
    [6],
  );
});

test("interactiveOnly keeps named text and interactive nodes only", () => {
  const nodes = [
    axNode("1", "RootWebArea", "Page", 5),
    axNode("2", "button", "Act", 6, "1"),
    axNode("3", "staticText", "Label", 7, "1"),
    axNode("4", "generic", "", 8, "1"),
  ];
  const { content } = buildSnapshotTree(nodes, { interactiveOnly: true });
  assert.match(content, /button "Act"/);
  assert.match(content, /text "Label"/);
  assert.doesNotMatch(content, /container/);
});

test("stable locators are only attached when requested", () => {
  const nodes = [axNode("1", "button", "Save", 6)];
  assert.doesNotMatch(buildSnapshotTree(nodes).content, /loc=/);
  assert.match(
    buildSnapshotTree(nodes, { includeStableLocator: true }).content,
    /loc=role:button\[name="Save"\]/,
  );
});

test("refs are unique per backend node even when a node is visited twice", () => {
  const nodes = [
    axNode("1", "RootWebArea", "Page", 5),
    axNode("2", "button", "Same", 6, "1"),
    axNode("3", "button", "Same", 6, "1"),
  ];
  const { refs } = buildSnapshotTree(nodes);
  assert.equal(new Set(refs.map((ref) => ref.refId)).size, refs.length);
  assert.equal(refs.filter((ref) => ref.backendNodeId === 6).length, 1);
});

test("viewport scope keeps frame content when its owner is visible", () => {
  const nodes = [
    axNode("1", "RootWebArea", "Page", 5),
    axNode("2", "Iframe", "", 6, "1"),
    { ...axNode("3", "button", "Inside frame", 99, "2"), fromFrame: true },
  ];
  const { content, refs } = buildSnapshotTree(nodes, {
    visibleBackendNodeIds: new Set([5, 6]),
  });
  assert.match(content, /Inside frame/);
  assert.deepEqual(
    refs.map((ref) => ref.backendNodeId),
    [6, 99],
  );
});

test("refs stay distinct across frames that share backend node ids", () => {
  const nodes = [
    axNode("1", "RootWebArea", "Page", 5),
    axNode("2", "button", "Host button", 7, "1"),
    { ...axNode("3", "Iframe", "", 6, "1") },
    { ...axNode("4", "button", "Frame button", 7, "3"), fromFrame: true, frameId: "frame-1" },
  ];
  const { refs } = buildSnapshotTree(nodes);
  const ids = refs.map((ref) => ref.refId);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(
    refs.map((ref) => [ref.name, ref.backendNodeId, ref.frameId]),
    [
      ["Host button", 7, undefined],
      ["", 6, undefined],
      ["Frame button", 7, "frame-1"],
    ],
  );
});

test("viewport scope keeps the document root when the page is scrolled", () => {
  // The root's own box sits at the document origin, so on a scrolled page it is
  // outside the viewport rectangle and would take the whole tree with it.
  const nodes = [
    axNode("1", "RootWebArea", "Page", 5),
    axNode("2", "heading", "Below the fold", 40, "1"),
  ];
  const { content, refs } = buildSnapshotTree(nodes, {
    visibleBackendNodeIds: new Set([40]),
  });
  assert.equal(content, 'root\n  heading "Below the fold" [ref=1]');
  assert.deepEqual(
    refs.map((ref) => ref.backendNodeId),
    [40],
  );
});

test("viewport intersection keeps boxes that overlap the viewport", () => {
  const document = {
    documents: [
      {
        nodes: { backendNodeId: [5, 6, 7] },
        layout: {
          nodeIndex: [0, 1, 2],
          bounds: [
            [0, 0, 100, 40],
            [0, 900, 100, 40],
            [0, 200, 100, 40],
          ],
        },
      },
    ],
  };
  const visible = visibleBackendNodeIdsInViewport(document, [0, 150, 800, 600]);
  assert.deepEqual([...visible].sort(), [7]);
});

test("viewport scope keeps a visible child under a collapsed positioned ancestor", () => {
  // A fixed-position overlay (a React portal container) measured zero height
  // outside the viewport while the dialog inside it was on screen. The
  // ancestor's box must not delete a child that the viewport does contain.
  const nodes = [
    axNode("1", "RootWebArea", "Page", 5),
    axNode("2", "generic", "", 20, "1"),
    axNode("3", "generic", "", 30, "2"),
    axNode("4", "generic", "", 40, "3"),
    axNode("5", "button", "关闭", 50, "4"),
  ];
  const { content, refs } = buildSnapshotTree(nodes, {
    visibleBackendNodeIds: new Set([5, 50]),
  });
  assert.match(content, /button "关闭" \[ref=1\]/);
  assert.deepEqual(refs.map((ref) => ref.backendNodeId), [50]);
});

test("viewport scope still hides a subtree whose own box is offscreen", () => {
  // The counterpart: no node in the branch is in the viewport, so it stays out.
  const nodes = [
    axNode("1", "RootWebArea", "Page", 5),
    axNode("2", "generic", "", 20, "1"),
    axNode("3", "button", "Offscreen", 50, "2"),
  ];
  const { content } = buildSnapshotTree(nodes, {
    visibleBackendNodeIds: new Set([5]),
  });
  assert.doesNotMatch(content, /Offscreen/);
});

test("viewport intersection ignores zero-sized boxes", () => {
  const document = {
    documents: [
      {
        nodes: { backendNodeId: [5, 6] },
        layout: {
          nodeIndex: [0, 1],
          bounds: [
            [0, 0, 0, 0],
            [10, 10, 50, 20],
          ],
        },
      },
    ],
  };
  assert.deepEqual([...visibleBackendNodeIdsInViewport(document, [0, 0, 800, 600])], [6]);
});

test("buildSnapshotTree does not mutate input nodes across repeated calls", () => {
  const nodes = [
    axNode("1", "RootWebArea", "Page", 5),
    axNode("2", "button", "Save", 6, "1"),
  ];
  const first = buildSnapshotTree(nodes);
  const second = buildSnapshotTree(nodes);
  assert.equal("__children" in nodes[0], false);
  assert.equal(second.content, first.content);
  assert.deepEqual(second.refs, first.refs);
});
