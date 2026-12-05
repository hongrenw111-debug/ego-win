const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "checkbox",
  "radio",
  "combobox",
  "listbox",
  "option",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "tab",
  "switch",
  "slider",
  "spinbutton",
  "treeitem",
]);

// Upstream SDK parses `root`, `iframe`, and `container` names directly.
const ROLE_NAMES = new Map([
  ["rootwebarea", "root"],
  ["statictext", "text"],
  ["generic", "container"],
  ["none", "container"],
  ["iframe", "iframe"],
  ["svgroot", "svg_root"],
  ["image", "image"],
  ["canvas", "canvas"],
  ["image map", "image_map"],
]);

const NOISE_ROLES = new Set(["inlinetextbox", "linebreak", "listmarker"]);

function normalizeRole(rawRole) {
  const role = String(rawRole || "generic").toLowerCase();
  return ROLE_NAMES.get(role) || role;
}

function escapeName(value) {
  return String(value)
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\s+/g, " ")
    .trim();
}

function hasText(value) {
  if (typeof value !== "string") return false;
  return Boolean(value.replace(/[\u200b-\u200d\ufeff\u00a0]/g, "").trim());
}

function nodeHref(node) {
  const property = (node.properties || []).find((entry) => entry.name === "url");
  const raw = property?.value?.value;
  if (typeof raw !== "string" || raw.length === 0) return null;
  try {
    const url = new URL(raw);
    if (url.protocol === "javascript:" || url.protocol === "data:") return raw;
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return raw;
  }
}

function buildTree(nodes) {
  const byNodeId = new Map();
  for (const node of nodes) {
    if (!node || node.ignored) continue;
    byNodeId.set(node.nodeId, node);
  }
  const roots = [];
  const childrenByNode = new Map();
  for (const node of nodes) {
    if (!node || node.ignored) continue;
    const parent = node.parentId ? byNodeId.get(node.parentId) : null;
    if (parent && parent.nodeId !== node.nodeId) {
      let children = childrenByNode.get(parent);
      if (!children) {
        children = [];
        childrenByNode.set(parent, children);
      }
      children.push(node);
    } else {
      roots.push(node);
    }
  }
  return { nodes, roots, childrenByNode };
}

