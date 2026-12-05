// Chrome's Accessibility.getFullAXTree drops uninteresting nodes so parentId
// references dangle; walking DOM.getDocument({ pierce: true }) recovers real
// containment and iframe boundaries.
export function indexAxNodes(nodes) {
  const index = new Map();
  for (const node of nodes || []) {
    if (!node || node.ignored) continue;
    const backendNodeId = node.backendDOMNodeId;
    if (!Number.isInteger(backendNodeId)) continue;
    if (!index.has(backendNodeId)) index.set(backendNodeId, node);
  }
  return index;
}

export function flattenDomTree({ domRoot, axIndex, frameIndexes }) {
  const out = [];
  let nextNodeId = 1;

  function push(axNode, parentId, frame) {
    const node = {
      nodeId: nextNodeId++,
      parentId,
      ignored: false,
      role: axNode.role,
      name: axNode.name,
      value: axNode.value,
      description: axNode.description,
      properties: axNode.properties,
      backendDOMNodeId: axNode.backendDOMNodeId,
      ...(frame ? { fromFrame: true, frameId: frame.frameId } : {}),
    };
    out.push(node);
    return node.nodeId;
  }

  const seenDomNodes = new WeakSet();

  function visit(domNode, index, parentId, frame) {
    if (!domNode || typeof domNode !== "object") return;
    if (seenDomNodes.has(domNode)) return;
    seenDomNodes.add(domNode);
    let childParent = parentId;
    const axNode = index.get(domNode.backendNodeId);
    if (axNode) childParent = push(axNode, parentId, frame);

    for (const child of domNode.children || []) {
      visit(child, index, childParent, frame);
    }

    for (const shadowRoot of domNode.shadowRoots || []) {
      visit(shadowRoot, index, childParent, frame);
    }

    const childFrame = frameIndexes?.get(domNode.backendNodeId);
    const frameRoot = childFrame?.domRoot || domNode.contentDocument;
    if (childFrame?.nodes && frameRoot) {
      visit(frameRoot, childFrame.nodes, childParent, childFrame);
    }
  }

  visit(domRoot, axIndex, null, null);

  if (
    out.length > 0 &&
    !out.some((node) => node.parentId === null && node.role?.value === "RootWebArea")
  ) {
    const root = {
      nodeId: nextNodeId++,
      parentId: null,
      ignored: false,
      role: { value: "RootWebArea" },
      name: { value: "" },
      backendDOMNodeId: undefined,
    };
    for (const node of out) if (node.parentId === null) node.parentId = root.nodeId;
    out.unshift(root);
  }
  return out;
}
