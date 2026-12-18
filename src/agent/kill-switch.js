'use strict';

/**
 * Creates a kill switch that aborts active agent execution on double-Esc,
 * sudden mouse movement, or manual trigger.
 * @param {object} [opts]
 * @param {(reason: string) => void} [opts.onAbort]
 * @param {number} [opts.escWindowMs]
 * @param {number} [opts.mouseDeltaPx]
 * @param {() => number} [opts.now]
 */
function createKillSwitch({
  onAbort = () => {},
  escWindowMs = 1000,
  mouseDeltaPx = 40,
  now = () => Date.now(),
} = {}) {
  let aborted = false;
  let lastEscAt = null;
  let lastMouse = null;

  function trigger(reason = 'manual') {
    if (!aborted) {
      aborted = true;
      onAbort(reason);
    }
    return true;
  }

  function onKey(key) {
    const normalized = String(key == null ? '' : key).toLowerCase();
    if (normalized !== 'escape' && normalized !== 'esc') {
      return false;
    }
    const ts = now();
    if (lastEscAt !== null && ts - lastEscAt <= escWindowMs) {
      lastEscAt = ts;
      return trigger('double-esc');
    }
    lastEscAt = ts;
    return false;
  }

  function onMouseMove(x, y) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return false;
    }
    if (lastMouse === null) {
      lastMouse = { x, y };
      return false;
    }
    const dist = Math.hypot(x - lastMouse.x, y - lastMouse.y);
    lastMouse = { x, y };
    if (dist > mouseDeltaPx) {
      return trigger('mouse-move');
    }
    return false;
  }

  function reset() {
    aborted = false;
    lastEscAt = null;
    lastMouse = null;
  }

  function isAborted() {
    return aborted;
  }

  return {
    onKey,
    onMouseMove,
    trigger,
    reset,
    isAborted,
  };
}

module.exports = {
  createKillSwitch,
};
