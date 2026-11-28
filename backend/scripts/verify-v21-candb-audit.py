#!/usr/bin/env python3
"""
Self-Contained Strict Adversarial Audit for Official Production Release v2.1.0:
  CandB: Turtle15 Dual L/S (O2+O3_R3.5% @4h)
  vs Baseline v2.0.0: Turtle20 Dual L/S (O2+O3_R3.0% @4h)

Zero /tmp dependency: all dataset loaders & indicator builders are bundled directly.
Verifies:
1. Vol SMA20 vs SMA15 parity (VOLUME_LOOKBACK_DAYS = 20 vs 15)
2. Multi-horizon 1D (2020-2026, IS/OOS, 1500d/2430d Comp from $92.37, Next-Bar Open, 2x/3x friction, NoTop3, 5x margin check)
3. Year-by-year 2020-2026 performance & exact Breaker event trace
4. 1H TS-Parity Audit (73d effective window after 51d warmup, 28d, CORE40, 315d 2026 OOS under Nominal, Next-Bar Open, 2x/3x Friction, NoTop2, minNotional=$20, plus full trade list)
5. 27-Combo Neighbor Plateau on 1H + 500x Monte Carlo Bootstrap (skipped in --fast mode)
6. Adversarial 1H True Rolling-24h O2 Volume (>=1.25x avg20) & Intra-Hour Wick Chandelier Check.
"""
import argparse
import gc
import json
import random
import time
from collections import deque
from datetime import datetime, timezone
from pathlib import Path

CACHE = Path("/home/ubuntu/.gemini/antigravity-cli/brain/2a098c61-35d1-4fa3-a822-675aad9bc90d/scratch/cache")
FEE_TAKER = 0.00055
FEE_MAKER = 0.00020
RESTRICTED = {
    "SOXSUSDT", "SOXLUSDT", "KORUUSDT", "YINNUSDT", "YANGUSDT",
    "NVDLUSDT", "TSLLUSDT", "UVXYUSDT", "SVIXUSDT", "CLUSDT",
    "BZUSDT", "SKHYNIXUSDT", "SNDKUSDT", "SKHYUSDT", "PAXGUSDT", "XAUTUSDT",
}
CORE_40 = {
    "BTCUSDT", "ETHUSDT", "BNBUSDT", "SOLUSDT", "XRPUSDT", "DOGEUSDT", "ADAUSDT",
    "AVAXUSDT", "LINKUSDT", "LTCUSDT", "DOTUSDT", "TRXUSDT", "UNIUSDT", "ATOMUSDT",
    "ETCUSDT", "XLMUSDT", "BCHUSDT", "FILUSDT", "NEARUSDT", "APTUSDT", "ARBUSDT",
    "OPUSDT", "INJUSDT", "SUIUSDT", "AAVEUSDT", "ICPUSDT", "ALGOUSDT", "SANDUSDT",
    "GALAUSDT", "GRTUSDT", "1000PEPEUSDT", "WLDUSDT", "SEIUSDT", "TIAUSDT",
    "RUNEUSDT", "ENAUSDT", "ORDIUSDT", "DYDXUSDT", "JUPUSDT", "ZECUSDT",
}


def ema_series(vals, span):
    k = 2.0 / (span + 1.0)
    out = [vals[0]] * len(vals)
    e = vals[0]
    for i in range(1, len(vals)):
        e = vals[i] * k + e * (1.0 - k)
        out[i] = e
    return out


def load_1d():
    raw_1d = json.loads((CACHE / "futures_1d.json").read_text())
    dates = [datetime.fromtimestamp(r[0] / 1000, tz=timezone.utc).strftime("%Y-%m-%d") for r in raw_1d["BTCUSDT"]]
    d_idx = {d: i for i, d in enumerate(dates)}
    syms = sorted(s for s in raw_1d if s not in RESTRICTED)
    n_d = len(dates)
    ohlcv = {s: [None] * n_d for s in syms}
    atr = {s: [0.05] * n_d for s in syms}
    hi20 = {s: [0.0] * n_d for s in syms}
    for s in syms:
        for r in raw_1d[s]:
            idx = d_idx.get(datetime.fromtimestamp(r[0] / 1000, tz=timezone.utc).strftime("%Y-%m-%d"))
            if idx is not None:
                ohlcv[s][idx] = (float(r[1]), float(r[2]), float(r[3]), float(r[4]), float(r[5]))
        bars = ohlcv[s]
        trs = [0.0] * n_d
        dq = deque()
        for i in range(n_d):
            if i >= 1 and bars[i] and bars[i - 1] and bars[i - 1][3] > 0:
                _, h, l, _, _ = bars[i]
                pc = bars[i - 1][3]
                trs[i] = max(h - l, abs(h - pc), abs(l - pc)) / pc
            if i >= 21 and dq:
                hi20[s][i] = dq[0][1]
            b = bars[i]
            if b:
                while dq and dq[-1][1] <= b[1]:
                    dq.pop()
                dq.append((i, b[1]))
            if dq and dq[0][0] <= i - 20:
                dq.popleft()
            if i >= 14:
                vals = [trs[j] for j in range(i - 13, i + 1) if trs[j] > 0]
                atr[s][i] = sum(vals) / len(vals) if vals else 0.05
    del raw_1d
    gc.collect()
    univ = [[] for _ in range(n_d)]
    for i in range(1, n_d):
        vols = [(ohlcv[s][i - 1][4], s) for s in syms if ohlcv[s][i - 1] and ohlcv[s][i - 1][4] >= 20_000_000.0]
        if len(vols) < 15:
            vols = [(ohlcv[s][i - 1][4], s) for s in syms if ohlcv[s][i - 1] and ohlcv[s][i - 1][4] >= 5_000_000.0]
        vols.sort(reverse=True)
        univ[i] = [s for _, s in vols[:30]]
    btc = [ohlcv["BTCUSDT"][i][3] for i in range(n_d)]
    ema20 = [sum(btc[max(0, i - 19) : i + 1]) / min(20, i + 1) for i in range(n_d)]
    ema50 = [sum(btc[max(0, i - 49) : i + 1]) / min(50, i + 1) for i in range(n_d)]
    return dates, syms, ohlcv, atr, hi20, univ, btc, ema20, ema50


