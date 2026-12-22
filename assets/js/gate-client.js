(function (global) {
  "use strict";

  const DEFAULT_PROXY_URL = "http://127.0.0.1:8787";

  function getProxyUrl() {
    const inp = document.getElementById("inp-proxy-url");
    const val = (inp && inp.value ? inp.value : localStorage.getItem("by_jati_proxy_url") || DEFAULT_PROXY_URL).trim();
    return val.replace(/\/+$/, "");
  }

  function setProxyUrl(url) {
    const clean = String(url || DEFAULT_PROXY_URL).trim().replace(/\/+$/, "");
    try { localStorage.setItem("by_jati_proxy_url", clean); } catch (_) {}
    return clean;
  }

  function buildAuthHeaders() {
    const key = (document.getElementById("inp-api-key")?.value || "").trim();
    const secret = (document.getElementById("inp-api-secret")?.value || "").trim();
    const headers = { "Content-Type": "application/json" };
    if (key) headers["X-Gate-Key"] = key;
    if (secret) headers["X-Gate-Secret"] = secret;
    return headers;
  }

  async function request(path, opts) {
    const base = getProxyUrl();
    const cfg = Object.assign({ method: "GET" }, opts || {});
    cfg.headers = Object.assign({}, buildAuthHeaders(), cfg.headers || {});
    const res = await fetch(base + path, cfg);
    const txt = await res.text();
    let data = null;
    try { data = txt ? JSON.parse(txt) : null; } catch (_) { data = txt; }
    if (!res.ok) {
      const detail = data && data.detail ? data.detail : txt || ("HTTP " + res.status);
      throw new Error(detail);
    }
    return data;
  }

  async function checkHealth() {
    return request("/health", { method: "GET", headers: {} });
  }

  async function getAccount() {
    return request("/api/gate/account");
  }

  async function getPositions() {
    return request("/api/gate/positions");
  }

  async function setLeverage(contract, leverage) {
    return request("/api/gate/leverage", {
      method: "POST",
      body: JSON.stringify({ contract, leverage: Number(leverage) })
    });
  }

  async function placeOrder(payload) {
    return request("/api/gate/order", {
      method: "POST",
      body: JSON.stringify(payload)
    });
  }

  async function amendOrder(orderId, payload) {
    return request("/api/gate/order", {
      method: "PATCH",
      body: JSON.stringify(Object.assign({ order_id: String(orderId) }, payload || {}))
    });
  }

  async function cancelOrder(orderId) {
    return request("/api/gate/order/" + encodeURIComponent(String(orderId)), { method: "DELETE" });
  }

  global.GateClient = {
    DEFAULT_PROXY_URL,
    getProxyUrl,
    setProxyUrl,
    checkHealth,
    getAccount,
    getPositions,
    setLeverage,
    placeOrder,
    amendOrder,
    cancelOrder
  };
})(window);
