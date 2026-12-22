(function (global) {
  "use strict";
  const { PAIRS, state } = global.TerminalState;

  function computeChaseLimitPrice(pair, side, offsetPct) {
    const spec = PAIRS[pair] || PAIRS.HYPE_USDT;
    const mark = spec.price;
    const off = Math.max(0.01, Number(offsetPct) || state.chase.offsetPct || 0.08) / 100;
    const raw = side === "LONG" ? mark * (1 - off) : mark * (1 + off);
    return Number(Math.max(0.0001, raw).toFixed(spec.dec));
  }

  function createLimitChaseOrder(pair, side, opts, helpers) {
    const { getMarginUSD, computeTPSL, logMsg, toast, renderAll } = helpers;
    if (state.dmlLocked) {
      logMsg("GUARD", "BLOCK LIMIT " + pair + ": Daily Max Loss aktif.");
      toast("Bot terkunci Daily Max Loss.", "err");
      return null;
    }
    const spec = PAIRS[pair] || PAIRS.HYPE_USDT;
    const lev = Math.min(200, Math.max(1, Number((opts && opts.lev) || state.leverage)));
    const marginUSD = getMarginUSD();
    const notionalUSD = marginUSD * lev;
    if (notionalUSD < spec.minNotional) {
      logMsg("GUARD", "SKIP LIMIT " + pair + ": Notional < min $" + spec.minNotional);
      toast("Notional di bawah minimum kontrak.", "warn");
      return null;
    }
    const auto = computeTPSL(spec.price, side, state.tpPct, state.slPct, spec.dec);
    const chaseCfg = state.chase;
    const limitPrice = Number((opts && opts.limitPrice) || computeChaseLimitPrice(pair, side, chaseCfg.offsetPct));
    const order = {
      id: "LMT-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6),
      pair,
      side,
      leverage: lev,
      marginUSD,
      notionalUSD,
      limitPrice,
      initialPrice: spec.price,
      tp: (opts && opts.tp) || auto.tp,
      sl: (opts && opts.sl) || auto.sl,
      chaseEnabled: chaseCfg.enabled,
      postOnly: chaseCfg.postOnly,
      offsetPct: chaseCfg.offsetPct,
      maxDistPct: chaseCfg.maxDistPct,
      maxSteps: chaseCfg.maxSteps,
      steps: 0,
      lastChaseTs: 0,
      status: chaseCfg.enabled ? "CHASING" : "LIMIT_WAIT",
      createdAt: Date.now()
    };
    state.pendingOrders.unshift(order);
    logMsg("ORDER", "LIMIT+CHASE " + side + " " + pair + " @ " + limitPrice + " (PostOnly=" + order.postOnly + ")");
    toast("Order Limit + Chase dibuat untuk " + pair + ".", "ok");
    if (typeof renderAll === "function") renderAll();
    return order;
  }

  function processChaseOrders(helpers) {
    const { openPositionAtPrice, logMsg, toast } = helpers;
    if (!Array.isArray(state.pendingOrders) || !state.pendingOrders.length) return false;
    const now = Date.now();
    let changed = false;

    for (let i = state.pendingOrders.length - 1; i >= 0; i--) {
      const o = state.pendingOrders[i];
      const spec = PAIRS[o.pair] || PAIRS.HYPE_USDT;
      const mark = spec.price;

      const canFill = o.side === "LONG" ? (mark <= o.limitPrice) : (mark >= o.limitPrice);
      if (canFill) {
        const opened = openPositionAtPrice(o.pair, o.side, o.leverage, mark, o.tp, o.sl, o.marginUSD, "LIMIT_CHASE_FILL");
        if (opened) {
          logMsg("ORDER", "FILLED LIMIT " + o.side + " " + o.pair + " @ " + mark + " (steps=" + o.steps + ")");
          toast("Order Limit " + o.pair + " tereksekusi @ " + mark, "ok");
          state.pendingOrders.splice(i, 1);
          changed = true;
          continue;
        }
      }

      if (!o.chaseEnabled) continue;
      const interval = Math.max(250, Number(state.chase.intervalMs) || 1200);
      if (now - o.lastChaseTs < interval) continue;

      const distPct = Math.abs(mark - o.limitPrice) / Math.max(mark, 0.000001) * 100;
      if (distPct > (o.maxDistPct || state.chase.maxDistPct || 0.6)) {
        o.status = "PAUSED_DIST";
        o.lastChaseTs = now;
        changed = true;
        continue;
      }

      if (o.steps >= (o.maxSteps || state.chase.maxSteps || 12)) {
        o.status = "MAX_STEP";
        o.lastChaseTs = now;
        changed = true;
        continue;
      }

      const target = computeChaseLimitPrice(o.pair, o.side, o.offsetPct || state.chase.offsetPct);
      const shouldMove = o.side === "LONG" ? (target > o.limitPrice) : (target < o.limitPrice);
      if (shouldMove) {
        o.limitPrice = target;
        o.steps += 1;
        o.lastChaseTs = now;
        o.status = "CHASING";
        logMsg("ORDER", "CHASE #" + o.steps + " " + o.pair + " -> " + o.limitPrice);
        changed = true;
      }
    }
    return changed;
  }

  function cancelPendingOrder(idx, helpers) {
    const o = state.pendingOrders[idx];
    if (!o) return;
    state.pendingOrders.splice(idx, 1);
    helpers.logMsg("ORDER", "CANCEL LIMIT " + o.pair + " (" + o.id + ")");
    helpers.toast("Order limit dibatalkan.", "ok");
    helpers.renderAll();
  }

  function cancelAllPendingOrders(helpers) {
    if (!state.pendingOrders.length) return;
    state.pendingOrders = [];
    helpers.logMsg("ORDER", "Semua order limit/chase dibatalkan.");
    helpers.toast("Semua order limit dibatalkan.", "ok");
    helpers.renderAll();
  }

  global.ChaseEngine = {
    computeChaseLimitPrice,
    createLimitChaseOrder,
    processChaseOrders,
    cancelPendingOrder,
    cancelAllPendingOrders
  };
})(window);