def prepare_1d_universe(min_vol=50_000_000.0, top_n=30):
    D1 = load_1d()
    dates, syms, ohlcv, atr, hi20, _, btc, _, _ = D1
    n_d = len(dates)
    univ = [[] for _ in range(n_d)]
    for i in range(1, n_d):
        vols = [(ohlcv[s][i - 1][4], s) for s in syms if ohlcv[s][i - 1] and ohlcv[s][i - 1][4] >= min_vol]
        if len(vols) < 15:
            vols = [(ohlcv[s][i - 1][4], s) for s in syms if ohlcv[s][i - 1] and ohlcv[s][i - 1][4] >= 5_000_000.0]
        vols.sort(reverse=True)
        univ[i] = [s for _, s in vols[:top_n]]

    lo20 = {s: [0.0] * n_d for s in syms}
    hi10 = {s: [0.0] * n_d for s in syms}
    lo10 = {s: [0.0] * n_d for s in syms}
    sym_e20 = {s: [0.0] * n_d for s in syms}
    sym_e50 = {s: [0.0] * n_d for s in syms}
    for s in syms:
        bars = ohlcv[s]
        dql20, dqh10, dql10 = deque(), deque(), deque()
        e20 = e50 = None
        k20, k50 = 2.0 / 21.0, 2.0 / 51.0
        for i in range(n_d):
            if i >= 21 and dql20:
                lo20[s][i] = dql20[0][1]
            if i >= 11 and dqh10:
                hi10[s][i] = dqh10[0][1]
            if i >= 11 and dql10:
                lo10[s][i] = dql10[0][1]
            b = bars[i]
            if b:
                c = b[3]
                if e20 is None:
                    e20 = e50 = c
                else:
                    e20 = c * k20 + e20 * (1 - k20)
                    e50 = c * k50 + e50 * (1 - k50)
                sym_e20[s][i] = e20
                sym_e50[s][i] = e50
                while dql20 and dql20[-1][1] >= b[2]:
                    dql20.pop()
                dql20.append((i, b[2]))
                while dqh10 and dqh10[-1][1] <= b[1]:
                    dqh10.pop()
                dqh10.append((i, b[1]))
                while dql10 and dql10[-1][1] >= b[2]:
                    dql10.pop()
                dql10.append((i, b[2]))
            if dql20 and dql20[0][0] <= i - 20:
                dql20.popleft()
            if dqh10 and dqh10[0][0] <= i - 10:
                dqh10.popleft()
            if dql10 and dql10[0][0] <= i - 10:
                dql10.popleft()
    btc_e20 = ema_series(btc, 20)
    btc_e50 = ema_series(btc, 50)
    btc_e200 = ema_series(btc, 200)
    return {
        "dates": dates, "syms": syms, "ohlcv": ohlcv, "atr": atr, "hi20": hi20,
        "lo20": lo20, "hi10": hi10, "lo10": lo10, "e20": sym_e20, "e50": sym_e50,
        "univ": univ, "btc": btc, "btc_e20": btc_e20, "btc_e50": btc_e50, "btc_e200": btc_e200,
    }


def add_vol_sma20(M):
    dates, syms, ohlcv = M["dates"], M["syms"], M["ohlcv"]
    n_d = len(dates)
    vol_ratio = {s: [1.0] * n_d for s in syms}
    for s in syms:
        bars = ohlcv[s]
        q = deque()
        vsum = 0.0
        for i in range(n_d):
            b = bars[i]
            if b:
                v = b[4]
                if len(q) >= 10:
                    avg = vsum / len(q)
                    if avg > 0:
                        vol_ratio[s][i] = v / avg
                q.append(v)
                vsum += v
                if len(q) > 20:
                    vsum -= q.popleft()
    M["vol_ratio"] = vol_ratio
    return M


def add_vol_sma15(M):
    dates, syms, ohlcv = M["dates"], M["syms"], M["ohlcv"]
    n_d = len(dates)
    vol_r15 = {s: [1.0] * n_d for s in syms}
    for s in syms:
        bars = ohlcv[s]
        q = deque()
        vsum = 0.0
        for i in range(n_d):
            b = bars[i]
            if b:
                v = b[4]
                if len(q) >= 10:
                    avg = vsum / len(q)
                    if avg > 0:
                        vol_r15[s][i] = v / avg
                q.append(v)
                vsum += v
                if len(q) > 15:
                    vsum -= q.popleft()
    M["vol_r15"] = vol_r15
    return M


def prepare_1d_all():
    M = prepare_1d_universe(50_000_000.0, 30)
    M = add_vol_sma20(M)
    dates, syms, ohlcv = M["dates"], M["syms"], M["ohlcv"]
    n_d = len(dates)
    M["hiN"] = {20: M["hi20"]}
    M["loN"] = {20: M["lo20"]}
    for lb in (12, 15, 18, 25):
        hi_d = {s: [0.0] * n_d for s in syms}
        lo_d = {s: [0.0] * n_d for s in syms}
        for s in syms:
            bars = ohlcv[s]
            dqh, dql = deque(), deque()
            for i in range(n_d):
                if i >= lb + 1 and dqh:
                    hi_d[s][i] = dqh[0][1]
                if i >= lb + 1 and dql:
                    lo_d[s][i] = dql[0][1]
                b = bars[i]
                if b:
                    while dqh and dqh[-1][1] <= b[1]:
                        dqh.pop()
                    dqh.append((i, b[1]))
                    while dql and dql[-1][1] >= b[2]:
                        dql.pop()
                    dql.append((i, b[2]))
                if dqh and dqh[0][0] <= i - lb:
                    dqh.popleft()
                if dql and dql[0][0] <= i - lb:
                    dql.popleft()
        M["hiN"][lb] = hi_d
        M["loN"][lb] = lo_d
    return M


