const OVERLAY_ID = "__ego_win_overlay";

const INSTALL_SCRIPT = `
(() => {
  if (window.__egoWinCursorInstalled) return;
  window.__egoWinCursorInstalled = true;

  const overlay = document.createElement("div");
  overlay.id = "${OVERLAY_ID}";
  overlay.style.cssText =
    "position:fixed;inset:0;pointer-events:none;z-index:2147483647;";

  const cursor = document.createElement("div");
  cursor.id = "__ego_win_cursor";
  cursor.style.cssText =
    "position:absolute;width:16px;height:16px;border-radius:50%;" +
    "background:rgba(88,101,242,0.9);border:2px solid #fff;" +
    "box-shadow:0 0 12px rgba(88,101,242,0.7);transform:translate(-50%,-50%);" +
    "transition:left .12s ease-out,top .12s ease-out;display:none;";

  const badge = document.createElement("div");
  badge.id = "__ego_win_badge";
  badge.style.cssText =
    "position:fixed;right:16px;bottom:16px;padding:6px 12px;border-radius:8px;" +
    "background:rgba(24,24,27,.86);color:#fff;font:12px/1.5 system-ui,sans-serif;" +
    "box-shadow:0 4px 12px rgba(0,0,0,.3);backdrop-filter:blur(4px);display:none;";

  overlay.append(cursor, badge);
  document.documentElement.append(overlay);

  const style = document.createElement("style");
  style.textContent =
    "@keyframes egoWinRipple{0%{width:8px;height:8px;opacity:1}100%{width:48px;height:48px;opacity:0}}";
  document.head.append(style);

  window.__egoWinCursor = (x, y) => {
    cursor.style.display = "block";
    cursor.style.left = x + "px";
    cursor.style.top = y + "px";
  };

  window.__egoWinRipple = (x, y) => {
    const ripple = document.createElement("div");
    ripple.style.cssText =
      "position:absolute;left:" + x + "px;top:" + y + "px;width:8px;height:8px;" +
      "border:2px solid #5865f2;border-radius:50%;transform:translate(-50%,-50%);" +
      "animation:egoWinRipple .5s ease-out forwards;";
    overlay.append(ripple);
    setTimeout(() => ripple.remove(), 500);
  };

  window.__egoWinBadge = (text) => {
    badge.textContent = text;
    badge.style.display = text ? "block" : "none";
  };
})();
`;

export function createCursor({ cdp, isEnabled = () => true }) {
  const watched = new Map();

  async function attach(targetId) {
    if (!targetId) return null;
    if (watched.has(targetId)) return watched.get(targetId);
    const sessionId = await cdp.attach(targetId);
    watched.set(targetId, sessionId);
    return sessionId;
  }

  async function evaluate(targetId, expression) {
    const sessionId = await attach(targetId);
    if (!sessionId) return null;
    return cdp.call("Runtime.evaluate", { expression }, { sessionId });
  }

  async function inject(targetId) {
    await evaluate(targetId, INSTALL_SCRIPT).catch(() => {});
  }

  return {
    async watch(targetId) {
      if (!isEnabled()) return;
      await inject(targetId);
    },
    async highlight(targetId, x, y) {
      if (!isEnabled()) return;
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      await evaluate(
        targetId,
        `window.__egoWinCursorInstalled || ${INSTALL_SCRIPT}; window.__egoWinCursor?.(${x}, ${y});`,
      ).catch(() => {});
    },
    async ripple(targetId, x, y) {
      if (!isEnabled()) return;
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      await evaluate(
        targetId,
        `window.__egoWinRipple?.(${x}, ${y});`,
      ).catch(() => {});
    },
    async setState(targetId, text) {
      if (!isEnabled()) return;
      await evaluate(
        targetId,
        `window.__egoWinCursorInstalled || ${INSTALL_SCRIPT}; window.__egoWinBadge?.(${JSON.stringify(text)});`,
      ).catch(() => {});
    },
    invalidate(targetId) {
      if (targetId) watched.delete(targetId);
      else watched.clear();
    },
  };
}
