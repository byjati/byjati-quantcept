(function (global) {
  "use strict";
  const DML_CAP_IDR = 100000;
  const DML_WARN_IDR = 70000;
  const FEE_ROUNDTRIP = 0.001;
  const STORAGE_KEY = "by_jati_terminal_v4_17";

  const PAIRS = {
    HYPE_USDT: { price: 65.09,    minNotional: 5,  hype: 92, dec: 4, src: "DEF", lastUpdate: 0 },
    BTC_USDT:  { price: 44937.72, minNotional: 15, hype: 58, dec: 2, src: "DEF", lastUpdate: 0 },
    ETH_USDT:  { price: 1482.62,  minNotional: 10, hype: 61, dec: 2, src: "DEF", lastUpdate: 0 },
    SOL_USDT:  { price: 57.78,    minNotional: 5,  hype: 76, dec: 2, src: "DEF", lastUpdate: 0 },
    ZEC_USDT:  { price: 42.50,    minNotional: 5,  hype: 70, dec: 2, src: "DEF", lastUpdate: 0 }
  };

  const state = {
    activePage: "home",
    pnlRange: "daily",
    activePair: "HYPE_USDT",
    timeframe: "15m",
    feedMode: "LIVE",
    wsConnected: false,
    initialEquityIDR: 750000,
    capUnlimited: false,
    usdIdrRate: 18403,
    fxSource: "DEF",
    maxPositions: 2,
    leverage: 5,
    tpPct: 4.0,
    slPct: 2.0,
    marginMode: "Isolated",
    running: false,
    dmlLocked: false,
    dmlWarned: false,
    realizedNetIDR: 0,
    totalFeesIDR: 0,
    totalTrades: 0,
    wins: 0,
    hypeOnly: false,
    logFilter: "ALL",
    positions: [],
    pendingOrders: [],
    history: [],
    signals: [],
    logs: [],
    series: {},
    chase: {
      enabled: true,
      offsetPct: 0.08,
      maxDistPct: 0.60,
      intervalMs: 1200,
      maxSteps: 12,
      postOnly: true
    }
  };

  global.TerminalState = {
    DML_CAP_IDR,
    DML_WARN_IDR,
    FEE_ROUNDTRIP,
    STORAGE_KEY,
    PAIRS,
    state
  };
})(window);