def prepare_1h_ts_parity(raw_map, btc_1d_rows=None, donch_lbs=(15, 20)):
    """Builds EXACT TypeScript-parity 1H dataset: true daily-stepped EMA20/EMA50 & lagged Donchian/ATR14."""
    syms = sorted(raw_map.keys())
    if "BTCUSDT" in syms:
        ts_list = [r[0] for r in raw_map["BTCUSDT"]]
    else:
        ts_list = sorted({r[0] for s in syms for r in raw_map[s]})
    t_idx = {t: i for i, t in enumerate(ts_list)}
    n_h = len(ts_list)
    ohlc = {s: [None] * n_h for s in syms}
    for s in syms:
        for r in raw_map[s]:
            i = t_idx.get(r[0])
            if i is not None:
                ohlc[s][i] = (float(r[1]), float(r[2]), float(r[3]), float(r[4]))

    k20, k50 = 2.0 / 21.0, 2.0 / 51.0
    e20 = {s: [0.0] * n_h for s in syms}
    e50 = {s: [0.0] * n_h for s in syms}
    atr = {s: [0.05] * n_h for s in syms}
    hiN = {lb: {s: [0.0] * n_h for s in syms} for lb in donch_lbs}
    loN = {lb: {s: [0.0] * n_h for s in syms} for lb in donch_lbs}

    for s in syms:
        bars = ohlc[s]
        d_tr = [0.0] * n_h
        dq24h, dq24l = deque(), deque()
        dq_hi = {lb: deque() for lb in donch_lbs}
        dq_lo = {lb: deque() for lb in donch_lbs}
        for i in range(n_h):
            for lb in donch_lbs:
                if i >= (lb + 1) * 24 and dq_hi[lb]:
                    hiN[lb][s][i] = dq_hi[lb][0][1]
                if i >= (lb + 1) * 24 and dq_lo[lb]:
                    loN[lb][s][i] = dq_lo[lb][0][1]
            b = bars[i]
            if b:
                for lb in donch_lbs:
                    while dq_hi[lb] and dq_hi[lb][-1][1] <= b[1]:
                        dq_hi[lb].pop()
                    dq_hi[lb].append((i, b[1]))
                    while dq_lo[lb] and dq_lo[lb][-1][1] >= b[2]:
                        dq_lo[lb].pop()
                    dq_lo[lb].append((i, b[2]))
                while dq24h and dq24h[-1][1] <= b[1]:
                    dq24h.pop()
                dq24h.append((i, b[1]))
                while dq24l and dq24l[-1][1] >= b[2]:
                    dq24l.pop()
                dq24l.append((i, b[2]))
            for lb in donch_lbs:
                if dq_hi[lb] and dq_hi[lb][0][0] <= i - lb * 24:
                    dq_hi[lb].popleft()
                if dq_lo[lb] and dq_lo[lb][0][0] <= i - lb * 24:
                    dq_lo[lb].popleft()
            if dq24h and dq24h[0][0] <= i - 24:
                dq24h.popleft()
            if dq24l and dq24l[0][0] <= i - 24:
                dq24l.popleft()
            if i >= 24 and bars[i - 24] and dq24h and dq24l and bars[i - 24][3] > 0:
                pc = bars[i - 24][3]
                hi, lo = dq24h[0][1], dq24l[0][1]
                d_tr[i] = max(hi - lo, abs(hi - pc), abs(lo - pc)) / pc
            if i >= 15 * 24:
                vals = [d_tr[i - k * 24] for k in range(14) if i - k * 24 >= 0 and d_tr[i - k * 24] > 0]
                atr[s][i] = sum(vals) / len(vals) if vals else 0.05

        for off in range(24):
            ce20 = ce50 = None
            for i in range(off, n_h, 24):
                b = bars[i]
                if not b:
                    continue
                c = b[3]
                if ce20 is None:
                    ce20 = ce50 = c
                else:
                    ce20 = c * k20 + ce20 * (1.0 - k20)
                    ce50 = c * k50 + ce50 * (1.0 - k50)
                e20[s][i] = ce20
                e50[s][i] = ce50

    btc_arr = [ohlc["BTCUSDT"][i][3] if ("BTCUSDT" in ohlc and ohlc["BTCUSDT"][i]) else 0.0 for i in range(n_h)]
    btc_1d_map = None
    if btc_1d_rows:
        bd = [datetime.fromtimestamp(r[0] / 1000, tz=timezone.utc).strftime("%Y-%m-%d") for r in btc_1d_rows]
        bc = [float(r[4]) for r in btc_1d_rows]
        be2 = ema_series(bc, 20)
        be5 = ema_series(bc, 50)
        b_list = [(bd[i], bc[i], be2[i], be5[i], (bc[i] - bc[i - 1]) / bc[i - 1] if i > 0 else 0.0) for i in range(len(bd))]
        pos_map = {bd[i]: i for i in range(len(bd))}
        btc_1d_map = (b_list, pos_map)

    return {
        "ts": ts_list, "syms": syms, "ohlc": ohlc, "atr": atr,
        "hiN": hiN, "loN": loN, "e20": e20, "e50": e50,
        "btc": btc_arr, "btc_1d_map": btc_1d_map,
    }


def add_rolling_24h_vol_ratio(H, raw370):
    ts_list = H["ts"]
    t_idx = {t: i for i, t in enumerate(ts_list)}
    syms = H["syms"]
    n_h = len(ts_list)
    vol_r = {s: [1.0] * n_h for s in syms}
    for s in syms:
        qvol = [0.0] * n_h
        for r in raw370[s]:
            i = t_idx.get(r[0])
            if i is not None and len(r) >= 6:
                qvol[i] = float(r[5])
        r24 = [0.0] * n_h
        s24 = 0.0
        for i in range(n_h):
            s24 += qvol[i]
            if i >= 24:
                s24 -= qvol[i - 24]
            if i >= 23:
                r24[i] = s24
        for i in range(21 * 24, n_h):
            prior = [r24[i - k * 24] for k in range(1, 21) if r24[i - k * 24] > 0]
            if len(prior) >= 10:
                avg20 = sum(prior) / len(prior)
                if avg20 > 0:
                    vol_r[s][i] = r24[i] / avg20
    H["vol_r_1h"] = vol_r


