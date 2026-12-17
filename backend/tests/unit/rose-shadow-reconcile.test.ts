import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const {
  reconcileExtractionWithMarket,
  classifySignalHorizon,
  computePaperTradeConfig,
  upsertShadowSignal,
  evaluateSignalBars,
  evaluatePullbackBranch,
  maybeSpawnReEntry,
  evaluateReEntry,
  getSelectiveEntryView,
} = require('../../rose-agent/lib/shadow');
const {
  sendRoseOriginalPost,
  formatRoseAnalysisNotice,
} = require('../../rose-agent/lib/telegram-notify');

describe('rose-agent reconcileExtractionWithMarket', () => {
  it('repairs 10x decimal-zero OCR typo on #16983 STRK (0.55568 -> 0.055568)', () => {
    const out = reconcileExtractionWithMarket(
      {
        primarySymbol: 'STRK',
        bias: 'BULLISH',
        entryRef: 0.55568,
        supportOrInvalidation: 0.35,
        targetLow: null,
        targetHigh: null,
      },
      { resolvedSymbol: 'STRKUSDT', snapshot: { price: 0.05556 } }
    );
    expect(out.entryRef).toBeCloseTo(0.055568, 6);
    expect(out.supportOrInvalidation).toBeCloseTo(0.035, 5);
  });

  it('rescales 1000x spot-to-1000PEPE contract references cleanly', () => {
    const out = reconcileExtractionWithMarket(
      {
        primarySymbol: 'PEPE',
        bias: 'BULLISH',
        entryRef: 0.000003489,
        supportOrInvalidation: 0.000002,
        targetLow: 0.000005,
        targetHigh: 0.000007,
      },
      { resolvedSymbol: '1000PEPEUSDT', snapshot: { price: 0.0034925 } }
    );
    expect(out.entryRef).toBeCloseTo(0.003489, 6);
    expect(out.supportOrInvalidation).toBeCloseTo(0.002, 5);
    expect(out.targetLow).toBeCloseTo(0.005, 5);
    expect(out.targetHigh).toBeCloseTo(0.007, 5);
  });

  it('nulls bogus non-matching entryRef (e.g. market cap) and wrong-side levels', () => {
    const out = reconcileExtractionWithMarket(
      {
        primarySymbol: 'BLESS',
        bias: 'BULLISH',
        entryRef: 320_000_000,
        supportOrInvalidation: 0.05,
        targetLow: 0.01,
        targetHigh: 0.012,
      },
      { resolvedSymbol: 'BLESSUSDT', snapshot: { price: 0.015 } }
    );
    expect(out.entryRef).toBeNull();
    expect(out.supportOrInvalidation).toBeNull();
    expect(out.targetLow).toBeNull();
    expect(out.targetHigh).toBeNull();
  });

  it('preserves accurate readings without distortion (#16982 BTC)', () => {
    const out = reconcileExtractionWithMarket(
      {
        primarySymbol: 'BTC',
        bias: 'BULLISH',
        entryRef: 47539.5,
        supportOrInvalidation: 41121.2,
        targetLow: 52000,
        targetHigh: 55000,
      },
      { resolvedSymbol: 'BTCUSDT', snapshot: { price: 47466.8 } }
    );
    expect(out.entryRef).toBe(47539.5);
    expect(out.supportOrInvalidation).toBe(41121.2);
    expect(out.targetLow).toBe(52000);
  });

  it('classifies LONG_TERM vs SWING horizons accurately', () => {
    expect(classifySignalHorizon({ timeframe: '3D', entryPrice: 0.055, bias: 'BULLISH' })).toBe('LONG_TERM');
    expect(
      classifySignalHorizon({ timeframe: '1D', entryPrice: 0.023, bias: 'BULLISH', targetLow: 0.24 })
    ).toBe('LONG_TERM');
    expect(
      classifySignalHorizon({ timeframe: '1D', entryPrice: 0.0035, bias: 'BULLISH', supportOrInvalidation: 0.002 })
    ).toBe('LONG_TERM');
    expect(
      classifySignalHorizon({ timeframe: '4H', entryPrice: 47466, bias: 'BULLISH', supportOrInvalidation: 43000 })
    ).toBe('SWING');
  });

  it('enriches active parent signal (#16985 FHE) when follow-up (#16986) adds 10x target & support', () => {
    const ledger = { version: 2, stats: {}, signals: [] };
    const parent = upsertShadowSignal(ledger, {
      msg: { id: 16985, dateIso: '2026-12-08T07:10:37.000Z' },
      extraction: {
        kind: 'directional_call',
        bias: 'BULLISH',
        timeframe: null,
        entryRef: 0.02312,
        targetLow: null,
        targetHigh: null,
        supportOrInvalidation: null,
        summaryVi: 'FHE quantum',
      },
      crossCheck: { resolvedSymbol: 'FHEUSDT', historicalEntryPrice: 0.02304, regime: 'bear_trend', alignment: 'NGUOC_PHA_TURTLE' },
    });
    expect(parent?.horizon).toBe('SWING');

    const followUp = upsertShadowSignal(ledger, {
      msg: { id: 16986, dateIso: '2026-12-08T07:13:09.000Z' },
      extraction: {
        kind: 'directional_call',
        bias: 'BULLISH',
        timeframe: '1D',
        entryRef: 0.02315,
        targetLow: 0.24,
        targetHigh: 0.25,
        supportOrInvalidation: 0.012,
        summaryVi: 'FHE U shape',
      },
      crossCheck: { resolvedSymbol: 'FHEUSDT', historicalEntryPrice: 0.02363, regime: 'bear_trend', alignment: 'NGUOC_PHA_TURTLE' },
    });
    expect(followUp?.isFollowUp).toBe(true);
    expect(followUp?.enrichedParent).toBe(true);
    expect(parent?.horizon).toBe('LONG_TERM');
    expect(parent?.horizonDays).toBe(90);
    expect(parent?.targetLow).toBe(0.24);
    expect(parent?.targetHigh).toBe(0.25);
    expect(parent?.supportOrInvalidation).toBe(0.012);
    expect(parent?.simSlPct).toBe(35);
  });

  it('survives -15% shakeout on LONG_TERM 90d and trails profit after +50% rally', () => {
    const sig: Record<string, any> = {
      msgId: 9001,
      createdAt: '2026-12-01T00:00:00.000Z',
      symbol: 'FHEUSDT',
      bias: 'BULLISH',
      timeframe: '1D',
      entryPrice: 0.02,
      targetLow: 0.24,
      targetHigh: 0.25,
      supportOrInvalidation: 0.012,
      status: 'ACTIVE',
      maePct: 0,
      mfePct: 0,
      ret24hPct: null,
      ret72hPct: null,
    };
    const cfg = computePaperTradeConfig(sig);
    expect(cfg.horizon).toBe('LONG_TERM');
    expect(cfg.simSlPct).toBe(35); // clamped from -40%

    // Bar 1: shakes down -15% (0.017) -> survives! Bar 2: surges +100% (0.04) -> activates trailing lock (+75% = 0.035)! Bar 3: drops to 0.034 -> closes TRAIL_PROFIT!
    const t0 = Date.parse(sig.createdAt);
    const bars = [
      [t0, 0.02, 0.021, 0.017, 0.018],
      [t0 + 4 * 3_600_000, 0.018, 0.04, 0.018, 0.039],
      [t0 + 8 * 3_600_000, 0.039, 0.039, 0.034, 0.034],
    ];
    const closed = evaluateSignalBars(sig, bars, 0.034, t0 + 10 * 3_600_000);
    expect(closed).toBe(true);
    expect(sig.closeReason).toBe('TRAIL_PROFIT');
    expect(sig.exitPrice).toBeCloseTo(0.035, 5);
    expect(sig.netPnlPct).toBeGreaterThan(70);
  });

  it('fills Limit -8% pullback branch and tracks independent PnL (#16979-style)', () => {
    const ledger = { version: 2, stats: {}, signals: [] };
    const sig = upsertShadowSignal(ledger, {
      msg: { id: 9101, dateIso: '2026-12-06T00:00:00.000Z' },
      extraction: {
        kind: 'directional_call',
        bias: 'BULLISH',
        timeframe: '1D',
        entryRef: 0.02,
        targetLow: 2,
        targetHigh: 2.5,
        supportOrInvalidation: 0.003,
        summaryVi: 'FIGHT U shape',
      },
      crossCheck: { resolvedSymbol: 'FIGHTUSDT', historicalEntryPrice: 0.02, regime: 'bear_trend', alignment: 'NGUOC_PHA_TURTLE' },
    });
    expect(sig.pullback.status).toBe('WATCHING');
    expect(sig.pullback.limitPrice).toBeCloseTo(0.0184, 5); // -8%

    const t0 = Date.parse(sig.createdAt);
    // Bar 0: dips to 0.0180 -> fills at 0.0184; Bar 1: rebounds to 0.021
    const bars = [
      [t0 + 4 * 3_600_000, 0.0198, 0.0201, 0.018, 0.0188],
      [t0 + 8 * 3_600_000, 0.0188, 0.0215, 0.0187, 0.021],
    ];
    evaluateSignalBars(sig, bars, 0.021, t0 + 12 * 3_600_000);
    evaluatePullbackBranch(sig, bars, 0.021, t0 + 12 * 3_600_000);

    expect(sig.livePnlPct).toBeCloseTo(5.0, 1);
    expect(sig.pullback.status).toBe('ACTIVE');
    expect(sig.pullback.livePnlPct).toBeCloseTo(((0.021 - 0.0184) / 0.0184) * 100, 1);
  });

  it('cancels Limit -8% branch with MISSED_CHASE if coin runs +15% first, or MISSED_72H after 72h', () => {
    const ledger = { version: 2, stats: {}, signals: [] };
    const chaseSig = upsertShadowSignal(ledger, {
      msg: { id: 9102, dateIso: '2026-12-06T00:00:00.000Z' },
      extraction: {
        kind: 'directional_call',
        bias: 'BULLISH',
        timeframe: '3D',
        entryRef: 1,
        supportOrInvalidation: 0.65,
      },
      crossCheck: { resolvedSymbol: 'STRKUSDT', historicalEntryPrice: 1, regime: 'bear_trend', alignment: 'NGUOC_PHA_TURTLE' },
    });
    const t0 = Date.parse(chaseSig.createdAt);
    evaluatePullbackBranch(chaseSig, [[t0 + 4 * 3_600_000, 1.01, 1.16, 0.99, 1.14]], 1.14, t0 + 5 * 3_600_000);
    expect(chaseSig.pullback.status).toBe('MISSED');
    expect(chaseSig.pullback.closeReason).toBe('MISSED_CHASE');

    const expSig = upsertShadowSignal(ledger, {
      msg: { id: 9103, dateIso: '2026-12-01T00:00:00.000Z' },
      extraction: {
        kind: 'directional_call',
        bias: 'BULLISH',
        timeframe: '3D',
        entryRef: 1,
        supportOrInvalidation: 0.65,
      },
      crossCheck: { resolvedSymbol: 'INITUSDT', historicalEntryPrice: 1, regime: 'bear_trend', alignment: 'NGUOC_PHA_TURTLE' },
    });
    const t1 = Date.parse(expSig.createdAt);
    evaluatePullbackBranch(expSig, [[t1 + 4 * 3_600_000, 1.0, 1.05, 0.96, 1.02]], 1.03, t1 + 75 * 3_600_000);
    expect(expSig.pullback.status).toBe('MISSED');
    expect(expSig.pullback.closeReason).toBe('MISSED_72H');
  });

  it('downgrades text-only victory-lap reply on stale parent (#16995 -> #16898) to thread_update', () => {
    const out = reconcileExtractionWithMarket(
      {
        kind: 'directional_call',
        primarySymbol: 'BTC',
        bias: 'BEARISH',
        entryRef: 61384.06,
        targetLow: 37500,
        targetHigh: 42500,
      },
      { resolvedSymbol: 'BTCUSDT', snapshot: { price: 50648.1 } },
      {
        msg: { id: 16995, dateIso: '2026-12-09T15:20:21.000Z', hasPhoto: false, replyToMsgId: 16898, text: 'Interesting 😘' },
        parentMsg: { id: 16898, dateIso: '2026-11-23T18:37:54.000Z', hasPhoto: true, text: 'Conspiracy theories...' },
      }
    );
    expect(out.kind).toBe('thread_update');
    const ledger = { version: 2, stats: {}, signals: [] };
    const added = upsertShadowSignal(ledger, {
      msg: { id: 16995, dateIso: '2026-12-09T15:20:21.000Z' },
      extraction: out,
      crossCheck: { resolvedSymbol: 'BTCUSDT', snapshot: { price: 50648.1 } },
    });
    expect(added).toBeNull();
  });

  it('does not let previously recorded mfePct trigger TRAIL_PROFIT on an earlier historical dip', () => {
    const ledger = { version: 2, stats: {}, signals: [] };
    const sig = upsertShadowSignal(ledger, {
      msg: { id: 9201, dateIso: '2026-12-06T18:00:00.000Z' },
      extraction: {
        kind: 'directional_call',
        bias: 'BULLISH',
        timeframe: '4H',
        entryRef: 0.021174,
        targetLow: 2,
        targetHigh: 2.5,
        supportOrInvalidation: 0.009,
      },
      crossCheck: { resolvedSymbol: 'FIGHTUSDT', historicalEntryPrice: 0.021174, regime: 'bear_trend', alignment: 'NGUOC_PHA_TURTLE' },
    });
    // Pre-seed stale high MFE as if previous run saw future pump
    sig.mfePct = 53.53;
    const t0 = Date.parse(sig.createdAt);
    const bars = [
      // Bar 0: dips slightly to 0.0195 while MFE=0 -> must NOT falsely hit trailing SL
      [t0 + 2 * 3_600_000, 0.0211, 0.0215, 0.0195, 0.0205],
      // Bar 1: pumps +88.4% to 0.0399 -> activates trailing SL around 0.0346
      [t0 + 6 * 3_600_000, 0.0205, 0.0399, 0.0204, 0.0385],
      // Bar 2: pulls back to 0.0335 -> NOW triggers genuine TRAIL_PROFIT on Bar 2
      [t0 + 10 * 3_600_000, 0.0385, 0.0388, 0.0335, 0.034],
    ];
    const closed = evaluateSignalBars(sig, bars, 0.034, t0 + 11 * 3_600_000);
    expect(closed).toBe(true);
    expect(sig.closeReason).toBe('TRAIL_PROFIT');
    expect(sig.closedAt).toBe(new Date(bars[2][0]).toISOString());
    expect(sig.netPnlPct).toBeGreaterThan(60);
  });

  it('keeps Wave-2 re-entry disabled by default and spawns when force=true', () => {
    const ledger = { version: 2, stats: {}, signals: [], reEntries: [] };
    const exitMs = Date.parse('2026-12-11T08:00:00.000Z');
    const basePayload = {
      sourceMode: 'A',
      rootMsgId: 16979,
      rootCreatedAt: '2026-12-06T18:35:31.000Z',
      parentId: 16979,
      symbol: 'FIGHTUSDT',
      bias: 'BULLISH',
      horizon: 'LONG_TERM',
      closeReason: 'TRAIL_PROFIT',
      exitPrice: 0.034607,
      closedAt: new Date(exitMs).toISOString(),
      targetLow: 2,
      targetHigh: 2.5,
      supportOrInvalidation: 0.0135,
      reEntryGen: 0,
    };
    expect(maybeSpawnReEntry(ledger, basePayload, exitMs)).toBeNull();
    const re = maybeSpawnReEntry(ledger, basePayload, exitMs, { force: true });
    expect(re).not.toBeNull();
    expect(re.status).toBe('WATCHING');
    expect(re.limitPrice).toBeCloseTo(0.031146, 5); // -10% below trailing exit

    // Duplicate open spawn on same coin/bias is blocked
    const dup = maybeSpawnReEntry(
      ledger,
      {
        sourceMode: 'B',
        rootMsgId: 16989,
        rootCreatedAt: '2026-12-09T03:23:40.000Z',
        parentId: '16989-PB',
        symbol: 'FIGHTUSDT',
        bias: 'BULLISH',
        horizon: 'LONG_TERM',
        closeReason: 'TRAIL_PROFIT',
        exitPrice: 0.033761,
        closedAt: new Date(exitMs).toISOString(),
        targetLow: 2,
        reEntryGen: 0,
      },
      exitMs,
      { force: true }
    );
    expect(dup).toBeNull();

    // Bar before exitMs (same bar) ignored; next bar fills at -10% (0.031146) then rises to 0.038 (+22%)
    const bars = [
      [exitMs, 0.039, 0.0395, 0.03, 0.035],
      [exitMs + 4 * 3_600_000, 0.0345, 0.035, 0.0308, 0.032],
      [exitMs + 8 * 3_600_000, 0.032, 0.0385, 0.0319, 0.038],
    ];
    const res = evaluateReEntry(re, bars, 0.038, exitMs + 9 * 3_600_000);
    expect(res.event).toBe('FILLED');
    expect(re.status).toBe('ACTIVE');
    expect(re.filledAt).toBe(new Date(exitMs + 4 * 3_600_000).toISOString());
    expect(re.livePnlPct).toBeCloseTo(22.0, 0);
  });

  it('cancels re-entry watcher on +25% runaway pump or 14-day expiry', () => {
    const ledger = { version: 2, stats: {}, signals: [], reEntries: [] };
    const exitMs = Date.parse('2026-12-10T00:00:00.000Z');
    const reRun = maybeSpawnReEntry(
      ledger,
      {
        sourceMode: 'A',
        rootMsgId: 9301,
        rootCreatedAt: '2026-12-05T00:00:00.000Z',
        symbol: 'AAVEUSDT',
        bias: 'BULLISH',
        horizon: 'LONG_TERM',
        closeReason: 'TRAIL_PROFIT',
        exitPrice: 100,
        closedAt: new Date(exitMs).toISOString(),
        targetLow: 300,
      },
      exitMs,
      { force: true }
    );
    const r1 = evaluateReEntry(
      reRun,
      [[exitMs + 4 * 3_600_000, 102, 126, 99, 125]],
      125,
      exitMs + 5 * 3_600_000
    );
    expect(r1.event).toBe('MISSED');
    expect(reRun.closeReason).toBe('MISSED_RUNAWAY');

    const reExp = maybeSpawnReEntry(
      ledger,
      {
        sourceMode: 'A',
        rootMsgId: 9302,
        rootCreatedAt: '2026-12-05T00:00:00.000Z',
        symbol: 'LINKUSDT',
        bias: 'BULLISH',
        horizon: 'LONG_TERM',
        closeReason: 'TRAIL_PROFIT',
        exitPrice: 20,
        closedAt: new Date(exitMs).toISOString(),
        targetLow: 60,
      },
      exitMs,
      { force: true }
    );
    const r2 = evaluateReEntry(
      reExp,
      [[exitMs + 4 * 3_600_000, 20, 22, 19, 21]],
      21,
      exitMs + 15 * 24 * 3_600_000
    );
    expect(r2.event).toBe('MISSED');
    expect(reExp.closeReason).toBe('MISSED_14D');
  });

  it('forwards Rose photo + full original message via sendPhoto and handles long text split', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rose-photo-test-'));
    const imgPath = path.join(tmpDir, 'msg_17001.jpg');
    fs.writeFileSync(imgPath, Buffer.from([0xff, 0xd8, 0xff]));

    const sentPhotos: Array<{ file: string; caption: string }> = [];
    const sentMsgs: string[] = [];
    const deps = {
      sendPhotoFn: async (file: string, caption: string) => {
        sentPhotos.push({ file, caption });
        return true;
      },
      sendMessageFn: async (text: string) => {
        sentMsgs.push(text);
        return true;
      },
    };

    try {
      // 1. Short post + photo fits inside single 1024-char caption
      await sendRoseOriginalPost(
        { msg: { id: 17001, text: '#FIGHT parabolic move loading 🚀', mediaFile: imgPath }, parentMsg: null },
        deps
      );
      expect(sentPhotos).toHaveLength(1);
      expect(sentPhotos[0].file).toBe(imgPath);
      expect(sentPhotos[0].caption).toContain('#FIGHT parabolic move loading');
      expect(sentMsgs).toHaveLength(0);

      // 2. Text-only reply borrows parent photo + shows both texts; >1024 splits photo + full text
      const longBody = 'A'.repeat(1100);
      await sendRoseOriginalPost(
        {
          msg: { id: 17002, text: longBody, mediaFile: null },
          parentMsg: { id: 17001, text: 'Original parent chart', mediaFile: imgPath },
        },
        deps
      );
      expect(sentPhotos).toHaveLength(2);
      expect(sentPhotos[1].caption).toContain('Ảnh bài gốc');
      expect(sentMsgs).toHaveLength(1);
      expect(sentMsgs[0]).toContain(longBody);

      // 3. skipRawSnippet omits duplicate short snippet in analysis bubble
      const analysis = formatRoseAnalysisNotice({
        msg: { id: 17001, text: '#FIGHT test', hasPhoto: true },
        parentMsg: null,
        extraction: { primarySymbol: 'FIGHT', bias: 'BULLISH', summaryVi: 'Tăng mạnh', isMarketRelevant: true },
        crossCheck: { resolvedSymbol: 'FIGHTUSDT', regime: 'bear_trend', alignment: 'NGUOC_PHA_TURTLE' },
        addedShadow: null,
        skipRawSnippet: true,
      });
      expect(analysis).not.toContain('Nội dung gốc:');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('locks +2% breakeven on Cách B (BE20) at +20% MFE and classifies Cách C selective calls', () => {
    const ledger = { version: 2, stats: {}, signals: [] };
    // Counter-trend LONG_TERM BULLISH -> Cách B fills at 0.92, pumps +24% (1.14), dumps to 0.70 -> BE20 saves +1.84%!
    const sig = upsertShadowSignal(ledger, {
      msg: { id: 9401, dateIso: '2026-12-01T00:00:00.000Z' },
      extraction: {
        kind: 'directional_call',
        bias: 'BULLISH',
        timeframe: '3D',
        entryRef: 1.0,
        supportOrInvalidation: 0.65,
      },
      crossCheck: { resolvedSymbol: 'NEARUSDT', historicalEntryPrice: 1.0, regime: 'bear_trend', alignment: 'NGUOC_PHA_TURTLE' },
    });
    const t0 = Date.parse(sig.createdAt);
    const bars = [
      [t0 + 4 * 3_600_000, 0.99, 1.0, 0.9, 0.93], // fills pullback at 0.92
      [t0 + 8 * 3_600_000, 0.93, 1.15, 0.925, 1.12], // +25% MFE vs 0.92 -> BE20 lifts SL to ~0.9384 (+2%)
      [t0 + 12 * 3_600_000, 1.12, 1.13, 0.70, 0.72], // crashes down -> closed at +2% instead of -35%!
    ];
    const pbChanged = evaluatePullbackBranch(sig, bars, 0.72, t0 + 13 * 3_600_000);
    expect(pbChanged).toBe(true);
    expect(sig.pullback.status).toBe('CLOSED');
    expect(sig.pullback.closeReason).toBe('TRAIL_PROFIT');
    expect(sig.pullback.netPnlPct).toBeCloseTo(1.84, 1);
    expect(getSelectiveEntryView(sig)).toBeNull(); // Filtered out because BULLISH against bear_trend

    // BEARISH call always qualifies under Cách C using Cách A
    const bearSig = upsertShadowSignal(ledger, {
      msg: { id: 9402, dateIso: '2026-12-02T00:00:00.000Z' },
      extraction: { kind: 'directional_call', bias: 'BEARISH', timeframe: '4H', entryRef: 100 },
      crossCheck: { resolvedSymbol: 'BTCUSDT', historicalEntryPrice: 100, regime: 'bear_trend', alignment: 'THUAN_PHA_TURTLE' },
    });
    const selBear = getSelectiveEntryView(bearSig);
    expect(selBear).not.toBeNull();
    expect(selBear.source).toBe('A');

    // Aligned BULLISH LONG_TERM qualifies under Cách C using Cách B
    const alignedBull = upsertShadowSignal(ledger, {
      msg: { id: 9403, dateIso: '2026-12-02T00:00:00.000Z' },
      extraction: { kind: 'directional_call', bias: 'BULLISH', timeframe: '1W', entryRef: 10, supportOrInvalidation: 7 },
      crossCheck: { resolvedSymbol: 'ETHUSDT', historicalEntryPrice: 10, regime: 'bull_trend', alignment: 'THUAN_PHA_TURTLE' },
    });
    const selBull = getSelectiveEntryView(alignedBull);
    expect(selBull).not.toBeNull();
    expect(selBull.source).toBe('B');
  });
});
