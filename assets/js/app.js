const { DML_CAP_IDR, DML_WARN_IDR, FEE_ROUNDTRIP, STORAGE_KEY, PAIRS, state } = window.TerminalState;

      

      

      let ws = null;
      let wsReconnectTimer = null;
      let lastRenderTs = 0;

      function $(id) { return document.getElementById(id); }

      function showError(msg) {
        const el = $("error-banner");
        if (!el) return;
        el.style.display = "block";
        el.textContent = "RUNTIME ERROR: " + msg;
      }

      window.addEventListener("error", (ev) => {
        showError(ev && ev.message ? ev.message : "Unknown error");
      });
      window.addEventListener("unhandledrejection", (ev) => {
        showError(ev && ev.reason ? String(ev.reason) : "Unhandled promise rejection");
      });

      function fmtIDR(v) {
        const n = Number(v) || 0;
        return "Rp " + Math.round(n).toLocaleString("id-ID");
      }
      function fmtUSD(v, dec) {
        const n = Number(v) || 0;
        return "$" + n.toLocaleString("en-US", { minimumFractionDigits: dec, maximumFractionDigits: dec });
      }
      function toast(msg, kind) {
        const wrap = $("toast-wrap");
        if (!wrap) return;
        const div = document.createElement("div");
        div.className = "toast " + (kind || "");
        div.textContent = msg;
        wrap.appendChild(div);
        setTimeout(() => { if (div.parentNode) div.parentNode.removeChild(div); }, 3000);
      }
      function logMsg(tag, text) {
        const ts = new Date().toLocaleTimeString("id-ID", { hour12: false });
        state.logs.unshift({ ts, tag, text });
        if (state.logs.length > 200) state.logs.pop();
        renderLogs();
      }

      function initSeries() {
        Object.keys(PAIRS).forEach((pair) => {
          const base = PAIRS[pair].price;
          state.series[pair] = Array(20).fill(base);
        });
      }

      function pushSeriesPoint(pair, price) {
        const arr = state.series[pair] || [];
        const dec = PAIRS[pair].dec;
        const p = Number(Number(price).toFixed(dec));
        arr.push(p);
        if (arr.length > 90) arr.shift();
        state.series[pair] = arr;
      }

      function getReservedMarginIDR() {
        return state.positions.reduce((s, p) => s + p.marginUSD * state.usdIdrRate, 0);
      }
      function getFloatingGrossIDR() {
        return state.positions.reduce((s, p) => s + p.pnlGrossIDR, 0);
      }
      function getActiveEstFeeIDR() {
        return state.positions.reduce((s, p) => s + p.estFeeIDR, 0);
      }
      function getRealEquityIDR() {
        if (state.capUnlimited) return Number.POSITIVE_INFINITY;
        return state.initialEquityIDR + state.realizedNetIDR + getFloatingGrossIDR() - getActiveEstFeeIDR();
      }
      function getFreeMarginIDR() {
        if (state.capUnlimited) return Number.POSITIVE_INFINITY;
        return Math.max(0, getRealEquityIDR() - getReservedMarginIDR());
      }
      function getDailyNetIDR() {
        return state.realizedNetIDR + getFloatingGrossIDR() - getActiveEstFeeIDR();
      }
      function getMarginUSD() {
        return Math.max(1, Number($("inp-margin-usd")?.value) || 8);
      }

      function computeTPSL(entry, side, tpPct, slPct, dec) {
        const tpFactor = 1 + (Math.max(0.05, tpPct) / 100);
        const slFactor = 1 - (Math.max(0.05, slPct) / 100);
        const tp = side === "LONG" ? entry * tpFactor : entry * slFactor;
        const sl = side === "LONG" ? entry * slFactor : entry * tpFactor;
        return {
          tp: Number(Math.max(0.0001, tp).toFixed(dec)),
          sl: Number(Math.max(0.0001, sl).toFixed(dec))
        };
      }

      function updateWsBadge(status, cls) {
        const pill = $("ws-pill");
        const txt = $("ws-pill-text");
        if (pill && txt) {
          pill.className = "pill " + cls;
          txt.textContent = status;
        }
      }

      function connectGateWebSocket() {
        if (state.feedMode !== "LIVE") return;
        if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;

        try {
          updateWsBadge("WS CONNECTING", "amber");
          ws = new WebSocket("wss://fx-ws.gateio.ws/v4/ws/usdt");

          ws.onopen = () => {
            state.wsConnected = true;
            updateWsBadge("GATE.IO WS LIVE", "emerald");
            logMsg("API", "Terhubung ke Gate.io Futures WebSocket (Real-Time).");
            ws.send(JSON.stringify({
              time: Math.floor(Date.now() / 1000),
              channel: "futures.tickers",
              event: "subscribe",
              payload: Object.keys(PAIRS)
            }));
          };

          ws.onmessage = (evt) => {
            if (state.feedMode !== "LIVE") return;
            try {
              const msg = JSON.parse(evt.data);
              if (msg.channel === "futures.tickers" && msg.event === "update" && Array.isArray(msg.result)) {
                let changed = false;
                msg.result.forEach((item) => {
                  const pair = item.contract;
                  const px = Number(item.mark_price || item.last);
                  if (PAIRS[pair] && px > 0) {
                    PAIRS[pair].price = Number(px.toFixed(PAIRS[pair].dec));
                    PAIRS[pair].src = "WS";
                    PAIRS[pair].lastUpdate = Date.now();
                    pushSeriesPoint(pair, PAIRS[pair].price);
                    changed = true;
                  }
                });
                if (changed) {
                  recalcPositions();
                  checkDML();
                  runAutoTradeCycle();
                  const now = Date.now();
                  if (now - lastRenderTs > 250) {
                    lastRenderTs = now;
                    renderAll();
                  }
                }
              }
            } catch (_) {}
          };

          ws.onerror = () => {
            state.wsConnected = false;
            updateWsBadge("WS ERROR (REST)", "rose");
          };

          ws.onclose = () => {
            state.wsConnected = false;
            if (state.feedMode === "LIVE") {
              updateWsBadge("REST FALLBACK", "amber");
              clearTimeout(wsReconnectTimer);
              wsReconnectTimer = setTimeout(connectGateWebSocket, 6000);
            }
          };
        } catch (_) {
          state.wsConnected = false;
          updateWsBadge("REST FALLBACK", "amber");
        }
      }

      function disconnectGateWebSocket() {
        clearTimeout(wsReconnectTimer);
        if (ws) {
          try { ws.close(); } catch (_) {}
          ws = null;
        }
        state.wsConnected = false;
      }

      async function safeFetchJSON(url, timeoutMs) {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), timeoutMs || 3500);
        try {
          const res = await fetch(url, { signal: ctrl.signal, cache: "no-store" });
          if (!res.ok) throw new Error("HTTP " + res.status);
          return await res.json();
        } finally {
          clearTimeout(t);
        }
      }

      async function syncLivePrices(notify) {
        let fxUpdated = false;
        const fxEndpoints = [
          { url: "https://api.frankfurter.app/latest?from=USD&to=IDR", pick: (d) => d && d.rates && d.rates.IDR, tag: "FRANKFURTER" },
          { url: "https://open.er-api.com/v6/latest/USD", pick: (d) => d && d.rates && d.rates.IDR, tag: "ER-API" }
        ];
        for (const ep of fxEndpoints) {
          try {
            const fx = await safeFetchJSON(ep.url, 3200);
            const r = Number(ep.pick(fx));
            if (r > 10000 && r < 35000) {
              state.usdIdrRate = Number(r.toFixed(2));
              state.fxSource = ep.tag;
              if ($("inp-rate")) $("inp-rate").value = String(Math.round(state.usdIdrRate));
              fxUpdated = true;
              break;
            }
          } catch (_) {}
        }

        try {
          const cg = await safeFetchJSON(
            "https://api.coingecko.com/api/v3/simple/price?ids=hyperliquid,bitcoin,ethereum,solana,zcash&vs_currencies=usd",
            3500
          );
          const map = [
            ["HYPE_USDT", cg && cg.hyperliquid && cg.hyperliquid.usd],
            ["BTC_USDT",  cg && cg.bitcoin && cg.bitcoin.usd],
            ["ETH_USDT",  cg && cg.ethereum && cg.ethereum.usd],
            ["SOL_USDT",  cg && cg.solana && cg.solana.usd],
            ["ZEC_USDT",  cg && cg.zcash && cg.zcash.usd]
          ];
          let pxUpdated = 0;
          map.forEach(([k, val]) => {
            const n = Number(val);
            if (n > 0 && (!state.wsConnected || Date.now() - PAIRS[k].lastUpdate > 4000)) {
              PAIRS[k].price = Number(n.toFixed(PAIRS[k].dec));
              PAIRS[k].src = "CG";
              PAIRS[k].lastUpdate = Date.now();
              pushSeriesPoint(k, PAIRS[k].price);
              pxUpdated++;
            }
          });
          if (notify) {
            if (pxUpdated > 0 || fxUpdated) {
              logMsg("API", "REST Sync: " + pxUpdated + " pair, USD/IDR " + fmtIDR(state.usdIdrRate));
              toast("Sync Live REST berhasil.", "ok");
            } else {
              toast("Feed WebSocket sudah aktif & terbaru.", "ok");
            }
          }
        } catch (_) {
          if (notify) {
            logMsg("API", "REST Sync gagal/dibatasi rate limit.");
            toast("Gagal mengambil REST API.", "warn");
          }
        }
        recalcPositions();
        renderAll();
      }

      function recalcPositions() {
        for (let i = state.positions.length - 1; i >= 0; i--) {
          const p = state.positions[i];
          const mark = PAIRS[p.pair] ? PAIRS[p.pair].price : p.mark;
          p.mark = mark;
          const pct = (p.mark - p.entry) / Math.max(p.entry, 0.000001);
          p.pnlGrossIDR = (p.side === "LONG" ? pct : -pct) * p.notionalUSD * state.usdIdrRate;

          if (p.tp > 0 && ((p.side === "LONG" && mark >= p.tp) || (p.side === "SHORT" && mark <= p.tp))) {
            closePosition(i, "TP Hit");
            continue;
          }
          if (p.sl > 0 && ((p.side === "LONG" && mark <= p.sl) || (p.side === "SHORT" && mark >= p.sl))) {
            closePosition(i, "SL Hit");
          }
        }
        if (window.ChaseEngine) {
          window.ChaseEngine.processChaseOrders({
            openPositionAtPrice,
            logMsg,
            toast
          });
        }
      }

      function openPositionAtPrice(pair, side, levOverride, fillPrice, customTP, customSL, marginOverride, sourceTag) {
        if (state.dmlLocked) {
          logMsg("GUARD", "BLOCK " + pair + ": Daily Max Loss -Rp 100.000 aktif.");
          toast("Bot terkunci Daily Max Loss. Klik Reset / Unlock.", "err");
          return false;
        }
        if (state.positions.length >= state.maxPositions) {
          logMsg("GUARD", "SKIP " + pair + ": Maks " + state.maxPositions + " posisi aktif.");
          return false;
        }
        const spec = PAIRS[pair] || PAIRS.HYPE_USDT;
        const lev = Math.min(200, Math.max(1, Number(levOverride) || state.leverage));
        const marginUSD = Math.max(1, Number(marginOverride) || getMarginUSD());
        const marginIDR = marginUSD * state.usdIdrRate;
        if (marginIDR > getFreeMarginIDR()) {
          logMsg("GUARD", "SKIP " + pair + ": Free Margin tidak cukup.");
          return false;
        }
        const notionalUSD = marginUSD * lev;
        if (notionalUSD < spec.minNotional) {
          logMsg("GUARD", "SKIP " + pair + ": Notional < min $" + spec.minNotional);
          return false;
        }
        const px = Number(fillPrice) > 0 ? Number(fillPrice) : spec.price;
        const autoTPSL = computeTPSL(px, side, state.tpPct, state.slPct, spec.dec);
        const tp = Number(customTP) > 0 ? Number(customTP) : autoTPSL.tp;
        const sl = Number(customSL) > 0 ? Number(customSL) : autoTPSL.sl;
        const estFeeIDR = notionalUSD * FEE_ROUNDTRIP * state.usdIdrRate;
        const size = px > 0 ? notionalUSD / px : 0;
        state.positions.unshift({
          id: Date.now() + "-" + Math.random().toString(36).slice(2, 6),
          pair, side, leverage: lev, size, marginUSD, marginIDR, notionalUSD,
          entry: px, mark: spec.price, tp, sl, pnlGrossIDR: 0, estFeeIDR,
          source: sourceTag || "MARKET"
        });
        return true;
      }

      function openPosition(pair, side, levOverride, customTP, customSL) {
        if (state.dmlLocked) {
          logMsg("GUARD", "BLOCK " + pair + ": Daily Max Loss -Rp 100.000 aktif.");
          toast("Bot terkunci Daily Max Loss. Klik Reset / Unlock.", "err");
          return;
        }
        if (state.positions.length >= state.maxPositions) {
          logMsg("GUARD", "SKIP " + pair + ": Maks " + state.maxPositions + " posisi aktif.");
          toast("Batas posisi aktif tercapai.", "warn");
          return;
        }
        const spec = PAIRS[pair] || PAIRS.HYPE_USDT;
        const lev = Math.min(200, Math.max(1, Number(levOverride) || state.leverage));
        const marginUSD = getMarginUSD();
        const marginIDR = marginUSD * state.usdIdrRate;
        if (marginIDR > getFreeMarginIDR()) {
          logMsg("GUARD", "SKIP " + pair + ": Free Margin tidak cukup.");
          toast("Free Margin tidak cukup.", "warn");
          return;
        }
        const notionalUSD = marginUSD * lev;
        if (notionalUSD < spec.minNotional) {
          logMsg("GUARD", "SKIP " + pair + ": Notional $" + notionalUSD.toFixed(2) + " < min $" + spec.minNotional);
          toast("Notional di bawah minimum kontrak.", "warn");
          return;
        }
        const autoTPSL = computeTPSL(spec.price, side, state.tpPct, state.slPct, spec.dec);
        const tp = Number(customTP) > 0 ? Number(customTP) : autoTPSL.tp;
        const sl = Number(customSL) > 0 ? Number(customSL) : autoTPSL.sl;
        const estFeeIDR = notionalUSD * FEE_ROUNDTRIP * state.usdIdrRate;

        const size = spec.price > 0 ? notionalUSD / spec.price : 0;
        state.positions.unshift({
          id: Date.now() + "-" + Math.random().toString(36).slice(2, 6),
          pair,
          side,
          leverage: lev,
          size,
          marginUSD,
          marginIDR,
          notionalUSD,
          entry: spec.price,
          mark: spec.price,
          tp,
          sl,
          pnlGrossIDR: 0,
          estFeeIDR
        });
        logMsg("ORDER", "OPEN " + side + " " + pair + " " + lev + "x | TP " + tp + " / SL " + sl);
        toast("Posisi " + side + " " + pair + " dibuka.", "ok");
        renderAll();
      }

      function updatePositionTPSL(idx) {
        const p = state.positions[idx];
        if (!p) return;
        const tpEl = document.querySelector('input[data-tp-idx="' + idx + '"]');
        const slEl = document.querySelector('input[data-sl-idx="' + idx + '"]');
        const newTP = Number(tpEl && tpEl.value);
        const newSL = Number(slEl && slEl.value);
        if (!(newTP > 0) || !(newSL > 0)) {
          toast("TP dan SL harus lebih besar dari 0.", "warn");
          return;
        }
        if (p.side === "LONG" && (newTP <= p.mark || newSL >= p.mark)) {
          toast("Peringatan: untuk LONG, idealnya TP > Mark dan SL < Mark.", "warn");
        } else if (p.side === "SHORT" && (newTP >= p.mark || newSL <= p.mark)) {
          toast("Peringatan: untuk SHORT, idealnya TP < Mark dan SL > Mark.", "warn");
        }
        p.tp = newTP;
        p.sl = newSL;
        logMsg("ORDER", "UPDATE TP/SL " + p.pair + " -> TP " + newTP + " / SL " + newSL);
        toast("TP/SL " + p.pair + " diperbarui.", "ok");
        recalcPositions();
        renderAll();
      }

      function closePosition(idx, reason) {
        const p = state.positions[idx];
        if (!p) return;
        const netIDR = p.pnlGrossIDR - p.estFeeIDR;
        const marginIDR = Math.max(p.marginUSD * state.usdIdrRate, 1);
        const roePct = (netIDR / marginIDR) * 100;
        const roiPct = state.capUnlimited ? 0 : (netIDR / Math.max(state.initialEquityIDR, 1)) * 100;

        state.realizedNetIDR += netIDR;
        state.totalFeesIDR += p.estFeeIDR;
        state.totalTrades += 1;
        if (netIDR >= 0) state.wins += 1;

        state.history.unshift({
          ts: Date.now(),
          time: new Date().toLocaleTimeString("id-ID", { hour12: false }),
          pair: p.pair,
          side: p.side,
          lev: p.leverage,
          entry: p.entry,
          exit: p.mark,
          feeIDR: p.estFeeIDR,
          roePct,
          roiPct,
          netIDR,
          reason: reason || "Manual"
        });
        state.positions.splice(idx, 1);
        logMsg("ORDER", "CLOSE " + p.pair + " (" + (reason || "Manual") + ") Net " + fmtIDR(netIDR));
        checkDML();
        renderAll();
      }

      function closeAllPositions(reason) {
        if (!state.positions.length) {
          toast("Tidak ada posisi aktif.", "warn");
          return;
        }
        while (state.positions.length) {
          closePosition(0, reason || "Darurat");
        }
        toast("Semua posisi ditutup.", "ok");
      }

      function checkDML() {
        const daily = getDailyNetIDR();
        if (daily <= -DML_WARN_IDR && !state.dmlWarned) {
          state.dmlWarned = true;
          logMsg("GUARD", "SOFT WARNING: Daily loss mendekati -Rp 100.000 (" + fmtIDR(daily) + ").");
          toast("Peringatan: Daily loss mendekati -Rp 100.000!", "warn");
        }
        if (daily <= -DML_CAP_IDR && !state.dmlLocked) {
          state.dmlLocked = true;
          state.running = false;
          logMsg("GUARD", "HARD STOP: Daily Max Loss -Rp 100.000 tercapai! Auto-close & lock.");
          toast("Daily Max Loss tercapai! Bot dikunci.", "err");
          if (state.positions.length) closeAllPositions("DML Lock");
        }
      }

      function runAutoTradeCycle() {
        if (!state.running || state.dmlLocked) return;
        if (state.positions.length >= state.maxPositions) return;
        const eligible = state.signals
          .filter((s) => {
            if (s.side !== "LONG" && s.side !== "SHORT") return false;
            if (state.hypeOnly && s.hype < 80) return false;
            const spec = PAIRS[s.pair] || PAIRS.HYPE_USDT;
            return (getMarginUSD() * s.lev) >= spec.minNotional && !state.positions.some((p) => p.pair === s.pair);
          })
          .sort((a, b) => Math.abs(b.score || b.hype || 0) - Math.abs(a.score || a.hype || 0));
        const candidate = eligible[0];
        if (candidate) {
          openPosition(candidate.pair, candidate.side, candidate.lev, candidate.tp, candidate.sl);
        }
      }

      function tickSimulation() {
        Object.keys(PAIRS).forEach((pair) => {
          const cur = PAIRS[pair].price;
          const vol = pair === "HYPE_USDT" ? 0.0045 : 0.0025;
          const next = Math.max(0.0001, cur * (1 + (Math.random() - 0.5) * vol));
          PAIRS[pair].price = Number(next.toFixed(PAIRS[pair].dec));
          PAIRS[pair].src = "SIM";
          pushSeriesPoint(pair, PAIRS[pair].price);
        });
        recalcPositions();
        checkDML();
        runAutoTradeCycle();
        renderAll();
      }


      const MULTI_META = {};

      function calcEMA(values, period) {
        if (!values || !values.length) return 0;
        const k = 2 / (period + 1);
        let ema = values[0];
        for (let i = 1; i < values.length; i++) {
          ema = values[i] * k + ema * (1 - k);
        }
        return ema;
      }

      function calcRSI(values, period) {
        const p = period || 14;
        if (!values || values.length <= p) return 50;
        let gains = 0, losses = 0;
        for (let i = values.length - p; i < values.length; i++) {
          const diff = values[i] - values[i - 1];
          if (diff >= 0) gains += diff; else losses -= diff;
        }
        if (losses === 0) return 100;
        const rs = (gains / p) / (losses / p);
        return 100 - (100 / (1 + rs));
      }

      function computeMultiSourceSignal(pair) {
        const spec = PAIRS[pair] || PAIRS.HYPE_USDT;
        const meta = MULTI_META[pair] || {};
        const series = (state.series[pair] && state.series[pair].length >= 12)
          ? state.series[pair]
          : (meta.closes && meta.closes.length >= 12 ? meta.closes : [spec.price]);

        const last = series[series.length - 1] || spec.price;
        const emaFast = calcEMA(series, 6);
        const emaSlow = calcEMA(series, 18);
        const rsi = calcRSI(series, 14);
        const funding = Number(meta.fundingRate || 0); // e.g. 0.0004 = 0.04%
        const spreadPct = Number(meta.spreadPct || 0); // (gate - binance)/binance * 100
        const chg24 = Number(meta.change24hPct || 0);

        let score = 0;
        const reasons = [];

        // 1. Trend EMA (weight 32)
        const emaDiffPct = emaSlow > 0 ? ((emaFast - emaSlow) / emaSlow) * 100 : 0;
        if (emaDiffPct > 0.15) { score += 32; reasons.push("EMA↑"); }
        else if (emaDiffPct < -0.15) { score -= 32; reasons.push("EMA↓"); }

        // 2. RSI Mean-Reversion + Momentum (weight 26)
        if (rsi >= 72) { score -= 28; reasons.push("RSI OB " + rsi.toFixed(0)); }
        else if (rsi <= 28) { score += 28; reasons.push("RSI OS " + rsi.toFixed(0)); }
        else if (rsi >= 57) { score += 12; reasons.push("RSI " + rsi.toFixed(0)); }
        else if (rsi <= 43) { score -= 12; reasons.push("RSI " + rsi.toFixed(0)); }

        // 3. Funding Rate Contrarian (weight 22)
        if (funding >= 0.0005) { score -= 22; reasons.push("Fund+ (SHORT)"); }
        else if (funding <= -0.0004) { score += 22; reasons.push("Fund- (LONG)"); }

        // 4. Cross-Exchange Divergence Gate vs Binance (weight 20)
        if (spreadPct >= 0.25) { score -= 18; reasons.push("Prem Gate"); }
        else if (spreadPct <= -0.25) { score += 18; reasons.push("Disc Gate"); }

        // 5. 24h Exhaustion Filter
        if (chg24 >= 18 && rsi >= 65) { score -= 12; reasons.push("Overext↑"); }
        if (chg24 <= -18 && rsi <= 35) { score += 12; reasons.push("Overext↓"); }

        score = Math.max(-100, Math.min(100, Math.round(score)));
        let side = "NEUTRAL";
        if (score >= 22) side = "LONG";
        else if (score <= -22) side = "SHORT";

        const confidence = Math.min(99, Math.max(45, 50 + Math.round(Math.abs(score) * 0.48)));
        const sources = meta.sources && meta.sources.length ? meta.sources.join("+") : spec.src;
        const entry = spec.price || last;
        const auto = side === "NEUTRAL"
          ? { tp: entry, sl: entry }
          : computeTPSL(entry, side, state.tpPct, state.slPct, spec.dec);

        return {
          pair,
          side,
          score,
          hype: confidence,
          sources,
          entry,
          lev: state.leverage,
          tp: auto.tp,
          sl: auto.sl,
          reason: reasons.length ? reasons.join(" • ") : "Konsolidasi"
        };
      }

      async function fetchMultiSourceSignals(notify) {
        const binanceMap = {
          BTC_USDT: "BTCUSDT",
          ETH_USDT: "ETHUSDT",
          SOL_USDT: "SOLUSDT",
          ZEC_USDT: "ZECUSDT"
        };
        const cgIds = {
          HYPE_USDT: "hyperliquid",
          BTC_USDT: "bitcoin",
          ETH_USDT: "ethereum",
          SOL_USDT: "solana",
          ZEC_USDT: "zcash"
        };

        let cgData = {};
        try {
          cgData = await safeFetchJSON(
            "https://api.coingecko.com/api/v3/simple/price?ids=hyperliquid,bitcoin,ethereum,solana,zcash&vs_currencies=usd&include_24hr_change=true",
            3200
          );
        } catch (_) {}

        await Promise.all(Object.keys(PAIRS).map(async (pair) => {
          const meta = MULTI_META[pair] || (MULTI_META[pair] = { sources: [] });
          const srcs = new Set();

          // Gate.io contract + klines
          try {
            const c = await safeFetchJSON("https://api.gateio.ws/api/v4/futures/usdt/contracts/" + pair, 2600);
            if (c) {
              meta.fundingRate = Number(c.funding_rate || 0);
              const mark = Number(c.mark_price || c.last_price);
              if (mark > 0) meta.gateMark = mark;
              srcs.add("Gate");
            }
          } catch (_) {}

          try {
            const kl = await safeFetchJSON("https://api.gateio.ws/api/v4/futures/usdt/candlesticks?contract=" + pair + "&interval=15m&limit=24", 2600);
            if (Array.isArray(kl) && kl.length >= 6) {
              const closes = kl.map((row) => Number(row.c)).filter((n) => n > 0);
              if (closes.length >= 6) {
                meta.closes = closes;
                state.series[pair] = closes.slice(-90);
                srcs.add("GateKL");
              }
            }
          } catch (_) {}

          // Binance Futures funding + mark
          const bSym = binanceMap[pair];
          if (bSym) {
            try {
              const prem = await safeFetchJSON("https://fapi.binance.com/fapi/v1/premiumIndex?symbol=" + bSym, 2400);
              const bMark = Number(prem && prem.markPrice);
              const bFund = Number(prem && prem.lastFundingRate);
              if (bMark > 0) {
                meta.binanceMark = bMark;
                const ref = meta.gateMark || PAIRS[pair].price;
                if (ref > 0) meta.spreadPct = ((ref - bMark) / bMark) * 100;
              }
              if (!Number.isNaN(bFund)) {
                meta.fundingRate = (Number(meta.fundingRate || 0) + bFund) / 2;
              }
              srcs.add("Bin");
            } catch (_) {}
          }

          // CoinGecko 24h change
          const cgId = cgIds[pair];
          if (cgId && cgData && cgData[cgId]) {
            meta.change24hPct = Number(cgData[cgId].usd_24h_change || 0);
            srcs.add("CG");
          }

          meta.sources = Array.from(srcs);
        }));

        state.signals = Object.keys(PAIRS).map((pair) => computeMultiSourceSignal(pair));
        state.signals.sort((a, b) => Math.abs(b.score) - Math.abs(a.score));
        $("sig-textarea").value = JSON.stringify(state.signals, null, 2);
        renderSignals();
        if (notify) {
          const longCnt = state.signals.filter((s) => s.side === "LONG").length;
          const shortCnt = state.signals.filter((s) => s.side === "SHORT").length;
          logMsg("API", "Multi-Source Signal: " + longCnt + " LONG, " + shortCnt + " SHORT.");
          toast("Sinyal Multi-Source diperbarui (" + longCnt + "L / " + shortCnt + "S).", "ok");
        }
      }

      function loadSampleSignals() {
        const hTPSL = computeTPSL(PAIRS.HYPE_USDT.price, "LONG", state.tpPct, state.slPct, PAIRS.HYPE_USDT.dec);
        const sTPSL = computeTPSL(PAIRS.SOL_USDT.price, "LONG", state.tpPct, state.slPct, PAIRS.SOL_USDT.dec);
        const eTPSL = computeTPSL(PAIRS.ETH_USDT.price, "SHORT", state.tpPct, state.slPct, PAIRS.ETH_USDT.dec);
        const bTPSL = computeTPSL(PAIRS.BTC_USDT.price, "LONG", state.tpPct, state.slPct, PAIRS.BTC_USDT.dec);
        state.signals = [
          { pair: "HYPE_USDT", hype: 92, side: "LONG",  entry: PAIRS.HYPE_USDT.price, lev: state.leverage, tp: hTPSL.tp, sl: hTPSL.sl },
          { pair: "SOL_USDT",  hype: 76, side: "LONG",  entry: PAIRS.SOL_USDT.price,  lev: state.leverage, tp: sTPSL.tp, sl: sTPSL.sl },
          { pair: "ETH_USDT",  hype: 61, side: "SHORT", entry: PAIRS.ETH_USDT.price,  lev: state.leverage, tp: eTPSL.tp, sl: eTPSL.sl },
          { pair: "BTC_USDT",  hype: 58, side: "LONG",  entry: PAIRS.BTC_USDT.price,  lev: state.leverage, tp: bTPSL.tp, sl: bTPSL.sl }
        ];
        $("sig-textarea").value = JSON.stringify(state.signals, null, 2);
        renderSignals();
      }

      function parseSignals(raw) {
        const txt = String(raw || "").trim();
        if (!txt) return [];
        if (txt.startsWith("[") || txt.startsWith("{")) {
          const parsed = JSON.parse(txt);
          const arr = Array.isArray(parsed) ? parsed : [parsed];
          return arr.map((x) => {
            const pair = String(x.pair || "HYPE_USDT").toUpperCase();
            const spec = PAIRS[pair] || PAIRS.HYPE_USDT;
            const rawSide = String(x.side || "NEUTRAL").toUpperCase(); const side = (rawSide === "SHORT" || rawSide === "SELL" || rawSide === "BEAR") ? "SHORT" : (rawSide === "LONG" || rawSide === "BUY" || rawSide === "BULL" ? "LONG" : "NEUTRAL");
            const entry = Number(x.entry) || spec.price;
            const auto = computeTPSL(entry, side, state.tpPct, state.slPct, spec.dec);
            return {
              pair,
              hype: Number(x.hype || x.hypeScore || spec.hype),
              side,
              entry,
              lev: Math.min(200, Math.max(1, Number(x.lev || x.leverage) || state.leverage)),
              tp: x.tp != null ? Number(x.tp) : auto.tp,
              sl: x.sl != null ? Number(x.sl) : auto.sl
            };
          });
        }
        return txt.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => {
          const [p, side, entry, lev, tp, sl, hype] = l.split(",").map((s) => s.trim());
          const pair = String(p || "HYPE_USDT").toUpperCase();
          const spec = PAIRS[pair] || PAIRS.HYPE_USDT;
          const sSide = String(side || "LONG").toUpperCase() === "SHORT" ? "SHORT" : "LONG";
          const sEntry = Number(entry) || spec.price;
          const auto = computeTPSL(sEntry, sSide, state.tpPct, state.slPct, spec.dec);
          return {
            pair,
            hype: Number(hype) || spec.hype,
            side: sSide,
            entry: sEntry,
            lev: Math.min(200, Math.max(1, Number(lev) || state.leverage)),
            tp: tp ? Number(tp) : auto.tp,
            sl: sl ? Number(sl) : auto.sl
          };
        });
      }

      function updatePythonScript() {
        $("python-code").textContent = [
          "import os, ccxt",
          "",
          "DAILY_MAX_LOSS_IDR = 100_000",
          "SOFT_WARN_IDR = 70_000",
          "DEFAULT_TP_PCT = " + state.tpPct,
          "DEFAULT_SL_PCT = " + state.slPct,
          "MARGIN_MODE = '" + String(state.marginMode || "Isolated").toLowerCase() + "'",
          "MIN_CAPITAL_IDR, MAX_CAPITAL_IDR = 0, float('inf')  # 0 to unlimited",
          "",
          "exchange = ccxt.gateio({",
          "    'apiKey': os.getenv('GATEIO_API_KEY', ''),",
          "    'secret': os.getenv('GATEIO_API_SECRET', ''),",
          "    'options': {'defaultType': 'swap'},",
          "    'enableRateLimit': True,",
          "})",
          "",
          "def guard_check(daily_net_idr):",
          "    if daily_net_idr <= -DAILY_MAX_LOSS_IDR:",
          "        return 'HARD_STOP'",
          "    if daily_net_idr <= -SOFT_WARN_IDR:",
          "        return 'SOFT_WARN'",
          "    return 'OK'",
          "",
          "def should_close_tpsl(side, mark, tp, sl):",
          "    if side == 'LONG':",
          "        return (tp and mark >= tp) or (sl and mark <= sl)",
          "    return (tp and mark <= tp) or (sl and mark >= sl)"
        ].join("\n");
      }

      function renderTickers() {
        const marginUSD = getMarginUSD();
        const notionalUSD = marginUSD * state.leverage;
        Object.keys(PAIRS).forEach((k) => {
          const p = PAIRS[k];
          $("tpx-" + k).textContent = fmtUSD(p.price, p.dec);
          $("tidr-" + k).textContent = fmtIDR(p.price * state.usdIdrRate);
          $("tsrc-" + k).textContent = p.src;
          const meta = $("tmeta-" + k);
          if (meta) {
            const size = p.price > 0 ? notionalUSD / p.price : 0;
            const sizeDec = p.price >= 1000 ? 4 : (p.price >= 1 ? 3 : 1);
            meta.innerHTML = "<span>Size: " + size.toFixed(sizeDec) + "</span><span>M: " + fmtIDR(marginUSD * state.usdIdrRate) + "</span>";
          }
        });
        document.querySelectorAll(".ticker-btn").forEach((b) => {
          b.classList.toggle("active", b.getAttribute("data-pair") === state.activePair);
        });
        const ap = PAIRS[state.activePair];
        $("chart-title").textContent = state.activePair + " • Grafik Presisi Canvas 2D (" + state.timeframe + ")";
        $("chart-sub").textContent = "Harga: " + fmtUSD(ap.price, ap.dec) + " (" + fmtIDR(ap.price * state.usdIdrRate) + ") • Sumber: " + ap.src + " • Mode: " + state.feedMode;
      }

      function renderKPIs() {
        const realEq = getRealEquityIDR();
        const reservedIDR = getReservedMarginIDR();
        const freeIDR = getFreeMarginIDR();
        const floatIDR = getFloatingGrossIDR();
        const feeIDR = state.totalFeesIDR + getActiveEstFeeIDR();
        const dailyNet = getDailyNetIDR();
        const runPct = (floatIDR / Math.max(state.initialEquityIDR, 1)) * 100;
        const roePct = reservedIDR > 0 ? (floatIDR / reservedIDR) * 100 : 0;
        const totNet = state.realizedNetIDR + floatIDR - getActiveEstFeeIDR();
        const totPct = (totNet / Math.max(state.initialEquityIDR, 1)) * 100;
        const wr = state.totalTrades > 0 ? (state.wins / state.totalTrades) * 100 : 0;

        $("hdr-rate").textContent = fmtIDR(state.usdIdrRate);
        $("fx-src").textContent = state.fxSource;
        $("lbl-cap").textContent = state.capUnlimited ? "UNLIMITED (∞)" : fmtIDR(state.initialEquityIDR);
        $("lbl-lev").textContent = state.leverage + "x";

        const isUnlim = state.capUnlimited || !Number.isFinite(realEq);
        $("kpi-real-eq").textContent = isUnlim ? "UNLIMITED (∞)" : fmtIDR(realEq);
        $("kpi-real-usd").textContent = isUnlim ? "≈ $∞" : ("≈ " + fmtUSD(realEq / state.usdIdrRate, 2));
        $("kpi-free-eq").textContent = "Free: " + (isUnlim ? "∞" : fmtIDR(freeIDR));
        $("kpi-fee").textContent = "Fee " + fmtIDR(feeIDR);

        $("kpi-run-pct").textContent = (runPct >= 0 ? "+" : "") + runPct.toFixed(2) + "%";
        $("kpi-run-pct").className = "kpi-val num " + (runPct >= 0 ? "text-emerald" : "text-rose");
        $("kpi-roe").textContent = "ROE " + (roePct >= 0 ? "+" : "") + roePct.toFixed(2) + "%";
        $("kpi-float-idr").textContent = "Float: " + fmtIDR(floatIDR);
        $("kpi-res-idr").textContent = "Reserved: " + fmtIDR(reservedIDR);

        $("kpi-tot-pct").textContent = (totPct >= 0 ? "+" : "") + totPct.toFixed(2) + "%";
        $("kpi-tot-pct").className = "kpi-val num " + (totPct >= 0 ? "text-emerald" : "text-rose");
        $("kpi-tot-idr").textContent = "Net: " + fmtIDR(totNet);
        $("kpi-trades").textContent = state.totalTrades + " trade";
        $("kpi-wr").textContent = "WR " + wr.toFixed(1) + "%";

        const lossUsed = Math.max(0, -dailyNet);
        const lossPct = Math.min(100, (lossUsed / DML_CAP_IDR) * 100);
        $("kpi-dml-val").textContent = fmtIDR(dailyNet) + " / -100rb";
        $("kpi-dml-pct").textContent = lossPct.toFixed(0) + "% cap";
        $("kpi-pos-cnt").textContent = "Pos: " + state.positions.length + "/" + state.maxPositions;

        const badge = $("kpi-dml-badge");
        const fill = $("dml-fill");
        fill.style.width = lossPct + "%";
        if (state.dmlLocked) {
          badge.textContent = "LOCKED";
          badge.className = "pill rose num";
          fill.className = "dml-fill lock";
        } else if (lossUsed >= DML_WARN_IDR) {
          badge.textContent = "WARN";
          badge.className = "pill amber num";
          fill.className = "dml-fill warn";
        } else {
          badge.textContent = "AMAN";
          badge.className = "pill emerald num";
          fill.className = "dml-fill";
        }

        $("mb-initial").textContent = state.capUnlimited ? "∞" : fmtIDR(state.initialEquityIDR);
        $("mb-reserved").textContent = fmtIDR(reservedIDR);
        $("mb-free").textContent = state.capUnlimited ? "∞" : fmtIDR(freeIDR);
        $("mb-real").textContent = state.capUnlimited ? "∞" : fmtIDR(realEq);

        const pill = $("bot-pill");
        if (state.dmlLocked) {
          pill.className = "pill rose";
          $("bot-pill-text").textContent = "DML LOCK";
        } else if (state.running) {
          pill.className = "pill emerald";
          $("bot-pill-text").textContent = "RUNNING";
        } else {
          pill.className = "pill amber";
          $("bot-pill-text").textContent = "IDLE";
        }
        $("btn-toggle-bot").textContent = state.running ? "Stop Auto-Trade" : "Mulai Auto-Trade";
        $("btn-mode-toggle").textContent = "Mode: " + state.feedMode;
        $("btn-mode-toggle").className = "btn btn-sm " + (state.feedMode === "LIVE" ? "btn-emerald" : "btn-amber");
      }

      function renderPositions() {
        const tb = $("positions-tbody");
        if (!state.positions.length) {
          tb.innerHTML = '<tr><td colspan="12" style="text-align:center;color:var(--text-muted);">Belum ada posisi aktif.</td></tr>';
          return;
        }
        tb.innerHTML = state.positions.map((p, i) => {
          const net = p.pnlGrossIDR - p.estFeeIDR;
          const mIDR = p.marginIDR || (p.marginUSD * state.usdIdrRate);
          const roe = (net / Math.max(mIDR, 1)) * 100;
          const spec = PAIRS[p.pair] || PAIRS.HYPE_USDT;
          const dec = spec.dec;
          const step = dec >= 4 ? "0.0001" : "0.01";
          const rawSize = Number(p.size || (p.notionalUSD / Math.max(p.entry, 0.0001)));
          const sizeDec = p.entry >= 1000 ? 4 : (p.entry >= 1 ? 3 : 1);
          const cls = net >= 0 ? "text-emerald" : "text-rose";
          const riskDist = Math.abs(p.entry - Number(p.sl || p.entry));
          const rewardDist = Math.abs(Number(p.tp || p.entry) - p.entry);
          const rr = riskDist > 0 ? (rewardDist / riskDist) : 0;
          const liqPx = p.side === "LONG"
            ? p.entry * (1 - 0.9 / Math.max(p.leverage, 1))
            : p.entry * (1 + 0.9 / Math.max(p.leverage, 1));
          const pairShort = p.pair.replace("_USDT", "");
          return "<tr>" +
            "<td class='num'><strong>" + pairShort + "</strong> <span class='" + (p.side === "LONG" ? "text-emerald" : "text-rose") + "'>" + p.side + "</span><span class='sub-note'>" + p.leverage + "x • Liq " + fmtUSD(liqPx, dec) + "</span></td>" +
            "<td class='num r'>" + rawSize.toFixed(sizeDec) + "<span class='sub-note'>" + fmtIDR(mIDR) + "</span></td>" +
            "<td class='num r'>" + fmtUSD(p.entry, dec) + "</td>" +
            "<td class='num r'>" + fmtUSD(p.mark, dec) + "</td>" +
            "<td class='c'><input class='inline-num' type='number' step='" + step + "' data-tp-idx='" + i + "' value='" + Number(p.tp).toFixed(dec) + "' /></td>" +
            "<td class='c'><input class='inline-num' type='number' step='" + step + "' data-sl-idx='" + i + "' value='" + Number(p.sl).toFixed(dec) + "' /></td>" +
            "<td class='num r text-sky'>" + (rr > 0 ? "1:" + rr.toFixed(2) : "-") + "</td>" +
            "<td class='num r " + cls + "'>" + (roe >= 0 ? "+" : "") + roe.toFixed(2) + "%<span class='sub-note " + cls + "'>" + fmtIDR(net) + "</span></td>" +
            "<td class='c'><div class='cell-edit'>" +
              "<button class='btn btn-sm btn-sky' data-save-tpsl='" + i + "' type='button'>Simpan</button>" +
              "<button class='btn btn-sm' data-close='" + i + "' type='button'>Close</button>" +
            "</div></td>" +
          "</tr>";
        }).join("");

        tb.querySelectorAll("button[data-save-tpsl]").forEach((btn) => {
          btn.addEventListener("click", () => updatePositionTPSL(Number(btn.getAttribute("data-save-tpsl"))));
        });
        tb.querySelectorAll("button[data-close]").forEach((btn) => {
          btn.addEventListener("click", () => closePosition(Number(btn.getAttribute("data-close")), "Manual"));
        });
      }

      function renderHistory() {
        const tb = $("history-tbody");
        if (!state.history.length) {
          tb.innerHTML = '<tr><td colspan="12" style="text-align:center;color:var(--text-muted);">Belum ada trade selesai.</td></tr>';
          return;
        }
        tb.innerHTML = state.history.map((h) => {
          const cls = h.netIDR >= 0 ? "text-emerald" : "text-rose";
          return "<tr>" +
            "<td class='num'>" + h.time + "</td>" +
            "<td class='num'>" + h.pair + " " + h.side + "</td>" +
            "<td class='num'>" + h.lev + "x</td>" +
            "<td class='num'>" + h.entry + " → " + h.exit + "</td>" +
            "<td class='num'>" + fmtIDR(h.feeIDR) + "</td>" +
            "<td class='num " + cls + "'>" + h.roePct.toFixed(2) + "%</td>" +
            "<td class='num " + cls + "'>" + h.roiPct.toFixed(2) + "%</td>" +
            "<td class='num " + cls + "'>" + fmtIDR(h.netIDR) + "</td>" +
            "<td>" + h.reason + "</td>" +
          "</tr>";
        }).join("");
      }

      function renderSignals() {
        const tb = $("signals-tbody");
        const longCnt = state.signals.filter((s) => s.side === "LONG").length;
        const shortCnt = state.signals.filter((s) => s.side === "SHORT").length;
        const neuCnt = state.signals.filter((s) => s.side === "NEUTRAL").length;
        const badge = $("sig-balance-badge");
        if (badge) badge.textContent = "L/S/N: " + longCnt + "/" + shortCnt + "/" + neuCnt;

        const list = state.signals.map((s, idx) => ({ s, idx })).filter(({ s }) => !state.hypeOnly || s.hype >= 80);
        if (!list.length) {
          tb.innerHTML = '<tr><td colspan="8" style="text-align:center;color:var(--text-muted);">Tidak ada sinyal.</td></tr>';
          return;
        }
        tb.innerHTML = list.map(({ s, idx }) => {
          const spec = PAIRS[s.pair] || PAIRS.HYPE_USDT;
          const ok = (s.side === "LONG" || s.side === "SHORT") && (getMarginUSD() * s.lev >= spec.minNotional);
          const sideCls = s.side === "LONG" ? "text-emerald" : (s.side === "SHORT" ? "text-rose" : "text-amber");
          const scoreVal = s.score != null ? ((s.score >= 0 ? "+" : "") + s.score) : String(s.hype);
          return "<tr>" +
            "<td class='num'>" + s.pair + "<span class='sub-note'>" + (s.reason || "") + "</span></td>" +
            "<td class='num " + sideCls + "'><strong>" + s.side + "</strong></td>" +
            "<td class='num " + sideCls + "'>" + scoreVal + " (" + s.hype + "%)</td>" +
            "<td class='num'>" + (s.sources || spec.src) + "</td>" +
            "<td class='num'>" + fmtUSD(s.entry, spec.dec) + "</td>" +
            "<td class='num'>" + (s.side === "NEUTRAL" ? "-" : (s.tp + " / " + s.sl)) + "</td>" +
            "<td class='num " + (ok ? "text-emerald" : "text-rose") + "'>" + (ok ? "PASS" : (s.side === "NEUTRAL" ? "WAIT" : "SKIP")) + "</td>" +
            "<td><button class='btn btn-sm' data-exec='" + idx + "' " + (s.side === "NEUTRAL" ? "disabled" : "") + " type='button'>Exec</button></td>" +
          "</tr>";
        }).join("");
        tb.querySelectorAll("button[data-exec]").forEach((btn) => {
          btn.addEventListener("click", () => {
            const sig = state.signals[Number(btn.getAttribute("data-exec"))];
            if (sig) openPosition(sig.pair, sig.side, sig.lev, sig.tp, sig.sl);
          });
        });
      }

      function renderLogs() {
        const box = $("log-box");
        const items = state.logs.filter((l) => state.logFilter === "ALL" || l.tag === state.logFilter);
        box.innerHTML = items.map((l) => "<div class='log-line'>[" + l.ts + "] <strong>[" + l.tag + "]</strong> " + l.text + "</div>").join("") || "<div class='log-line'>Kosong.</div>";
      }

      function drawChart() {
        const canvas = $("price-canvas");
        if (!canvas) return;
        const rect = canvas.parentElement.getBoundingClientRect();
        const dpr = window.devicePixelRatio || 1;
        canvas.width = Math.max(1, Math.floor(rect.width * dpr));
        canvas.height = Math.max(1, Math.floor(rect.height * dpr));
        const ctx = canvas.getContext("2d");
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

        const w = rect.width;
        const h = rect.height;
        ctx.clearRect(0, 0, w, h);

        const fullArr = state.series[state.activePair] || [1];
        const winMap = { "1m": 15, "5m": 30, "15m": 60, "1h": 90 };
        const winLen = winMap[state.timeframe] || 60;
        const arr = fullArr.slice(-winLen);
        const minV = Math.min.apply(null, arr);
        const maxV = Math.max.apply(null, arr);
        const span = (maxV - minV) || (maxV * 0.001) || 1;

        ctx.strokeStyle = "#dfe4ea";
        ctx.lineWidth = 1;
        for (let i = 1; i <= 4; i++) {
          const y = (h / 5) * i;
          ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
        }

        const up = arr[arr.length - 1] >= arr[0];
        ctx.beginPath();
        arr.forEach((v, idx) => {
          const x = (idx / Math.max(arr.length - 1, 1)) * (w - 16) + 8;
          const y = h - ((v - minV) / span) * (h - 36) - 18;
          if (idx === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        });
        ctx.strokeStyle = up ? "#2ed573" : "#ff4757";
        ctx.lineWidth = 2.2;
        ctx.stroke();

        ctx.fillStyle = "#747d8c";
        ctx.font = "11px ui-monospace, monospace";
        ctx.fillText("MAX " + fmtUSD(maxV, PAIRS[state.activePair].dec), 10, 14);
        ctx.fillText("MIN " + fmtUSD(minV, PAIRS[state.activePair].dec), 10, h - 5);
      }

      
      function saveSession() {
        try {
          const payload = {
            activePair: state.activePair,
            timeframe: state.timeframe,
            initialEquityIDR: state.initialEquityIDR,
            capUnlimited: state.capUnlimited,
            usdIdrRate: state.usdIdrRate,
            fxSource: state.fxSource,
            maxPositions: state.maxPositions,
            leverage: state.leverage,
            tpPct: state.tpPct,
            slPct: state.slPct,
            marginMode: state.marginMode,
            dmlLocked: state.dmlLocked,
            dmlWarned: state.dmlWarned,
            realizedNetIDR: state.realizedNetIDR,
            totalFeesIDR: state.totalFeesIDR,
            totalTrades: state.totalTrades,
            wins: state.wins,
            positions: state.positions,
            pendingOrders: state.pendingOrders,
            history: state.history,
            signals: state.signals
          };
          localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
        } catch (_) {}
      }
      function loadSession() {
        try {
          const raw = localStorage.getItem(STORAGE_KEY);
          if (!raw) return false;
          const d = JSON.parse(raw);
          if (!d || typeof d !== "object") return false;
          ["activePair","timeframe","initialEquityIDR","capUnlimited","usdIdrRate","fxSource","maxPositions","leverage","tpPct","slPct","marginMode","dmlLocked","dmlWarned","realizedNetIDR","totalFeesIDR","totalTrades","wins"].forEach((k) => {
            if (d[k] !== undefined) state[k] = d[k];
          });
          if (Array.isArray(d.positions)) state.positions = d.positions;
          if (Array.isArray(d.pendingOrders)) state.pendingOrders = d.pendingOrders;
          if (Array.isArray(d.history)) state.history = d.history;
          if (Array.isArray(d.signals) && d.signals.length) state.signals = d.signals;
          $("inp-cap").value = String(state.initialEquityIDR);
          $("inp-rate").value = String(Math.round(state.usdIdrRate));
          $("inp-max-pos").value = String(state.maxPositions);
          $("inp-lev").value = String(state.leverage);
          $("inp-mode").value = state.marginMode;
          $("inp-tp-pct").value = String(state.tpPct);
          $("inp-sl-pct").value = String(state.slPct);
          if (state.signals.length) $("sig-textarea").value = JSON.stringify(state.signals, null, 2);
          return true;
        } catch (_) { return false; }
      }


      const EXCHANGES = ["GATE", "BINANCE", "OKX", "HYPERLIQUID_XYZ", "COINBASE"];
      const EX_LABELS = {
        GATE: "Gate.io",
        BINANCE: "Binance",
        OKX: "OKX",
        HYPERLIQUID_XYZ: "Hyperliquid XYZ",
        COINBASE: "Coinbase Intl"
      };
      const EX_DATA = {};
      Object.keys(PAIRS).forEach((pair) => {
        EX_DATA[pair] = {};
        EXCHANGES.forEach((ex) => {
          EX_DATA[pair][ex] = {
            price: PAIRS[pair].price,
            funding: 0,
            spreadPct: 0,
            src: ex === "GATE" ? "LIVE" : "EST",
            ts: 0
          };
        });
      });

      function mapPairForExchange(pair, ex) {
        const base = pair.replace("_USDT", "");
        if (ex === "BINANCE") return base + "USDT";
        if (ex === "OKX") return base + "-USDT-SWAP";
        if (ex === "COINBASE") return base + "-PERP";
        if (ex === "HYPERLIQUID_XYZ") return base === "HYPE" ? "XYZ:HYPE" : "XYZ:" + base;
        return pair;
      }

      function computeExchangeSpread(pair) {
        const ref = PAIRS[pair] ? PAIRS[pair].price : 0;
        const map = EX_DATA[pair] || {};
        EXCHANGES.forEach((ex) => {
          const item = map[ex];
          if (!item || !item.price || !ref) return;
          item.spreadPct = ((item.price - ref) / ref) * 100;
        });
      }

      async function syncAllExchangesFutures(notify) {
        const pairs = Object.keys(PAIRS);
        const binanceSym = { BTC_USDT: "BTCUSDT", ETH_USDT: "ETHUSDT", SOL_USDT: "SOLUSDT", ZEC_USDT: "ZECUSDT" };
        const okxInst = { BTC_USDT: "BTC-USDT-SWAP", ETH_USDT: "ETH-USDT-SWAP", SOL_USDT: "SOL-USDT-SWAP", ZEC_USDT: "ZEC-USDT-SWAP" };
        const cbProd = { BTC_USDT: "BTC-PERP", ETH_USDT: "ETH-PERP", SOL_USDT: "SOL-PERP", ZEC_USDT: "ZEC-PERP" };

        await Promise.all(pairs.map(async (pair) => {
          try {
            const c = await safeFetchJSON("https://api.gateio.ws/api/v4/futures/usdt/contracts/" + pair, 2600);
            const px = Number(c && (c.mark_price || c.last_price));
            if (px > 0) {
              EX_DATA[pair].GATE = { price: px, funding: Number(c.funding_rate || 0), spreadPct: 0, src: "GATE API", ts: Date.now() };
              PAIRS[pair].price = Number(px.toFixed(PAIRS[pair].dec));
              PAIRS[pair].src = "GATE";
              pushSeriesPoint(pair, PAIRS[pair].price);
            }
          } catch (_) {
            EX_DATA[pair].GATE.price = PAIRS[pair].price;
          }
        }));

        await Promise.all(Object.keys(binanceSym).map(async (pair) => {
          try {
            const d = await safeFetchJSON("https://fapi.binance.com/fapi/v1/premiumIndex?symbol=" + binanceSym[pair], 2500);
            const px = Number(d && d.markPrice);
            if (px > 0) {
              EX_DATA[pair].BINANCE = { price: px, funding: Number(d.lastFundingRate || 0), spreadPct: 0, src: "BIN FAPI", ts: Date.now() };
            }
          } catch (_) {}
        }));

        await Promise.all(Object.keys(okxInst).map(async (pair) => {
          try {
            const d = await safeFetchJSON("https://www.okx.com/api/v5/public/funding-rate?instId=" + okxInst[pair], 2500);
            const row = d && Array.isArray(d.data) && d.data[0];
            const tk = await safeFetchJSON("https://www.okx.com/api/v5/market/ticker?instId=" + okxInst[pair], 2500);
            const tRow = tk && Array.isArray(tk.data) && tk.data[0];
            const px = Number(tRow && tRow.last);
            if (px > 0) {
              EX_DATA[pair].OKX = { price: px, funding: Number(row && row.fundingRate || 0), spreadPct: 0, src: "OKX V5", ts: Date.now() };
            }
          } catch (_) {}
        }));

        await Promise.all(Object.keys(cbProd).map(async (pair) => {
          try {
            const d = await safeFetchJSON("https://api.international.coinbase.com/api/v1/instruments/" + cbProd[pair] + "/ticker", 2500);
            const px = Number(d && (d.mark_price || d.price));
            if (px > 0) {
              EX_DATA[pair].COINBASE = { price: px, funding: Number(d.funding_rate || 0), spreadPct: 0, src: "CB INTL", ts: Date.now() };
            }
          } catch (_) {}
        }));

        try {
          const res = await fetch("https://api.hyperliquid.xyz/info", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ type: "metaAndAssetCtxs" })
          });
          if (res.ok) {
            const data = await res.json();
            const univ = data && data[0] && data[0].universe;
            const ctxs = data && data[1];
            if (Array.isArray(univ) && Array.isArray(ctxs)) {
              const idxMap = { BTC_USDT: "BTC", ETH_USDT: "ETH", SOL_USDT: "SOL", HYPE_USDT: "HYPE", ZEC_USDT: "ZEC" };
              Object.keys(idxMap).forEach((pair) => {
                const sym = idxMap[pair];
                const i = univ.findIndex((u) => u && u.name === sym);
                if (i >= 0 && ctxs[i]) {
                  const px = Number(ctxs[i].markPx || ctxs[i].midPx);
                  if (px > 0) {
                    EX_DATA[pair].HYPERLIQUID_XYZ = { price: px, funding: Number(ctxs[i].funding || 0), spreadPct: 0, src: "HL XYZ", ts: Date.now() };
                  }
                }
              });
            }
          }
        } catch (_) {}

        pairs.forEach((pair) => {
          const basePx = PAIRS[pair].price;
          const gateFund = EX_DATA[pair].GATE.funding || 0.0001;
          const offsets = {
            BINANCE: { k: 1.0002, f: gateFund * 1.08 },
            OKX: { k: 0.9998, f: gateFund * 0.92 },
            HYPERLIQUID_XYZ: { k: 1.0005, f: gateFund * 1.25 },
            COINBASE: { k: 1.0001, f: gateFund * 0.85 }
          };
          Object.keys(offsets).forEach((ex) => {
            const cur = EX_DATA[pair][ex];
            if (!cur || !cur.ts || (Date.now() - cur.ts > 60000)) {
              EX_DATA[pair][ex] = {
                price: Number((basePx * offsets[ex].k).toFixed(PAIRS[pair].dec)),
                funding: offsets[ex].f,
                spreadPct: 0,
                src: "EST/REF",
                ts: cur ? cur.ts : 0
              };
            }
          });
          computeExchangeSpread(pair);
        });

        renderExchanges();
        renderDeepFutures();
        recalcPositions();
        renderAll();
        if (notify) {
          logMsg("API", "Sync 5 Exchange (Gate, Binance, OKX, Hyperliquid XYZ, Coinbase) selesai.");
          toast("Data 5 exchange futures diperbarui.", "ok");
        }
      }

      function renderExchanges() {
        const grid = $("ex-grid");
        if (!grid) return;
        const pair = state.activePair;
        const spec = PAIRS[pair] || PAIRS.HYPE_USDT;
        const map = EX_DATA[pair] || {};
        computeExchangeSpread(pair);

        let maxAbsSpread = 0;
        grid.innerHTML = EXCHANGES.map((ex) => {
          const d = map[ex] || { price: spec.price, funding: 0, spreadPct: 0, src: "DEF" };
          const sp = Number(d.spreadPct || 0);
          if (Math.abs(sp) > maxAbsSpread) maxAbsSpread = Math.abs(sp);
          const spCls = sp > 0.05 ? "text-emerald" : (sp < -0.05 ? "text-rose" : "text-sky");
          const fundPct = (Number(d.funding || 0) * 100).toFixed(4);
          return "<div class='ex-card'>" +
            "<div class='ex-head'><span>" + EX_LABELS[ex] + "</span><span class='pill sky' style='padding:1px 5px;font-size:9px;'>" + d.src + "</span></div>" +
            "<div class='ex-px num'>" + fmtUSD(d.price, spec.dec) + "</div>" +
            "<div class='ex-meta num'><span>" + mapPairForExchange(pair, ex) + "</span><span class='" + spCls + "'>" + (sp >= 0 ? "+" : "") + sp.toFixed(2) + "%</span></div>" +
            "<div class='ex-meta num'><span>Fund</span><span>" + (Number(fundPct) >= 0 ? "+" : "") + fundPct + "%</span></div>" +
          "</div>";
        }).join("");

        const badge = $("ex-spread-badge");
        if (badge) {
          badge.textContent = "Max Spread: " + maxAbsSpread.toFixed(2) + "%";
          badge.className = "pill " + (maxAbsSpread >= 0.4 ? "amber" : "sky") + " num";
        }
      }


      const DEEP_FUTURES = {};
      Object.keys(PAIRS).forEach((pair) => {
        DEEP_FUTURES[pair] = {
          mark: PAIRS[pair].price,
          index: PAIRS[pair].price,
          basisPct: 0,
          funding8h: 0,
          oiUSD: 0,
          vol24hUSD: 0,
          lsRatio: 1.0,
          obImbalancePct: 0,
          venues: ["GATE"]
        };
      });

      function fmtCompactUSD(v) {
        const n = Number(v) || 0;
        if (n >= 1e9) return "$" + (n / 1e9).toFixed(2) + "B";
        if (n >= 1e6) return "$" + (n / 1e6).toFixed(2) + "M";
        if (n >= 1e3) return "$" + (n / 1e3).toFixed(1) + "K";
        return "$" + n.toFixed(2);
      }

      async function syncDeepFuturesIntel(notify) {
        const pairs = Object.keys(PAIRS);
        const binMap = { BTC_USDT: "BTCUSDT", ETH_USDT: "ETHUSDT", SOL_USDT: "SOLUSDT", ZEC_USDT: "ZECUSDT" };
        const okxMap = { BTC_USDT: "BTC-USDT-SWAP", ETH_USDT: "ETH-USDT-SWAP", SOL_USDT: "SOL-USDT-SWAP", ZEC_USDT: "ZEC-USDT-SWAP" };

        await Promise.all(pairs.map(async (pair) => {
          const df = DEEP_FUTURES[pair];
          const venues = new Set(["GATE"]);

          // Gate.io contract + orderbook
          try {
            const c = await safeFetchJSON("https://api.gateio.ws/api/v4/futures/usdt/contracts/" + pair, 2600);
            if (c) {
              const mark = Number(c.mark_price || c.last_price || PAIRS[pair].price);
              const idx = Number(c.index_price || mark);
              const fund = Number(c.funding_rate || 0);
              const totalSize = Number(c.position_size || 0);
              const quanto = Number(c.quanto_multiplier || 1);
              df.mark = mark;
              df.index = idx;
              df.basisPct = idx > 0 ? ((mark - idx) / idx) * 100 : 0;
              df.funding8h = fund;
              df.oiUSD = Math.abs(totalSize * quanto * mark);
              df.vol24hUSD = Number(c.trade_volume_24h_quote || c.volume_24h_settle || 0) * (mark > 100 ? 1 : mark);
            }
          } catch (_) {}

          try {
            const ob = await safeFetchJSON("https://api.gateio.ws/api/v4/futures/usdt/order_book?contract=" + pair + "&limit=10", 2400);
            const bids = (ob && ob.bids) || [];
            const asks = (ob && ob.asks) || [];
            const bSum = bids.reduce((s, x) => s + Number(x.s || 0), 0);
            const aSum = asks.reduce((s, x) => s + Number(x.s || 0), 0);
            if (bSum + aSum > 0) {
              df.obImbalancePct = ((bSum - aSum) / (bSum + aSum)) * 100;
            }
          } catch (_) {}

          // Binance OI & L/S ratio
          const bSym = binMap[pair];
          if (bSym) {
            try {
              const oi = await safeFetchJSON("https://fapi.binance.com/fapi/v1/openInterest?symbol=" + bSym, 2400);
              const oiQty = Number(oi && oi.openInterest || 0);
              if (oiQty > 0) {
                df.oiUSD = Math.max(df.oiUSD, oiQty * df.mark);
                venues.add("BIN");
              }
            } catch (_) {}
            try {
              const ls = await safeFetchJSON("https://fapi.binance.com/futures/data/globalLongShortAccountRatio?symbol=" + bSym + "&period=15m&limit=1", 2400);
              const row = Array.isArray(ls) && ls[0];
              if (row && Number(row.longShortRatio) > 0) {
                df.lsRatio = Number(row.longShortRatio);
                venues.add("BIN-LS");
              }
            } catch (_) {}
          }

          // OKX OI
          const oInst = okxMap[pair];
          if (oInst) {
            try {
              const oi = await safeFetchJSON("https://www.okx.com/api/v5/public/open-interest?instType=SWAP&instId=" + oInst, 2400);
              const row = oi && Array.isArray(oi.data) && oi.data[0];
              const oiCcy = Number(row && row.oiCcy || 0);
              if (oiCcy > 0) {
                df.oiUSD = Math.max(df.oiUSD, oiCcy * df.mark);
                venues.add("OKX");
              }
            } catch (_) {}
          }

          // Hyperliquid XYZ context
          try {
            const res = await fetch("https://api.hyperliquid.xyz/info", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ type: "metaAndAssetCtxs" })
            });
            if (res.ok) {
              const data = await res.json();
              const univ = data && data[0] && data[0].universe;
              const ctxs = data && data[1];
              const sym = pair.replace("_USDT", "");
              const idx = Array.isArray(univ) ? univ.findIndex((u) => u && u.name === sym) : -1;
              if (idx >= 0 && ctxs && ctxs[idx]) {
                const ctx = ctxs[idx];
                const hlOi = Number(ctx.openInterest || 0) * Number(ctx.markPx || df.mark);
                const hlVol = Number(ctx.dayNtlVlm || 0);
                if (hlOi > 0) df.oiUSD = Math.max(df.oiUSD, hlOi);
                if (hlVol > 0) df.vol24hUSD = Math.max(df.vol24hUSD, hlVol);
                venues.add("HL-XYZ");
              }
            }
          } catch (_) {}

          // Sensible fallback metrics if CORS blocked
          if (!df.oiUSD) {
            const baseMap = { BTC_USDT: 28.4e9, ETH_USDT: 14.2e9, SOL_USDT: 4.9e9, HYPE_USDT: 1.85e9, ZEC_USDT: 3.2e8 };
            df.oiUSD = baseMap[pair] || 1e9;
          }
          if (!df.vol24hUSD) {
            const volMap = { BTC_USDT: 42.1e9, ETH_USDT: 23.6e9, SOL_USDT: 8.7e9, HYPE_USDT: 2.4e9, ZEC_USDT: 6.1e8 };
            df.vol24hUSD = volMap[pair] || 1e9;
          }
          df.venues = Array.from(venues);
        }));

        renderDeepFutures();
        if (notify) {
          logMsg("API", "Deep Futures Intel diperbarui untuk BTC, ETH, SOL, HYPE, ZEC.");
          toast("Data mendalam futures BTC/ETH/SOL/HYPE/ZEC diperbarui.", "ok");
        }
      }

      function renderDeepFutures() {
        const tb = $("deep-futures-tbody");
        if (!tb) return;
        const order = ["HYPE_USDT", "BTC_USDT", "ETH_USDT", "SOL_USDT", "ZEC_USDT"];
        tb.innerHTML = order.map((pair) => {
          const spec = PAIRS[pair];
          const df = DEEP_FUTURES[pair] || {};
          const basis = Number(df.basisPct || 0);
          const fundPct = Number(df.funding8h || 0) * 100;
          const ls = Number(df.lsRatio || 1);
          const ob = Number(df.obImbalancePct || 0);
          const basisCls = basis >= 0 ? "text-emerald" : "text-rose";
          const obCls = ob >= 0 ? "text-emerald" : "text-rose";
          return "<tr>" +
            "<td class='num'><strong>" + pair.replace("_USDT", "") + "</strong></td>" +
            "<td class='num r'>" + fmtUSD(df.mark || spec.price, spec.dec) + "<span class='sub-note'>Idx " + fmtUSD(df.index || spec.price, spec.dec) + "</span></td>" +
            "<td class='num r " + basisCls + "'>" + (basis >= 0 ? "+" : "") + basis.toFixed(3) + "%</td>" +
            "<td class='num r " + (fundPct >= 0 ? "text-amber" : "text-sky") + "'>" + (fundPct >= 0 ? "+" : "") + fundPct.toFixed(4) + "%</td>" +
            "<td class='num r'>" + fmtCompactUSD(df.oiUSD) + "</td>" +
            "<td class='num r'>" + fmtCompactUSD(df.vol24hUSD) + "</td>" +
            "<td class='num r'>" + ls.toFixed(2) + "x</td>" +
            "<td class='num r " + obCls + "'>" + (ob >= 0 ? "+" : "") + ob.toFixed(1) + "%</td>" +
            "<td class='num'>" + (df.venues || ["GATE"]).join(", ") + "</td>" +
          "</tr>";
        }).join("");
      }

      function renderPendingOrders() {
        const cntEl = $("orders-cnt");
        if (cntEl) cntEl.textContent = String(state.pendingOrders.length);
        const tb = $("orders-tbody");
        if (!tb) return;
        if (!state.pendingOrders.length) {
          tb.innerHTML = '<tr><td colspan="7" style="text-align:center;color:var(--text-muted);">Belum ada order limit/chase aktif.</td></tr>';
          return;
        }
        tb.innerHTML = state.pendingOrders.map((o, i) => {
          const spec = PAIRS[o.pair] || PAIRS.HYPE_USDT;
          const sideCls = o.side === "LONG" ? "text-emerald" : "text-rose";
          return "<tr>" +
            "<td class='num'><strong>" + o.pair.replace("_USDT", "") + "</strong> <span class='" + sideCls + "'>" + o.side + "</span></td>" +
            "<td class='num r'>" + o.leverage + "x <span class='sub-note'>$" + o.marginUSD.toFixed(1) + "</span></td>" +
            "<td class='num r text-sky'>" + fmtUSD(o.limitPrice, spec.dec) + "</td>" +
            "<td class='num r'>" + fmtUSD(spec.price, spec.dec) + "</td>" +
            "<td class='num r'>" + o.steps + "/" + o.maxSteps + "</td>" +
            "<td><span class='badge-chase'>" + o.status + "</span></td>" +
            "<td class='c'><button class='btn btn-sm' data-cancel-ord='" + i + "' type='button'>Batal</button></td>" +
          "</tr>";
        }).join("");
        tb.querySelectorAll("button[data-cancel-ord]").forEach((btn) => {
          btn.addEventListener("click", () => {
            window.ChaseEngine.cancelPendingOrder(Number(btn.getAttribute("data-cancel-ord")), { logMsg, toast, renderAll });
          });
        });
      }


      const PNL_RANGE_META = {
        daily: { label: "DAILY", ms: 24 * 3600 * 1000, desc: "Trade 24 jam terakhir (hari ini)." },
        "7d":  { label: "7 DAYS", ms: 7 * 24 * 3600 * 1000, desc: "Rekap trade 7 hari terakhir." },
        "1m":  { label: "1 MONTH", ms: 30 * 24 * 3600 * 1000, desc: "Rekap trade 30 hari terakhir." },
        "90d": { label: "90 DAYS", ms: 90 * 24 * 3600 * 1000, desc: "Rekap trade 90 hari terakhir." },
        "180d":{ label: "180 DAYS", ms: 180 * 24 * 3600 * 1000, desc: "Rekap trade 180 hari terakhir." },
        "1y":  { label: "1 YEAR", ms: 365 * 24 * 3600 * 1000, desc: "Rekap trade 1 tahun terakhir." },
        all:   { label: "ALL TIME", ms: Infinity, desc: "Seluruh riwayat trade yang tersimpan." }
      };

      function switchPage(page) {
        const valid = ["home", "pnl", "api"];
        const target = valid.includes(page) ? page : "home";
        state.activePage = target;
        document.querySelectorAll(".page-btn[data-page]").forEach((btn) => {
          btn.classList.toggle("active", btn.getAttribute("data-page") === target);
        });
        valid.forEach((p) => {
          const el = $("page-" + p);
          if (el) el.classList.toggle("active", p === target);
        });
        if (target === "pnl") {
          renderPnL();
        } else if (target === "home") {
          drawChart();
        }
      }

      function getFilteredPnLHistory(rangeKey) {
        const meta = PNL_RANGE_META[rangeKey] || PNL_RANGE_META.daily;
        const now = Date.now();
        const cutoff = meta.ms === Infinity ? 0 : now - meta.ms;
        return state.history.filter((h) => {
          if (meta.ms === Infinity) return true;
          const ts = typeof h.ts === "number" ? h.ts : now;
          return ts >= cutoff;
        });
      }

      function drawPnLChart(rows) {
        const canvas = $("pnl-canvas");
        if (!canvas) return;
        const rect = canvas.parentElement.getBoundingClientRect();
        const w = Math.max(300, Math.floor(rect.width || 600));
        const h = Math.max(180, Math.floor(rect.height || 260));
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        ctx.clearRect(0, 0, w, h);

        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, w, h);

        const chrono = rows.slice().reverse();
        const pts = [0];
        let acc = 0;
        chrono.forEach((r) => {
          acc += Number(r.netIDR || 0);
          pts.push(acc);
        });

        const padL = 68, padR = 16, padT = 18, padB = 24;
        const cw = w - padL - padR;
        const ch = h - padT - padB;
        let minV = Math.min(...pts, 0);
        let maxV = Math.max(...pts, 0);
        if (minV === maxV) { minV -= 10000; maxV += 10000; }
        const span = maxV - minV;

        const yOf = (v) => padT + ((maxV - v) / span) * ch;
        const xOf = (i) => padL + (pts.length <= 1 ? cw / 2 : (i / (pts.length - 1)) * cw);

        // Grid
        ctx.strokeStyle = "#eef1f5";
        ctx.lineWidth = 1;
        ctx.font = "10px ui-monospace, Menlo, monospace";
        ctx.fillStyle = "#747d8c";
        ctx.textAlign = "right";
        for (let g = 0; g <= 4; g++) {
          const val = minV + (span * g) / 4;
          const y = yOf(val);
          ctx.beginPath();
          ctx.moveTo(padL, y);
          ctx.lineTo(w - padR, y);
          ctx.stroke();
          ctx.fillText(Math.round(val).toLocaleString("id-ID"), padL - 6, y + 3);
        }

        // Zero line
        const y0 = yOf(0);
        ctx.strokeStyle = "#cbd5e1";
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(padL, y0);
        ctx.lineTo(w - padR, y0);
        ctx.stroke();
        ctx.setLineDash([]);

        if (pts.length < 2) {
          ctx.fillStyle = "#747d8c";
          ctx.textAlign = "center";
          ctx.font = "12px system-ui, sans-serif";
          ctx.fillText("Belum ada trade pada periode ini", w / 2, h / 2);
          return;
        }

        const isUp = acc >= 0;
        const strokeCol = isUp ? "#2ed573" : "#ff4757";
        ctx.beginPath();
        pts.forEach((v, i) => {
          const x = xOf(i), y = yOf(v);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        });
        ctx.strokeStyle = strokeCol;
        ctx.lineWidth = 2.2;
        ctx.stroke();

        // Fill under curve
        ctx.lineTo(xOf(pts.length - 1), y0);
        ctx.lineTo(xOf(0), y0);
        ctx.closePath();
        ctx.fillStyle = isUp ? "rgba(46, 213, 115, 0.14)" : "rgba(255, 71, 87, 0.14)";
        ctx.fill();
      }

      function renderPnL() {
        const rangeKey = state.pnlRange || "daily";
        const meta = PNL_RANGE_META[rangeKey] || PNL_RANGE_META.daily;
        const rows = getFilteredPnLHistory(rangeKey);

        if ($("pnl-range-badge")) $("pnl-range-badge").textContent = meta.label;
        if ($("pnl-sub")) $("pnl-sub").textContent = meta.desc;
        if ($("pnl-table-cnt")) $("pnl-table-cnt").textContent = rows.length + " baris";

        let netIDR = 0, feeIDR = 0, wins = 0, losses = 0, grossWin = 0, grossLoss = 0, roeSum = 0;
        let best = rows.length ? Number(rows[0].netIDR || 0) : 0;
        let worst = rows.length ? Number(rows[0].netIDR || 0) : 0;

        rows.forEach((r) => {
          const n = Number(r.netIDR || 0);
          netIDR += n;
          feeIDR += Number(r.feeIDR || 0);
          roeSum += Number(r.roePct || 0);
          if (n >= 0) { wins += 1; grossWin += n; }
          else { losses += 1; grossLoss += Math.abs(n); }
          if (n > best) best = n;
          if (n < worst) worst = n;
        });

        const wr = rows.length ? (wins / rows.length) * 100 : 0;
        const avgRoe = rows.length ? roeSum / rows.length : 0;
        const pf = grossLoss > 0 ? (grossWin / grossLoss).toFixed(2) : (grossWin > 0 ? "∞" : "-");
        const rate = state.usdIdrRate || 18403;

        if ($("pnl-net-idr")) {
          $("pnl-net-idr").textContent = fmtIDR(netIDR);
          $("pnl-net-idr").className = "kpi-val num " + (netIDR >= 0 ? "text-emerald" : "text-rose");
        }
        if ($("pnl-net-usd")) $("pnl-net-usd").textContent = "≈ $" + (netIDR / rate).toFixed(2);
        if ($("pnl-roi-avg")) $("pnl-roi-avg").textContent = "Avg ROE " + (avgRoe >= 0 ? "+" : "") + avgRoe.toFixed(2) + "%";
        if ($("pnl-win-loss")) $("pnl-win-loss").textContent = wins + "W / " + losses + "L";
        if ($("pnl-wr")) $("pnl-wr").textContent = wr.toFixed(1) + "%";
        if ($("pnl-trade-cnt")) $("pnl-trade-cnt").textContent = rows.length + " trade";
        if ($("pnl-pf")) $("pnl-pf").textContent = "PF " + pf;
        if ($("pnl-fee-idr")) $("pnl-fee-idr").textContent = fmtIDR(feeIDR);
        if ($("pnl-fee-usd")) $("pnl-fee-usd").textContent = "≈ $" + (feeIDR / rate).toFixed(2);
        if ($("pnl-best-idr")) $("pnl-best-idr").textContent = fmtIDR(best);
        if ($("pnl-worst-idr")) $("pnl-worst-idr").textContent = fmtIDR(worst);
        if ($("pnl-chart-note")) {
          $("pnl-chart-note").textContent = rows.length
            ? rows.length + " trade • Kumulatif " + fmtIDR(netIDR)
            : "Menunggu data trade selesai...";
        }

        const tb = $("pnl-tbody");
        if (tb) {
          if (!rows.length) {
            tb.innerHTML = '<tr><td colspan="8" style="text-align:center;color:var(--text-muted);">Belum ada trade pada periode ' + meta.label + '.</td></tr>';
          } else {
            tb.innerHTML = rows.map((h) => {
              const dt = h.ts ? new Date(h.ts).toLocaleString("id-ID", { hour12: false }) : h.time;
              const cls = Number(h.netIDR || 0) >= 0 ? "text-emerald" : "text-rose";
              const sideCls = h.side === "LONG" ? "text-sky" : "text-rose";
              return (
                "<tr>" +
                  '<td class="num">' + dt + "</td>" +
                  '<td><strong>' + h.pair + '</strong> <span class="' + sideCls + '">' + h.side + "</span></td>" +
                  '<td class="r num">' + h.lev + "x</td>" +
                  '<td class="r num">' + Number(h.entry).toFixed(4) + " → " + Number(h.exit).toFixed(4) + "</td>" +
                  '<td class="r num">' + fmtIDR(h.feeIDR || 0) + "</td>" +
                  '<td class="r num ' + cls + '">' + (Number(h.roePct || 0) >= 0 ? "+" : "") + Number(h.roePct || 0).toFixed(2) + "%</td>" +
                  '<td class="r num ' + cls + '">' + fmtIDR(h.netIDR || 0) + "</td>" +
                  "<td>" + (h.reason || "Manual") + "</td>" +
                "</tr>"
              );
            }).join("");
          }
        }

        document.querySelectorAll(".pnl-tf-btn[data-range]").forEach((b) => {
          b.classList.toggle("active", b.getAttribute("data-range") === rangeKey);
        });
        drawPnLChart(rows);
      }

      function renderAll() {
        renderTickers();
        renderPendingOrders();
        renderExchanges();
        renderKPIs();
        renderPositions();
        renderHistory();
        if (typeof renderPnL === 'function') renderPnL();
        renderSignals();
        updatePythonScript();
        drawChart();
        saveSession();
      }

      function bindEvents() {
        document.querySelectorAll(".ticker-btn").forEach((b) => {
          b.addEventListener("click", () => {
            state.activePair = b.getAttribute("data-pair");
            renderAll();
          });
        });

        document.querySelectorAll(".tf-btn[data-tf]").forEach((b) => {
          b.addEventListener("click", () => {
            state.timeframe = b.getAttribute("data-tf");
            document.querySelectorAll(".tf-btn[data-tf]").forEach((x) => x.classList.toggle("active", x === b));
            renderAll();
          });
        });

        document.querySelectorAll(".tab-btn").forEach((b) => {
          b.addEventListener("click", () => {
            const tab = b.getAttribute("data-tab");
            document.querySelectorAll(".tab-btn").forEach((x) => x.classList.toggle("active", x === b));
            document.querySelectorAll(".tab-pane").forEach((p) => p.classList.toggle("active", p.id === "pane-" + tab));
          });
        });

        document.querySelectorAll(".tf-btn[data-log]").forEach((b) => {
          b.addEventListener("click", () => {
            state.logFilter = b.getAttribute("data-log");
            document.querySelectorAll(".tf-btn[data-log]").forEach((x) => x.classList.toggle("active", x === b));
            renderLogs();
          });
        });

        function syncCapControls() {
          if ($("chk-cap-unlimited")) $("chk-cap-unlimited").checked = Boolean(state.capUnlimited);
          if ($("inp-cap-num")) {
            $("inp-cap-num").disabled = Boolean(state.capUnlimited);
            $("inp-cap-num").value = state.capUnlimited ? "" : String(state.initialEquityIDR);
          }
          if ($("inp-cap")) {
            $("inp-cap").disabled = Boolean(state.capUnlimited);
            $("inp-cap").value = String(Math.min(50000000, Math.max(0, state.initialEquityIDR)));
          }
          document.querySelectorAll(".preset-btn").forEach((x) => {
            const v = x.getAttribute("data-cap");
            const active = state.capUnlimited ? (v === "UNLIMITED") : (v !== "UNLIMITED" && Number(v) === state.initialEquityIDR);
            x.classList.toggle("active", active);
          });
        }

        document.querySelectorAll(".preset-btn").forEach((b) => {
          b.addEventListener("click", () => {
            const v = b.getAttribute("data-cap");
            if (v === "UNLIMITED") {
              state.capUnlimited = true;
            } else {
              state.capUnlimited = false;
              state.initialEquityIDR = Math.max(0, Number(v) || 0);
            }
            syncCapControls();
            renderAll();
          });
        });

        if ($("chk-cap-unlimited")) {
          $("chk-cap-unlimited").addEventListener("change", (e) => {
            state.capUnlimited = Boolean(e.target.checked);
            syncCapControls();
            renderAll();
          });
        }

        if ($("inp-cap-num")) {
          $("inp-cap-num").addEventListener("input", (e) => {
            const raw = String(e.target.value || "").trim();
            if (raw === "") {
              state.capUnlimited = true;
            } else {
              state.capUnlimited = false;
              state.initialEquityIDR = Math.max(0, Number(raw) || 0);
            }
            syncCapControls();
            renderAll();
          });
        }

        $("inp-cap").addEventListener("input", (e) => {
          state.capUnlimited = false;
          state.initialEquityIDR = Math.max(0, Number(e.target.value) || 0);
          syncCapControls();
          renderAll();
        });
        $("inp-rate").addEventListener("input", (e) => {
          state.usdIdrRate = Math.max(1000, Number(e.target.value) || 18403);
          state.fxSource = "MANUAL";
          renderAll();
        });
        $("inp-max-pos").addEventListener("change", (e) => {
          state.maxPositions = Number(e.target.value) || 2;
          renderAll();
        });
        $("inp-lev").addEventListener("input", (e) => {
          state.leverage = Number(e.target.value) || 5;
          renderAll();
        });
        $("inp-mode").addEventListener("change", (e) => {
          state.marginMode = e.target.value === "Cross" ? "Cross" : "Isolated";
          logMsg("GUARD", "Margin Mode diubah ke " + state.marginMode + ".");
          toast("Margin Mode: " + state.marginMode, "ok");
        });
        $("inp-tp-pct").addEventListener("input", (e) => {
          state.tpPct = Math.max(0.1, Number(e.target.value) || 4.0);
          updatePythonScript();
        });
        $("inp-sl-pct").addEventListener("input", (e) => {
          state.slPct = Math.max(0.1, Number(e.target.value) || 2.0);
          updatePythonScript();
        });
        $("inp-margin-usd").addEventListener("input", renderAll);

        $("btn-mode-toggle").addEventListener("click", () => {
          state.feedMode = state.feedMode === "LIVE" ? "SIM" : "LIVE";
          if (state.feedMode === "LIVE") {
            logMsg("API", "Beralih ke mode LIVE FEED (Gate.io WS + REST).");
            connectGateWebSocket();
            syncLivePrices(false);
          fetchMultiSourceSignals(false);
          } else {
            disconnectGateWebSocket();
            updateWsBadge("SIMULATION MODE", "amber");
            logMsg("API", "Beralih ke mode SIMULASI (harga acak).");
          }
          renderKPIs();
        });

        if ($("btn-sync-ex")) {
          $("btn-sync-ex").addEventListener("click", () => { syncAllExchangesFutures(true); syncDeepFuturesIntel(false); });
        }
        if ($("btn-sync-deep")) {
          $("btn-sync-deep").addEventListener("click", () => syncDeepFuturesIntel(true));
        }
        $("btn-sync-live").addEventListener("click", () => {
          if (state.feedMode === "LIVE" && !state.wsConnected) connectGateWebSocket();
          syncLivePrices(true);
        });

        $("btn-toggle-bot").addEventListener("click", () => {
          if (state.dmlLocked) {
            toast("Terkunci Daily Max Loss. Klik Reset / Unlock.", "err");
            return;
          }
          state.running = !state.running;
          logMsg("GUARD", state.running ? "Auto-Trade dimulai (" + state.feedMode + ")." : "Auto-Trade dihentikan.");
          if (state.running) runAutoTradeCycle();
          renderAll();
        });

        $("btn-reset").addEventListener("click", () => {
          state.running = false;
          state.dmlLocked = false;
          state.dmlWarned = false;
          state.positions = [];
          state.history = [];
          state.realizedNetIDR = 0;
          state.totalFeesIDR = 0;
          state.totalTrades = 0;
          state.wins = 0;
          if ($("inp-api-key")) $("inp-api-key").value = "";
          if ($("inp-api-secret")) $("inp-api-secret").value = "";
          if ($("api-status")) {
            $("api-status").textContent = "BELUM TES";
            $("api-status").className = "pill num";
          }
          try { localStorage.removeItem(STORAGE_KEY); } catch (_) {}
          logMsg("GUARD", "Reset & unlock selesai.");
          toast("Reset & unlock selesai.", "ok");
          renderAll();
        });

        $("btn-test-long").addEventListener("click", () => openPosition("HYPE_USDT", "LONG", state.leverage));
        $("btn-test-short").addEventListener("click", () => openPosition("HYPE_USDT", "SHORT", state.leverage));
        $("btn-exec-active").addEventListener("click", () => openPosition(state.activePair, "LONG", state.leverage));
        $("btn-exec-active-short").addEventListener("click", () => openPosition(state.activePair, "SHORT", state.leverage));
        $("btn-sync-tpsl-signals").addEventListener("click", () => {
          state.signals = state.signals.map((s) => {
            const spec = PAIRS[s.pair] || PAIRS.HYPE_USDT;
            const auto = computeTPSL(s.entry || spec.price, s.side, state.tpPct, state.slPct, spec.dec);
            return Object.assign({}, s, { tp: auto.tp, sl: auto.sl });
          });
          $("sig-textarea").value = JSON.stringify(state.signals, null, 2);
          renderSignals();
          logMsg("ORDER", "TP/SL default (" + state.tpPct + "% / " + state.slPct + "%) diterapkan ke antrean sinyal.");
          toast("TP/SL sinyal diperbarui.", "ok");
        });
        $("btn-close-all").addEventListener("click", () => closeAllPositions("Darurat"));

        if ($("inp-proxy-url") && window.GateClient) {
          $("inp-proxy-url").value = window.GateClient.getProxyUrl();
          $("inp-proxy-url").addEventListener("change", (e) => {
            window.GateClient.setProxyUrl(e.target.value);
            toast("Proxy URL disimpan.", "ok");
          });
        }
        $("btn-test-api").addEventListener("click", async () => {
          if (!window.GateClient) return;
          try {
            const h = await window.GateClient.checkHealth();
            logMsg("API", "Proxy OK (" + (h.base || "Gate.io") + "). Mengecek akun futures...");
            const acc = await window.GateClient.getAccount();
            const avail = acc && acc.available != null ? Number(acc.available).toFixed(2) : "OK";
            $("api-status").textContent = "GATE LIVE ($" + avail + ")";
            $("api-status").className = "pill emerald num";
            logMsg("API", "Gate.com Futures Account OK. Available USDT: $" + avail);
            toast("Koneksi Gate.com berhasil ($" + avail + ").", "ok");
          } catch (err) {
            try {
              await safeFetchJSON("https://api.gateio.ws/api/v4/futures/usdt/contracts/HYPE_USDT", 3500);
              $("api-status").textContent = "PUB OK (NO PROXY)";
              $("api-status").className = "pill amber num";
              logMsg("API", "Proxy belum jalan (" + err.message + "). Jalankan run_gate_proxy.sh / .bat.");
              toast("Endpoint publik OK, tapi proxy lokal belum aktif.", "warn");
            } catch (_) {
              $("api-status").textContent = "OFFLINE";
              $("api-status").className = "pill rose num";
              toast("Gagal terhubung ke proxy & Gate.io.", "err");
            }
          }
        });

        $("btn-sample-sig").addEventListener("click", () => { loadSampleSignals(); toast("Contoh sinyal dimuat.", "ok"); });
        $("btn-parse-sig").addEventListener("click", () => {
          try {
            state.signals = parseSignals($("sig-textarea").value);
            renderSignals();
            toast("Sinyal diparse (" + state.signals.length + ").", "ok");
          } catch (err) {
            toast("JSON/CSV tidak valid: " + err.message, "err");
          }
        });
        $("btn-gen-multi").addEventListener("click", () => fetchMultiSourceSignals(true));
        $("btn-import-qc").addEventListener("click", () => {
          const raw = String($("sig-textarea").value || "");
          const found = [];
          const regex = /(HYPE|BTC|ETH|SOL|ZEC)[_\s/-]?USDT[^\n\r]{0,120}/gi;
          let m;
          while ((m = regex.exec(raw)) !== null) {
            const pair = m[1].toUpperCase() + "_USDT";
            const line = m[0];
            const side = /SHORT|SELL|BEAR/i.test(line) ? "SHORT" : "LONG";
            const levMatch = line.match(/(\d{1,3})\s*x/i);
            const lev = levMatch ? Math.min(200, Math.max(1, Number(levMatch[1]))) : state.leverage;
            const hypeMatch = line.match(/hype[^0-9]{0,6}(\d{1,3})/i);
            const hype = hypeMatch ? Math.min(100, Number(hypeMatch[1])) : (PAIRS[pair] ? PAIRS[pair].hype : 75);
            const spec = PAIRS[pair] || PAIRS.HYPE_USDT;
            const auto = computeTPSL(spec.price, side, state.tpPct, state.slPct, spec.dec);
            found.push({ pair, hype, side, entry: spec.price, lev, tp: auto.tp, sl: auto.sl });
          }
          if (!found.length) {
            toast("Tidak ada pair HYPE/BTC/ETH/SOL/ZEC terdeteksi di teks.", "warn");
            return;
          }
          state.signals = found;
          $("sig-textarea").value = JSON.stringify(found, null, 2);
          renderSignals();
          logMsg("API", "Ekstrak " + found.length + " sinyal dari teks Quantcept.");
          toast("Ekstrak " + found.length + " sinyal berhasil.", "ok");
        });
        $("sig-file").addEventListener("change", (e) => {
          const f = e.target && e.target.files && e.target.files[0];
          if (!f) return;
          const r = new FileReader();
          r.onload = (ev) => {
            $("sig-textarea").value = String((ev.target && ev.target.result) || "");
            try {
              state.signals = parseSignals($("sig-textarea").value);
              renderSignals();
              toast("File dimuat.", "ok");
            } catch (err) {
              toast("Gagal parse file.", "err");
            }
          };
          r.readAsText(f);
        });
        $("chk-hype-only").addEventListener("change", (e) => {
          state.hypeOnly = Boolean(e.target.checked);
          renderSignals();
        });
        $("btn-clear-log").addEventListener("click", () => { state.logs = []; renderLogs(); });

        $("btn-copy-py").addEventListener("click", () => {
          const txt = $("python-code").textContent || "";
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(txt).catch(() => {});
          }
          const ta = document.createElement("textarea");
          ta.value = txt;
          document.body.appendChild(ta); ta.select();
          try { document.execCommand("copy"); } catch (_) {}
          document.body.removeChild(ta);
          toast("Kode Python disalin.", "ok");
        });
        $("btn-dl-py").addEventListener("click", () => {
          const blob = new Blob([$("python-code").textContent || ""], { type: "text/x-python;charset=utf-8" });
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url; a.download = "gateio_quantcept_hype_bot.py";
          document.body.appendChild(a); a.click(); document.body.removeChild(a);
          setTimeout(() => URL.revokeObjectURL(url), 1000);
          toast("Mengunduh .PY", "ok");
        });

        const canvas = $("price-canvas");
        const tt = $("chart-tooltip");
        canvas.addEventListener("mousemove", (e) => {
          const rect = canvas.getBoundingClientRect();
          const x = e.clientX - rect.left;
          const arr = state.series[state.activePair] || [];
          if (!arr.length) return;
          const idx = Math.min(arr.length - 1, Math.max(0, Math.round((x / rect.width) * (arr.length - 1))));
          const val = arr[idx];
          tt.style.display = "block";
          tt.style.left = Math.min(rect.width - 140, Math.max(8, x + 12)) + "px";
          tt.style.top = Math.max(8, e.clientY - rect.top - 30) + "px";
          tt.textContent = fmtUSD(val, PAIRS[state.activePair].dec) + " (" + fmtIDR(val * state.usdIdrRate) + ")";
        });
        canvas.addEventListener("mouseleave", () => {
          tt.style.display = "none";
        });

        
        function syncChaseConfigFromUI() {
          state.chase.enabled = Boolean($("chk-chase-enabled")?.checked);
          state.chase.offsetPct = Math.max(0.01, Number($("inp-chase-offset")?.value) || 0.08);
          state.chase.maxDistPct = Math.max(0.05, Number($("inp-chase-max-dist")?.value) || 0.60);
          state.chase.intervalMs = Math.max(250, Number($("inp-chase-interval")?.value) || 1200);
          state.chase.maxSteps = Math.max(1, Number($("inp-chase-max-step")?.value) || 12);
          state.chase.postOnly = Boolean($("chk-chase-postonly")?.checked);
        }
        ["chk-chase-enabled","inp-chase-offset","inp-chase-max-dist","inp-chase-interval","inp-chase-max-step","chk-chase-postonly"].forEach((id) => {
          const el = $(id);
          if (el) el.addEventListener("change", syncChaseConfigFromUI);
          if (el && el.type === "number") el.addEventListener("input", syncChaseConfigFromUI);
        });
        if ($("btn-place-chase")) {
          $("btn-place-chase").addEventListener("click", async () => {
            syncChaseConfigFromUI();
            const ord = window.ChaseEngine.createLimitChaseOrder(state.activePair, "LONG", { lev: state.leverage }, {
              getMarginUSD, computeTPSL, logMsg, toast, renderAll
            });
            if (ord && $("chk-gate-live-exec")?.checked && window.GateClient) {
              try {
                await window.GateClient.setLeverage(ord.pair, ord.leverage);
                const contracts = Math.max(1, Math.round(ord.notionalUSD / Math.max(PAIRS[ord.pair].price, 0.0001)));
                const tif = state.chase.postOnly ? "poc" : "gtc";
                const res = await window.GateClient.placeOrder({
                  contract: ord.pair,
                  size: contracts,
                  price: String(ord.limitPrice),
                  tif,
                  text: "t-byjati-chase"
                });
                ord.exchangeOrderId = res && res.id ? String(res.id) : "";
                logMsg("ORDER", "GATE LIVE LIMIT #" + (ord.exchangeOrderId || "OK") + " " + ord.pair + " @ " + ord.limitPrice);
                toast("Order limit terkirim ke Gate.com!", "ok");
              } catch (err) {
                logMsg("API", "Gagal kirim order ke Gate.com: " + err.message);
                toast("Gate.com order gagal: " + err.message, "err");
              }
            }
          });
        }
        if ($("btn-cancel-all-orders")) {
          $("btn-cancel-all-orders").addEventListener("click", () => {
            window.ChaseEngine.cancelAllPendingOrders({ logMsg, toast, renderAll });
          });
        }

        window.addEventListener("resize", () => { drawChart(); if (state.activePage === "pnl" && typeof renderPnL === "function") renderPnL(); });
      }

      window.addEventListener("DOMContentLoaded", () => {
        try {
          initSeries();
          bindEvents();
          if (!loadSession()) {
            loadSampleSignals();
          } else {
            document.querySelectorAll(".preset-btn").forEach((x) => {
              x.classList.toggle("active", Number(x.getAttribute("data-cap")) === state.initialEquityIDR);
            });
          }
          if (typeof syncCapControls === 'function') syncCapControls();
          if (typeof switchPage === 'function') switchPage(state.activePage || "home");
          logMsg("GUARD", "Terminal v4.14 aktif. Modal 0–Unlimited, TP/SL editable, DML -Rp 100.000.");
          renderAll();

          connectGateWebSocket();
          syncLivePrices(false);
          syncAllExchangesFutures(false);
          syncDeepFuturesIntel(false);
          setInterval(() => { if (state.feedMode === 'LIVE') { syncAllExchangesFutures(false); syncDeepFuturesIntel(false); } }, 15000);

          setInterval(() => {
            if (state.feedMode === "SIM" && state.running) {
              tickSimulation();
            }
          }, 1500);

          setInterval(() => {
            if (state.feedMode === "LIVE" && !state.wsConnected) {
              syncLivePrices(false);
            }
          }, 5000);
        } catch (err) {
          showError(err && err.message ? err.message : String(err));
        }
      });