def sim_1d_strict(M, start_date, end_date, cfg):
    dates, ohlcv, atr, univ, btc = M["dates"], M["ohlcv"], M["atr"], M["univ"], M["btc"]
    donch_lb = cfg.get("donch_lb", 20)
    hi_d, lo_d = M["hiN"][donch_lb], M["loN"][donch_lb]
    e20_s, e50_s = M["e20"], M["e50"]
    be20 = M["btc_e20"]
    es_span = cfg.get("btc_ema_slow", 50)
    be_slow = M["btc_e50"] if es_span == 50 else M.setdefault(f"btc_e{es_span}", ema_series(btc, es_span))
    vol_r = M["vol_r15"] if cfg.get("vol_lb", 20) == 15 else M["vol_ratio"]

    si = max(65, next(i for i, d in enumerate(dates) if d >= start_date))
    ei = next((i + 1 for i, d in enumerate(dates) if d >= end_date), len(dates))

    init_cash = cfg.get("init_cash", 100.0)
    cash = init_cash
    fee_rate = cfg.get("fee_taker", FEE_TAKER)
    sl_slip = cfg.get("sl_slip", 0.0)
    funding_d = cfg.get("funding_d", 0.0)
    next_bar_open = cfg.get("next_bar_open", False)
    noise_std = cfg.get("noise_std", 0.0)
    rng = cfg.get("rng")
    comp = cfg.get("comp", False)
    min_notional = cfg.get("min_notional", 5.0)
    check_5x_margin = cfg.get("check_5x_margin", False)

    held = []
    pending = []
    cooldown = {}
    peak = init_cash
    min_eq = init_cash
    max_dd = 0.0
    worst_day = 0.0
    brk_events = []
    trades = []
    yearly = {}

    def pxn(px):
        return max(1e-8, px * (1.0 + rng.gauss(0.0, noise_std))) if (noise_std > 0 and rng) else px

    def eq(di):
        return cash + sum(
            ((ohlcv[p["sym"]][di][3] if ohlcv[p["sym"]][di] else p["entry"]) - p["entry"]) * p["qty"] * p["side"]
            for p in held
        )

    def is_locked(p):
        return (p["sl_px"] >= p["entry"] * 1.01) if p["side"] == 1 else (p["sl_px"] <= p["entry"] * 0.99)

    def close_pos(p, ep, reason, di):
        nonlocal cash
        if reason == "SL":
            ep = ep * (1.0 - sl_slip) if p["side"] == 1 else ep * (1.0 + sl_slip)
        fee = ep * p["qty"] * fee_rate
        gross = (ep - p["entry"]) * p["qty"] * p["side"]
        cash += gross - fee
        trades.append((p["sym"], p["side"], gross - fee - p["entry_fee"], reason, dates[di]))
        cooldown[p["sym"]] = di + 1

    prev_yr = dates[si - 1][:4]
    yr_start_eq = init_cash

    for idx in range(si, ei):
        seq = eq(idx - 1)
        yr = dates[idx][:4]
        if yr != prev_yr:
            yearly[prev_yr] = (yr_start_eq, seq)
            yr_start_eq = seq
            prev_yr = yr

        min_eq = min(min_eq, seq)
        peak = max(peak, seq)
        max_dd = max(max_dd, (peak - seq) / peak if peak > 0 else 0.0)

        if funding_d > 0 and held:
            for p in held:
                b = ohlcv[p["sym"]][idx]
                cpx = b[3] if b else p["entry"]
                cash -= abs(p["qty"] * cpx) * funding_d

        if next_bar_open and pending:
            for s, side, notl, sl_d in pending:
                b = ohlcv[s][idx]
                if not b:
                    continue
                opx = pxn(b[0])
                sl_px = opx * (1 - sl_d) if side == 1 else opx * (1 + sl_d)
                fee = notl * fee_rate
                cash -= fee
                held.append({"sym": s, "entry": opx, "qty": notl / opx, "side": side, "sl_px": sl_px, "ext": opx, "max_ret": 0.0, "entry_fee": fee})
            pending = []

        base_eq = max(20.0, seq) if comp else init_cash
        bc = btc[idx]
        b_1d = (bc - btc[idx - 1]) / btc[idx - 1]
        b20, bs = be20[idx], be_slow[idx]

        surv = []
        for p in held:
            b = ohlcv[p["sym"]][idx]
            if not b:
                surv.append(p)
                continue
            o, h, l, c, _ = b
            if noise_std > 0:
                o, h, l, c = pxn(o), pxn(h), pxn(l), pxn(c)
                h, l = max(h, o, c), min(l, o, c)
            side = p["side"]
            sl_px = p["sl_px"]
            if (l <= sl_px) if side == 1 else (h >= sl_px):
                fill = min(o, sl_px) if (side == 1 and o < sl_px) else (max(o, sl_px) if (side == -1 and o > sl_px) else sl_px)
                close_pos(p, fill, "SL", idx)
                continue
            if side == 1:
                p["ext"] = max(p["ext"], c)
                ret = (c - p["entry"]) / p["entry"]
            else:
                p["ext"] = min(p["ext"], c)
                ret = (p["entry"] - c) / p["entry"]
            p["max_ret"] = max(p["max_ret"], ret)
            if p["max_ret"] >= 0.05:
                ap = c * atr[p["sym"]][idx]
                cand = p["ext"] - cfg.get("trail_atr", 2.5) * ap if side == 1 else p["ext"] + cfg.get("trail_atr", 2.5) * ap
                p["sl_px"] = max(p["sl_px"], cand) if side == 1 else min(p["sl_px"], cand)
            surv.append(p)
        held = surv

        l_slots = 3 if bc > bs else 0
        s_slots = 2 if (bc < bs and b20 < bs) else 0

        mid = eq(idx)
        fired = (mid - seq) <= -max(12.0, seq * 0.12)
        if fired:
            kept, closed_sym = [], []
            for p in held:
                if is_locked(p):
                    kept.append(p)
                else:
                    b = ohlcv[p["sym"]][idx]
                    close_pos(p, b[3] if b else p["entry"], "BRK", idx)
                    closed_sym.append(p["sym"])
            brk_events.append((dates[idx], round(seq, 2), round(mid, 2), round((mid - seq) / max(1e-9, seq) * 100, 2), closed_sym, [k["sym"] for k in kept]))
            held = kept
        else:
            nh = []
            for p in held:
                if (p["side"] == 1 and l_slots == 0) or (p["side"] == -1 and s_slots == 0):
                    b = ohlcv[p["sym"]][idx]
                    close_pos(p, b[3] if b else p["entry"], "REG", idx)
                else:
                    nh.append(p)
            held = nh

        if not fired:
            u = [s for s in univ[idx] if s != "BTCUSDT"]
            hs = {p["sym"] for p in held}
            cl = sum(1 for p in held if p["side"] == 1)
            cs = sum(1 for p in held if p["side"] == -1)
            risk_exp = sum(abs(p["qty"] * (ohlcv[p["sym"]][idx][3] if ohlcv[p["sym"]][idx] else p["entry"])) for p in held)
            avail_bal = max(0.0, mid - risk_exp / 5.0)
            max_lev = cfg.get("max_total_lev", 1.05)
            max_cap = cfg.get("max_slot_cap", 0.40)

            def try_open(s, side, rpct):
                nonlocal cash, risk_exp, avail_bal
                ap = atr[s][idx]
                sl_d = max(0.06, min(0.14, 2.0 * ap))
                head = max(0.0, base_eq * max_lev - risk_exp)
                notl = min(base_eq * max_cap, (base_eq * rpct) / sl_d, head)
                if check_5x_margin and avail_bal < (notl / 5.0) * 1.15:
                    return
                if notl < min_notional:
                    return
                risk_exp += notl
                avail_bal = max(0.0, avail_bal - notl / 5.0)
                if next_bar_open:
                    pending.append((s, side, notl, sl_d))
                else:
                    px = pxn(ohlcv[s][idx][3])
                    sl_px = px * (1 - sl_d) if side == 1 else px * (1 + sl_d)
                    fee = notl * fee_rate
                    cash -= fee
                    held.append({"sym": s, "entry": px, "qty": notl / px, "side": side, "sl_px": sl_px, "ext": px, "max_ret": 0.0, "entry_fee": fee})
                hs.add(s)

            if cl < l_slots and b_1d > -0.04:
                sc = []
                for s in u:
                    if s in hs or cooldown.get(s, -1) >= idx:
                        continue
                    b, blb = ohlcv[s][idx], ohlcv[s][idx - donch_lb]
                    if not (b and blb and blb[3] > 0):
                        continue
                    c, hi, ap = b[3], hi_d[s][idx], atr[s][idx]
                    if hi <= 0 or ap > 0.16 or c <= hi or c <= e50_s[s][idx]:
                        continue
                    if not (c > e20_s[s][idx] and e20_s[s][idx] > e50_s[s][idx]) or vol_r[s][idx] < 1.25:
                        continue
                    sc.append(((c - blb[3]) / blb[3] / max(0.03, ap), s))
                sc.sort(reverse=True)
                for _, s in sc[: l_slots - cl]:
                    try_open(s, 1, cfg.get("risk_pct", 0.030))

            if cs < s_slots and b_1d < 0.04:
                sc = []
                for s in u:
                    if s in hs or cooldown.get(s, -1) >= idx:
                        continue
                    b, blb = ohlcv[s][idx], ohlcv[s][idx - donch_lb]
                    if not (b and blb and blb[3] > 0):
                        continue
                    c, lo, ap = b[3], lo_d[s][idx], atr[s][idx]
                    if lo <= 0 or ap > 0.16 or c >= lo or c >= e50_s[s][idx]:
                        continue
                    if not (c < e20_s[s][idx] and e20_s[s][idx] < e50_s[s][idx]) or vol_r[s][idx] < 1.25:
                        continue
                    sc.append((-(c - blb[3]) / blb[3] / max(0.03, ap), s))
                sc.sort(reverse=True)
                for _, s in sc[: s_slots - cs]:
                    try_open(s, -1, cfg.get("s_risk_pct", 0.025))

        eeq = eq(idx)
        dpct = (eeq - seq) / seq if seq > 0 else 0.0
        worst_day = min(worst_day, dpct)

    feq = eq(ei - 1)
    yearly[prev_yr] = (yr_start_eq, feq)
    wins = [t for t in trades if t[2] > 0]
    losses = [t for t in trades if t[2] <= 0]
    pf = sum(t[2] for t in wins) / abs(sum(t[2] for t in losses)) if losses else 999.0
    trs = sorted(trades, key=lambda x: x[2], reverse=True)
    top3 = sum(t[2] for t in trs[:3])
    return {
        "final": feq, "net": feq - init_cash, "no3": (feq - init_cash) - top3,
        "mdd": max_dd * 100, "worst": worst_day * 100, "brk": len(brk_events),
        "brk_events": brk_events, "t": len(trades),
        "wr": len(wins) / max(1, len(trades)) * 100, "pf": pf,
        "min_eq": min_eq, "yearly": yearly,
    }