export function buildSnapshotTree(nodes, options = {}) {
  const {
    interactiveOnly = false,
    rootBackendNodeId = null,
    visibleBackendNodeIds = null,
    includeActionMarks = true,
    includeStableLocator = false,
    frameTrees = null,
  } = options;

  const main = buildTree(nodes);
  const frames = new Map();
  for (const [ownerBackendNodeId, frameNodes] of frameTrees || []) {
    frames.set(ownerBackendNodeId, buildTree(frameNodes));
  }
  const allTrees = [main, ...frames.values()];

  const hrefCounts = new Map();
  const roleNameCounts = new Map();
  for (const tree of allTrees) {
    for (const node of tree.nodes) {
      if (!node || node.ignored) continue;
      const role = normalizeRole(node.role?.value);
      const name = node.name?.value || "";
      if (role === "link") {
        const href = nodeHref(node);
        if (href) hrefCounts.set(href, (hrefCounts.get(href) || 0) + 1);
      }
      const key = `${role}\u0000${name}`;
      roleNameCounts.set(key, (roleNameCounts.get(key) || 0) + 1);
    }
  }

  let startTree = main;
  let startNode = null;
  if (Number.isInteger(rootBackendNodeId)) {
    for (const tree of allTrees) {
      const found = tree.nodes.find(
        (node) => node && !node.ignored && node.backendDOMNodeId === rootBackendNodeId,
      );
      if (found) {
        startTree = tree;
        startNode = found;
        break;
      }
    }
  }

  const refs = [];
  // Backend node ids reset per renderer process, so OOPIF refs include frameId.
  const refByNode = new Map();
  const refKey = (node) =>
    `${node.frameId ?? "page"}\u0000${node.backendDOMNodeId}`;
  const lines = [];

  const visibleSubtree = new Map();
  function childrenOf(tree, node) {
    return tree.childrenByNode.get(node) || [];
  }

  function hasVisibleDescendant(tree, node) {
    const cached = visibleSubtree.get(node);
    if (cached !== undefined) return cached;
    let result;
    if (node.fromFrame || !visibleBackendNodeIds) {
      result = true;
    } else {
      result = isInViewport(node, visibleBackendNodeIds);
      for (const child of childrenOf(tree, node)) {
        if (result) break;
        if (child.fromFrame) continue;
        result = hasVisibleDescendant(tree, child);
      }
    }
    visibleSubtree.set(node, result);
    return result;
  }

  function isInViewport(node, visibleIds) {
    if (normalizeRole(node.role?.value) === "root") return true;
    const backendNodeId = node.backendDOMNodeId;
    if (!Number.isInteger(backendNodeId)) return true;
    return visibleIds.has(backendNodeId);
  }

  function locatorFor(role, name, href) {
    if (!includeStableLocator) return undefined;
    if (role === "link" && href) {
      return hrefCounts.get(href) === 1 ? `href:${href}` : undefined;
    }
    if (!hasText(name)) return undefined;
    const key = `${role}\u0000${name}`;
    if (roleNameCounts.get(key) !== 1) return undefined;
    const escaped = String(name).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return `role:${role}[name="${escaped}"]`;
  }

  function emit(tree, node, depth) {
    const role = normalizeRole(node.role?.value);
    const children = childrenOf(tree, node);
    if (NOISE_ROLES.has(role)) {
      for (const child of children) emit(tree, child, depth);
      return;
    }

    const name = node.name?.value || "";
    const value = node.value?.value;
    const description = node.description?.value || "";
    const backendNodeId = node.backendDOMNodeId;
    const isInteractive = INTERACTIVE_ROLES.has(role);
    const href = role === "link" ? nodeHref(node) : null;

    if (!hasVisibleDescendant(tree, node)) return;
    if (interactiveOnly && !isInteractive && !hasText(name)) {
      for (const child of children) emit(tree, child, depth);
      return;
    }
    if (role === "container" && !hasText(name) && children.length === 0) return;

    let ref = null;
    // Upstream SDK compacts snapshots starting from the first exact `root` line.
    const isDocumentRoot = role === "root";
    if (!isDocumentRoot && Number.isInteger(backendNodeId) && (isInteractive || hasText(name) || role === "iframe")) {
      const key = refKey(node);
      const existingId = refByNode.get(key);
      if (existingId) {
        ref = refs[Number(existingId) - 1];
      } else {
        const refId = String(refs.length + 1);
        refByNode.set(key, refId);
        ref = { refId, backendNodeId, role, name };
        if (node.frameId) ref.frameId = node.frameId;
        const locator = locatorFor(role, name, href);
        if (locator) ref.loc = locator;
        refs.push(ref);
      }
    }

    let line = `${"  ".repeat(depth)}${role}`;
    if (!isDocumentRoot && hasText(name)) line += ` "${escapeName(name)}"`;
    if (hasText(value) && !isInteractive) line += ` "${escapeName(value)}"`;
    if (href) line += ` href="${escapeName(href)}"`;
    if (hasText(description)) line += ` description="${escapeName(description)}"`;
    if (ref && includeActionMarks) line += ` [ref=${ref.refId}]`;
    if (ref?.loc && includeActionMarks) line += ` loc=${ref.loc}`;

    const frame = role === "iframe" ? frames.get(backendNodeId) : null;
    if (frame) {
      lines.push(line);
      for (const child of frame.roots) emit(frame, child, depth + 1);
      return;
    }

    const unnamed = role === "container" && !hasText(name);
    if (unnamed && children.length === 1) {
      emit(tree, children[0], depth);
      return;
    }
    lines.push(line);
    for (const child of children) emit(tree, child, depth + 1);
  }

  if (startNode) {
    emit(startTree, startNode, 0);
  } else {
    for (const root of main.roots) emit(main, root, 0);
  }
  return { content: lines.join("\n"), refs };
}

export function visibleBackendNodeIdsInViewport(documentSnapshot, viewport) {
  const mainDocument = documentSnapshot?.documents?.[0];
  const layout = mainDocument?.layout;
  if (!layout || !viewport) return null;
  const nodeIndexes = layout.nodeIndex || [];
  const bounds = layout.bounds || [];
  const backendIds = mainDocument.nodes?.backendNodeId || [];
  const visible = new Set();
  const [viewX, viewY, viewWidth, viewHeight] = viewport;
  for (let position = 0; position < nodeIndexes.length; position += 1) {
    const rect = bounds[position];
    if (!rect) continue;
    const [x, y, width, height] = rect;
    if (!(width > 0 && height > 0)) continue;
    const overlaps =
      x + width > viewX &&
      x < viewX + viewWidth &&
      y + height > viewY &&
      y < viewY + viewHeight;
    if (!overlaps) continue;
    const backendNodeId = backendIds[nodeIndexes[position]];
    if (Number.isInteger(backendNodeId)) visible.add(backendNodeId);
  }
  return visible;
}
