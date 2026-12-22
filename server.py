import hashlib
import hmac
import json
import os
import time
from typing import Any, Dict, Optional
from urllib.parse import urlencode

import httpx
from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

GATE_BASE = "https://api.gateio.ws"
PREFIX = "/api/v4"

app = FastAPI(title="By Jati Gate.io Signed Proxy", version="1.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


def _sha512_hex(payload: str) -> str:
    return hashlib.sha512(payload.encode("utf-8")).hexdigest()


def _sign_gate(method: str, path: str, query_string: str, body_str: str, key: str, secret: str) -> Dict[str, str]:
    ts = str(int(time.time()))
    hashed_payload = _sha512_hex(body_str)
    signing_str = f"{method.upper()}\n{path}\n{query_string}\n{hashed_payload}\n{ts}"
    sig = hmac.new(secret.encode("utf-8"), signing_str.encode("utf-8"), hashlib.sha512).hexdigest()
    return {
        "KEY": key,
        "Timestamp": ts,
        "SIGN": sig,
        "Content-Type": "application/json",
        "Accept": "application/json",
    }


async def _gate_request(
    method: str,
    path: str,
    params: Optional[Dict[str, Any]] = None,
    body_obj: Optional[Dict[str, Any]] = None,
    api_key: Optional[str] = None,
    api_secret: Optional[str] = None,
) -> Any:
    key = (api_key or os.getenv("GATEIO_API_KEY", "")).strip()
    secret = (api_secret or os.getenv("GATEIO_API_SECRET", "")).strip()
    if not key or not secret:
        raise HTTPException(status_code=400, detail="GATEIO_API_KEY / GATEIO_API_SECRET belum diisi.")

    clean_params = {k: v for k, v in (params or {}).items() if v is not None}
    query_string = urlencode(clean_params)
    body_str = json.dumps(body_obj, separators=(",", ":")) if body_obj is not None else ""

    headers = _sign_gate(method, path, query_string, body_str, key, secret)
    url = f"{GATE_BASE}{path}"
    if query_string:
        url = f"{url}?{query_string}"

    async with httpx.AsyncClient(timeout=15.0) as client:
        resp = await client.request(method.upper(), url, headers=headers, content=body_str if body_str else None)
    if resp.status_code >= 400:
        raise HTTPException(status_code=resp.status_code, detail=resp.text)
    return resp.json()


class LeverageReq(BaseModel):
    contract: str
    leverage: int
    cross_leverage_limit: Optional[int] = None


class OrderReq(BaseModel):
    contract: str
    size: int
    price: str
    tif: str = "gtc"
    text: str = "t-byjati-chase"
    reduce_only: bool = False


class AmendOrderReq(BaseModel):
    order_id: str
    price: Optional[str] = None
    size: Optional[int] = None


@app.get("/health")
async def health():
    return {"ok": True, "service": "by-jati-gate-proxy", "base": GATE_BASE}


@app.get("/api/gate/account")
async def get_account(
    x_gate_key: Optional[str] = Header(default=None),
    x_gate_secret: Optional[str] = Header(default=None),
):
    return await _gate_request("GET", f"{PREFIX}/futures/usdt/accounts", api_key=x_gate_key, api_secret=x_gate_secret)


@app.get("/api/gate/positions")
async def get_positions(
    x_gate_key: Optional[str] = Header(default=None),
    x_gate_secret: Optional[str] = Header(default=None),
):
    return await _gate_request("GET", f"{PREFIX}/futures/usdt/positions", api_key=x_gate_key, api_secret=x_gate_secret)


@app.get("/api/gate/orders")
async def get_orders(
    contract: Optional[str] = None,
    status: str = "open",
    x_gate_key: Optional[str] = Header(default=None),
    x_gate_secret: Optional[str] = Header(default=None),
):
    return await _gate_request(
        "GET",
        f"{PREFIX}/futures/usdt/orders",
        params={"contract": contract, "status": status},
        api_key=x_gate_key,
        api_secret=x_gate_secret,
    )


@app.post("/api/gate/leverage")
async def set_leverage(
    req: LeverageReq,
    request: Request,
    x_gate_key: Optional[str] = Header(default=None),
    x_gate_secret: Optional[str] = Header(default=None),
):
    _ = request
    params = {"leverage": req.leverage}
    if req.cross_leverage_limit is not None:
        params["cross_leverage_limit"] = req.cross_leverage_limit
    return await _gate_request(
        "POST",
        f"{PREFIX}/futures/usdt/positions/{req.contract}/leverage",
        params=params,
        api_key=x_gate_key,
        api_secret=x_gate_secret,
    )


@app.post("/api/gate/order")
async def place_order(
    req: OrderReq,
    x_gate_key: Optional[str] = Header(default=None),
    x_gate_secret: Optional[str] = Header(default=None),
):
    body = {
        "contract": req.contract,
        "size": req.size,
        "price": str(req.price),
        "tif": req.tif,
        "text": req.text,
        "reduce_only": req.reduce_only,
    }
    return await _gate_request("POST", f"{PREFIX}/futures/usdt/orders", body_obj=body, api_key=x_gate_key, api_secret=x_gate_secret)


@app.patch("/api/gate/order")
async def amend_order(
    req: AmendOrderReq,
    x_gate_key: Optional[str] = Header(default=None),
    x_gate_secret: Optional[str] = Header(default=None),
):
    body: Dict[str, Any] = {}
    if req.price is not None:
        body["price"] = str(req.price)
    if req.size is not None:
        body["size"] = req.size
    return await _gate_request(
        "PATCH",
        f"{PREFIX}/futures/usdt/orders/{req.order_id}",
        body_obj=body,
        api_key=x_gate_key,
        api_secret=x_gate_secret,
    )


@app.delete("/api/gate/order/{order_id}")
async def cancel_order(
    order_id: str,
    x_gate_key: Optional[str] = Header(default=None),
    x_gate_secret: Optional[str] = Header(default=None),
):
    return await _gate_request("DELETE", f"{PREFIX}/futures/usdt/orders/{order_id}", api_key=x_gate_key, api_secret=x_gate_secret)


if os.path.isdir("assets"):
    app.mount("/assets", StaticFiles(directory="assets"), name="assets")


@app.get("/")
async def root():
    if os.path.isfile("index.html"):
        return FileResponse("index.html")
    return {"ok": True, "message": "index.html not found"}