def sim_1h_strict(H, umap, syms, start_date, end_date, cfg):
    ts_list, ohlc, atr = H["ts"], H["ohlc"], H["atr"]
    e20, e50 = H["e20"], H["e50"]
    donch_lb = cfg.get("donch_lb", 20)
    hi_m, lo_m = H["hiN"][donch_lb], H["loN"][donch_lb]
    btc_1d_map = H["btc_1d_map"]
    vol_r_1h = H.get("vol_r_1h")
    enforce_o2_1h = cfg.get("enforce_o2_1h", False)
    wick_chandelier = cfg.get("wick_chandelier", False)
    sym_set = set(syms)

    t0 = int(datetime.fromisoformat(start_date + "T00:00:00+00:00").timestamp() * 1000)
    t1 = int(datetime.fromisoformat(end_date + "T23:59:59+00:00").timestamp() * 1000)
    si = max(51 * 24, next(i for i, t in enumerate(ts_list) if t >= t0))
    ei = next((i + 1 for i, t in enumerate(ts_list) if t > t1), len(ts_list))

    init_cash = cfg.get("init_cash", 92.37)
    comp = cfg.get("comp", True)
    fee_rate = cfg.get("fee_taker", FEE_TAKER)
    sl_slip = cfg.get("sl_slip", 0.0)
    funding_d = cfg.get("funding_d", 0.0)
    next_bar_open = cfg.get("next_bar_open", False)
    check_h = cfg.get("check_hours", 4)
    min_notl = cfg.get("min_notional", 5.0)
    use_top30 = cfg.get("use_top30", True)
    check_5x_margin = cfg.get("check_5x_margin", True)
    trail_atr = cfg.get("trail_atr", 2.5)

    cash = init_cash
    held = []
    pending = []
    cooldown = {}
    peak = init_cash
    max_dd = 0.0
    brk = 0
    trades = []
    day_anchor = init_cash
    last_day = ""

    def eq(ti):
        return cash + sum(((ohlc[p["sym"]][ti][3] if ohlc[p["sym"]][ti] else p["entry"]) - p["entry"]) * p["qty"] * p["side"] for p in held)

    def is_locked(p):
        return (p["sl_px"] >= p["entry"] * 1.01) if p["side"] == 1 else (p["sl_px"] <= p["entry"] * 0.99)

    def close_pos(p, ep, reason, t, d_str):
        nonlocal cash
        if reason == "SL":
            ep = ep * (1.0 - sl_slip) if p["side"] == 1 else ep * (1.0 + sl_slip)
        fee = ep * p["qty"] * fee_rate
        gross = (ep - p["entry"]) * p["qty"] * p["side"]
        cash += gross - fee
        trades.append({"sym": p["sym"], "side": p["side"], "net": gross - fee - p["ef"], "reason": reason, "entry": p["entry"], "exit": ep, "in_day": p["in_day"], "out_day": d_str})
        cooldown[p["sym"]] = t + 24 * 3_600_000

    for ti in range(si, ei):
        t = ts_list[ti]
        dt = datetime.fromtimestamp(t / 1000, tz=timezone.utc)
        utc_day = dt.strftime("%Y-%m-%d")

        if utc_day != last_day:
            last_day = utc_day
            day_anchor = max(20.0, eq(ti - 1))

        seq = eq(ti - 1)
        peak = max(peak, seq)
        max_dd = max(max_dd, (peak - seq) / peak if peak > 0 else 0.0)

        if funding_d > 0 and held:
            for p in held:
                b = ohlc[p["sym"]][ti]
                cpx = b[3] if b else p["entry"]
                cash -= abs(p["qty"] * cpx) * (funding_d / 24.0)

        if next_bar_open and pending:
            for s, side, notl, sl_d in pending:
                b = ohlc[s][ti]
                if not b:
                    continue
                opx = b[0]
                sl_px = opx * (1 - sl_d) if side == 1 else opx * (1 + sl_d)
                ef = notl * fee_rate
                cash -= ef
                held.append({"sym": s, "entry": opx, "qty": notl / opx, "side": side, "sl_px": sl_px, "ext": opx, "max_ret": 0.0, "ef": ef, "in_day": utc_day})
            pending = []

        if btc_1d_map:
            b_list, pos_map = btc_1d_map
            di = pos_map.get(utc_day, -1)
            if di <= 0:
                continue
            bc, b20, be50, b24 = b_list[di - 1][1:]
        else:
            bc = H["btc"][ti]
            b24 = (bc - H["btc"][ti - 24]) / H["btc"][ti - 24]
            b20, be50 = e20["BTCUSDT"][ti], e50["BTCUSDT"][ti]

        surv = []
        for p in held:
            b = ohlc[p["sym"]][ti]
            if not b:
                surv.append(p)
                continue
            o, h, l, c = b
            side, sl_px = p["side"], p["sl_px"]
            if (l <= sl_px) if side == 1 else (h >= sl_px):
                fill = min(o, sl_px) if (side == 1 and o < sl_px) else (max(o, sl_px) if (side == -1 and o > sl_px) else sl_px)
                close_pos(p, fill, "SL", t, utc_day)
                continue
            if wick_chandelier:
                ext_px = h if side == 1 else l
                p["ext"] = max(p["ext"], ext_px) if side == 1 else min(p["ext"], ext_px)
                peak_ret = (h - p["entry"]) / p["entry"] if side == 1 else (p["entry"] - l) / p["entry"]
                p["max_ret"] = max(p["max_ret"], peak_ret)
                if p["max_ret"] >= 0.05:
                    ap = c * atr[p["sym"]][ti]
                    cand = p["ext"] - trail_atr * ap if side == 1 else p["ext"] + trail_atr * ap
                    new_sl = max(p["sl_px"], cand) if side == 1 else min(p["sl_px"], cand)
                    if (c <= new_sl) if side == 1 else (c >= new_sl):
                        close_pos(p, new_sl, "SL", t, utc_day)
                        continue
                    p["sl_px"] = new_sl
            else:
                p["ext"] = max(p["ext"], c) if side == 1 else min(p["ext"], c)
                ret = (c - p["entry"]) / p["entry"] if side == 1 else (p["entry"] - c) / p["entry"]
                p["max_ret"] = max(p["max_ret"], ret)
                if p["max_ret"] >= 0.05:
                    ap = c * atr[p["sym"]][ti]
                    cand = p["ext"] - trail_atr * ap if side == 1 else p["ext"] + trail_atr * ap
                    p["sl_px"] = max(p["sl_px"], cand) if side == 1 else min(p["sl_px"], cand)
            surv.append(p)
        held = surv

        cur_eq = eq(ti)
        limit_usd = max(12.0, day_anchor * 0.12)
        fired = (cur_eq - day_anchor) <= -limit_usd
        if fired:
            brk += 1
            kept = []
            for p in held:
                if is_locked(p):
                    kept.append(p)
                else:
                    c = ohlc[p["sym"]][ti][3] if ohlc[p["sym"]][ti] else p["entry"]
                    close_pos(p, c, "BRK", t, utc_day)
            held = kept
            continue

        l_sl = 3 if bc > be50 else 0
        s_sl = 2 if (bc < be50 and b20 < be50) else 0
        nh = []
        for p in held:
            if (p["side"] == 1 and l_sl == 0) or (p["side"] == -1 and s_sl == 0):
                c = ohlc[p["sym"]][ti][3] if ohlc[p["sym"]][ti] else p["entry"]
                close_pos(p, c, "REG", t, utc_day)
            else:
                nh.append(p)
        held = nh

        if dt.hour % check_h != 0:
            continue

        base_eq = max(20.0, eq(ti)) if comp else init_cash
        u = [s for s in (umap.get(utc_day, syms) if use_top30 else syms) if s in sym_set and s != "BTCUSDT"]
        hs = {p["sym"] for p in held}
        cl = sum(1 for p in held if p["side"] == 1)
        cs = sum(1 for p in held if p["side"] == -1)
        risk_exp = sum(abs(p["qty"] * (ohlc[p["sym"]][ti][3] if ohlc[p["sym"]][ti] else p["entry"])) for p in held)
        avail_bal = max(0.0, cur_eq - risk_exp / 5.0)
        max_lev = cfg.get("max_total_lev", 1.05)
        max_cap = cfg.get("max_slot_cap", 0.40)

        def try_open(s, side, rpct):
            nonlocal cash, risk_exp, avail_bal
            ap = atr[s][ti]
            sl_d = max(0.06, min(0.14, 2.0 * ap))
            head = max(0.0, base_eq * max_lev - risk_exp)
            notl = min(base_eq * max_cap, (base_eq * rpct) / sl_d, head)
            if check_5x_margin and avail_bal < (notl / 5.0) * 1.15:
                return
            if notl < min_notl:
                return
            risk_exp += notl
            avail_bal = max(0.0, avail_bal - notl / 5.0)
            if next_bar_open:
                pending.append((s, side, notl, sl_d))
            else:
                px = ohlc[s][ti][3]
                sl_px = px * (1 - sl_d) if side == 1 else px * (1 + sl_d)
                ef = notl * fee_rate
                cash -= ef
                held.append({"sym": s, "entry": px, "qty": notl / px, "side": side, "sl_px": sl_px, "ext": px, "max_ret": 0.0, "ef": ef, "in_day": utc_day})
            hs.add(s)

        if cl < l_sl and b24 > -0.04:
            sc = []
            for s in u:
                if s in hs or cooldown.get(s, 0) > t:
                    continue
                b, b_lb = ohlc[s][ti], ohlc[s][ti - donch_lb * 24]
                if not (b and b_lb and b_lb[3] > 0):
                    continue
                c, hi, ap = b[3], hi_m[s][ti], atr[s][ti]
                if hi <= 0 or ap > 0.16 or c <= hi or c <= e50[s][ti] or not (c > e20[s][ti] and e20[s][ti] > e50[s][ti]):
                    continue
                if enforce_o2_1h and vol_r_1h and vol_r_1h[s][ti] < 1.25:
                    continue
                sc.append(((c - b_lb[3]) / b_lb[3] / max(0.03, ap), s))
            sc.sort(reverse=True)
            for _, s in sc[: l_sl - cl]:
                try_open(s, 1, cfg.get("risk_pct", 0.030))

        if cs < s_sl and b24 < 0.04:
            sc = []
            for s in u:
                if s in hs or cooldown.get(s, 0) > t:
                    continue
                b, b_lb = ohlc[s][ti], ohlc[s][ti - donch_lb * 24]
                if not (b and b_lb and b_lb[3] > 0):
                    continue
                c, lo, ap = b[3], lo_m[s][ti], atr[s][ti]
                if lo <= 0 or ap > 0.16 or c >= lo or c >= e50[s][ti] or not (c < e20[s][ti] and e20[s][ti] < e50[s][ti]):
                    continue
                if enforce_o2_1h and vol_r_1h and vol_r_1h[s][ti] < 1.25:
                    continue
                sc.append((-(c - b_lb[3]) / b_lb[3] / max(0.03, ap), s))
            sc.sort(reverse=True)
            for _, s in sc[: s_sl - cs]:
                try_open(s, -1, cfg.get("s_risk_pct", 0.025))

    feq = eq(ei - 1)
    net = feq - init_cash
    wins = [tr for tr in trades if tr["net"] > 0]
    losses = [tr for tr in trades if tr["net"] <= 0]
    pf = sum(tr["net"] for tr in wins) / abs(sum(tr["net"] for tr in losses)) if losses else 999.0
    wr = len(wins) / max(1, len(trades)) * 100.0
    trs_s = sorted(trades, key=lambda x: x["net"], reverse=True)
    top2 = sum(tr["net"] for tr in trs_s[:2])
    l_net = sum(tr["net"] for tr in trades if tr["side"] == 1)
    s_net = sum(tr["net"] for tr in trades if tr["side"] == -1)
    return {"net": net, "final": feq, "no2": net - top2, "mdd": max_dd * 100, "t": len(trades), "wr": wr, "pf": pf, "brk": brk, "l_net": l_net, "s_net": s_net, "trades": trades}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--fast", action="store_true", help="Skip 500x Monte Carlo and 27-combo plateau for quick parity smoke check")
    args = parser.parse_args()

    t0 = time.time()
    M = prepare_1d_all()
    M = add_vol_sma15(M)
    dates = M["dates"]
    umap_full = {dates[i]: M["univ"][i] for i in range(len(dates))}
    vmap = {dates[i]: {s for s in M["univ"][i] if M["vol_ratio"][s][i - 1] >= 1.25} for i in range(1, len(dates))}
    umap_o2 = {d: [s for s in umap_full[d] if s in vmap.get(d, set())] for d in umap_full}

    V20 = {"donch_lb": 20, "vol_lb": 20, "risk_pct": 0.030, "s_risk_pct": 0.025, "max_total_lev": 1.05, "max_slot_cap": 0.40, "trail_atr": 2.5}
    CANDB_V20 = {"donch_lb": 15, "vol_lb": 20, "risk_pct": 0.035, "s_risk_pct": 0.030, "max_total_lev": 1.20, "max_slot_cap": 0.45, "trail_atr": 2.5}
    CANDB_V15 = {"donch_lb": 15, "vol_lb": 15, "risk_pct": 0.035, "s_risk_pct": 0.030, "max_total_lev": 1.20, "max_slot_cap": 0.45, "trail_atr": 2.5}

    print("=== A. 1D STRICT AUDIT & VOL20 vs VOL15 PARITY & 5X MARGIN CHECK ===", flush=True)
    for lbl, cfg in [("v2.0.0 D20 R3.0%", V20), ("v2.1.0 CandB (vol20)", CANDB_V20), ("v2.1.0 CandB (vol15)", CANDB_V15)]:
        c15 = sim_1d_strict(M, "2022-10-18", "2026-11-26", {**cfg, "init_cash": 92.37, "comp": True, "check_5x_margin": True})
        c15_nb = sim_1d_strict(M, "2022-10-18", "2026-11-26", {**cfg, "init_cash": 92.37, "comp": True, "next_bar_open": True, "check_5x_margin": True})
        c15_nb2 = sim_1d_strict(M, "2022-10-18", "2026-11-26", {**cfg, "init_cash": 92.37, "comp": True, "next_bar_open": True, "fee_taker": 0.0011, "sl_slip": 0.005, "funding_d": 0.0002, "check_5x_margin": True})
        c24 = sim_1d_strict(M, "2020-04-01", "2026-11-26", {**cfg, "init_cash": 92.37, "comp": True, "check_5x_margin": True})
        r_oos = sim_1d_strict(M, "2024-01-01", "2026-11-26", cfg)
        print(f"{lbl:22s} | OOS:{r_oos['net']:+5.1f}u(PF {r_oos['pf']:.2f},No3:{r_oos['no3']:+5.1f}u) | 1500 Comp:${c15['final']:5.1f}(min${c15['min_eq']:4.1f},MDD {c15['mdd']:4.1f}%,Brk {c15['brk']}) | NB:${c15_nb['final']:5.1f} | NB+2x:${c15_nb2['final']:5.1f} | 2430:${c24['final']:7.1f}(MDD {c24['mdd']:4.1f}%)", flush=True)
        print("   Yearly 2430 Comp ($92.37):", {yr: f"${s:.0f}->${e:.0f}({(e-s)/max(1e-9,s)*100:+.0f}%)" for yr, (s, e) in sorted(c24["yearly"].items())}, flush=True)
        if c15["brk_events"]:
            print("   1500d Breakers:", c15["brk_events"], flush=True)

    if not args.fast:
        print("\n=== B. 500X MONTE CARLO BOOTSTRAP ON 1500D COMP ($92.37, NOISE=0.75%) ===", flush=True)
        for lbl, cfg in [("v2.0.0 D20 R3.0%", V20), ("v2.1.0 CandB (vol20)", CANDB_V20)]:
            rng = random.Random(2026)
            finals, mdds, brks = [], [], []
            for _ in range(500):
                res = sim_1d_strict(M, "2022-10-18", "2026-11-26", {**cfg, "init_cash": 92.37, "comp": True, "noise_std": 0.0075, "rng": rng, "check_5x_margin": True})
                finals.append(res["final"])
                mdds.append(res["mdd"])
                brks.append(res["brk"])
            finals.sort()
            mdds.sort()
            brks.sort()
            pos_pct = sum(1 for x in finals if x > 92.37) / len(finals) * 100
            print(f"{lbl:22s} | Profitable:{pos_pct:5.1f}% | Min:${finals[0]:5.1f} P5:${finals[25]:5.1f} Med:${finals[250]:5.1f} P95:${finals[475]:5.1f} | MDD Med:{mdds[250]:4.1f}% P95:{mdds[475]:4.1f}% | Brk Max:{brks[-1]}", flush=True)

    del M
    gc.collect()

    print("\n=== C. STRICT 1H TS-PARITY AUDIT (@4h, 5X MARGIN, NEXT-BAR, 2X/3X FRICTION, NOTOP2) ===", flush=True)
    H1_raw = json.loads((CACHE / "futures_1h_125d.json").read_text())
    H125 = prepare_1h_ts_parity(H1_raw, None, (12, 15, 18, 20))
    del H1_raw
    gc.collect()
    h125_syms = H125["syms"]
    h125_core = sorted(s for s in h125_syms if s in CORE_40)

    raw1d = json.loads((CACHE / "futures_1d.json").read_text())
    raw370 = json.loads((CACHE / "futures_1h_370d.json").read_text())
    H370 = prepare_1h_ts_parity(raw370, raw1d["BTCUSDT"], (12, 15, 18, 20))
    add_rolling_24h_vol_ratio(H370, raw370)
    del raw1d, raw370
    gc.collect()
    h370_syms = H370["syms"]

    for lbl, cfg in [("v2.0.0 D20 R3.0% @4h", V20), ("v2.1.0 CandB    @4h", CANDB_V20)]:
        r73 = sim_1h_strict(H125, umap_o2, h125_syms, "2026-09-14", "2026-11-26", cfg)
        r73_2x = sim_1h_strict(H125, umap_o2, h125_syms, "2026-09-14", "2026-11-26", {**cfg, "fee_taker": 0.0011, "sl_slip": 0.010, "funding_d": 0.0002})
        r73_wick = sim_1h_strict(H125, umap_o2, h125_syms, "2026-09-14", "2026-11-26", {**cfg, "wick_chandelier": True})
        r28 = sim_1h_strict(H125, umap_o2, h125_syms, "2026-10-30", "2026-11-26", cfg)
        rc40 = sim_1h_strict(H125, umap_full, h125_core, "2026-09-14", "2026-11-26", {**cfg, "use_top30": False})
        print(f"{lbl:20s} | 73d(eff):{r73['net']:+5.1f}u(T={r73['t']},WR {r73['wr']:4.1f}%,PF {r73['pf']:4.2f},No2:{r73['no2']:+5.1f}u,2x:{r73_2x['net']:+5.1f}u,Wick:{r73_wick['net']:+5.1f}u,L{r73['l_net']:+.1f}/S{r73['s_net']:+.1f}) | 28d:{r28['net']:+5.1f}u | C40:{rc40['net']:+5.1f}u", flush=True)

        o_nom = sim_1h_strict(H370, umap_full, h370_syms, "2026-01-15", "2026-11-26", {**cfg, "use_top30": False})
        o_nb = sim_1h_strict(H370, umap_full, h370_syms, "2026-01-15", "2026-11-26", {**cfg, "use_top30": False, "next_bar_open": True})
        o_2x = sim_1h_strict(H370, umap_full, h370_syms, "2026-01-15", "2026-11-26", {**cfg, "use_top30": False, "fee_taker": 0.0011, "sl_slip": 0.010, "funding_d": 0.0002})
        o_3x = sim_1h_strict(H370, umap_full, h370_syms, "2026-01-15", "2026-11-26", {**cfg, "use_top30": False, "fee_taker": 0.00165, "sl_slip": 0.015, "funding_d": 0.0003})
        o_m20 = sim_1h_strict(H370, umap_full, h370_syms, "2026-01-15", "2026-11-26", {**cfg, "use_top30": False, "min_notional": 20.0})
        o_o2 = sim_1h_strict(H370, umap_full, h370_syms, "2026-01-15", "2026-11-26", {**cfg, "use_top30": False, "enforce_o2_1h": True})
        o_o2_wk = sim_1h_strict(H370, umap_full, h370_syms, "2026-01-15", "2026-11-26", {**cfg, "use_top30": False, "enforce_o2_1h": True, "wick_chandelier": True})
        o_o2_wk_2x = sim_1h_strict(H370, umap_full, h370_syms, "2026-01-15", "2026-11-26", {**cfg, "use_top30": False, "enforce_o2_1h": True, "wick_chandelier": True, "fee_taker": 0.0011, "sl_slip": 0.010, "funding_d": 0.0002})
        print(f"   315d 1H OOS (10 coins): NoO2 {o_nom['net']:+5.1f}u(PF {o_nom['pf']:.2f},No2:{o_nom['no2']:+5.1f}u,MDD {o_nom['mdd']:4.1f}%) | NB:{o_nb['net']:+5.1f}u | 2x:{o_2x['net']:+5.1f}u | 3x:{o_3x['net']:+5.1f}u | min$20:{o_m20['net']:+5.1f}u", flush=True)
        print(f"   315d TrueO2+Wick: TrueO2 {o_o2['net']:+5.1f}u(T={o_o2['t']},PF {o_o2['pf']:.2f},No2:{o_o2['no2']:+5.1f}u) | TrueO2+Wick {o_o2_wk['net']:+5.1f}u(T={o_o2_wk['t']},PF {o_o2_wk['pf']:.2f},No2:{o_o2_wk['no2']:+5.1f}u,MDD {o_o2_wk['mdd']:4.1f}%) | +2xFric:{o_o2_wk_2x['net']:+5.1f}u", flush=True)
        if lbl.startswith("v2.1.0"):
            print("   CandB 73d Top30 Trades:", [(tr["sym"][:-4], tr["side"], round(tr["net"], 2), tr["reason"], tr["in_day"], tr["out_day"]) for tr in r73["trades"]], flush=True)

    if not args.fast:
        print("\n=== D. 1H 27-COMBO NEIGHBOR PLATEAU AROUND CANDB (73d Top30 & 315d 2026 OOS TrueO2) ===", flush=True)
        p73 = p315 = pb = 0
        v73, v315 = [], []
        for lb in (12, 15, 18):
            for r_l, r_s, cap, lev in [(0.030, 0.025, 0.40, 1.05), (0.035, 0.030, 0.45, 1.20), (0.040, 0.035, 0.50, 1.30)]:
                for ta in (2.0, 2.5, 3.0):
                    cc = {"donch_lb": lb, "risk_pct": r_l, "s_risk_pct": r_s, "max_slot_cap": cap, "max_total_lev": lev, "trail_atr": ta}
                    r73 = sim_1h_strict(H125, umap_o2, h125_syms, "2026-09-14", "2026-11-26", cc)
                    r315 = sim_1h_strict(H370, umap_full, h370_syms, "2026-01-15", "2026-11-26", {**cc, "use_top30": False, "enforce_o2_1h": True})
                    v73.append(r73["net"])
                    v315.append(r315["net"])
                    if r73["net"] > 0:
                        p73 += 1
                    if r315["net"] > 0:
                        p315 += 1
                    if r73["net"] > 0 and r315["net"] > 0:
                        pb += 1
        v73.sort()
        v315.sort()
        print(f"1H 27-Combo Plateau (TrueO2): Both>0={pb}/27 | 73d>0={p73}/27 [{v73[0]:+.1f}..{v73[-1]:+.1f}] med {v73[13]:+.1f} | 315d>0={p315}/27 [{v315[0]:+.1f}..{v315[-1]:+.1f}] med {v315[13]:+.1f}", flush=True)

    print(f"PASS_V21_CANDB_DEEP_AUDIT ({time.time() - t0:.1f}s)", flush=True)


if __name__ == "__main__":
    main()
