#!/usr/bin/env node
'use strict';

/**
 * Isolated Retrospective Historical Backtest for Rose Shadow Strategy.
 * Archives older messages + charts into `data/rose-brain/backtest/` WITHOUT mutating
 * live `shadow-ledger.json`, `raw/`, `wiki/`, or `processed-ids.json`.
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
require(path.join(ROOT, 'rose-agent', 'node_modules', 'dotenv')).config({ path: path.join(ROOT, '.env') });

const { classifyWithJev, extractRoseWithVision } = require('../rose-agent/lib/openrouter');
const {
  reconcileExtractionWithMarket,
  upsertShadowSignal,
  gradeActiveSignals,
} = require('../rose-agent/lib/shadow');

function withTimeout(promise, ms, label) {
  let timerId;
  const timeout = new Promise((_, reject) => {
    timerId = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timerId));
}

const BRAIN_DIR = path.join(ROOT, 'data', 'rose-brain');
const LIVE_RAW_DIR = path.join(BRAIN_DIR, 'raw');
const SESSION_FILE = path.join(BRAIN_DIR, '.rose.session');

const BT_DIR = path.join(BRAIN_DIR, 'backtest');
const BT_RAW_DIR = path.join(BT_DIR, 'raw');
const BT_EXTRACTIONS_PATH = path.join(BT_DIR, 'extractions.json');
const BT_LEDGER_PATH = path.join(BT_DIR, 'backtest-ledger.json');
const BT_REPORT_PATH = path.join(BT_DIR, 'report.json');

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function loadJson(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function saveJson(filePath, obj) {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2) + '\n', 'utf8');
}

function findExistingRecord(msgId) {
  for (const rootDir of [LIVE_RAW_DIR, BT_RAW_DIR]) {
    if (!fs.existsSync(rootDir)) continue;
    for (const day of fs.readdirSync(rootDir)) {
      const p = path.join(rootDir, day, `msg_${msgId}.json`);
      if (fs.existsSync(p)) {
        try {
          const obj = JSON.parse(fs.readFileSync(p, 'utf8'));
          const jpg = path.join(rootDir, day, `msg_${msgId}.jpg`);
          if (obj.hasPhoto && (!obj.mediaFile || !fs.existsSync(obj.mediaFile)) && fs.existsSync(jpg)) {
            obj.mediaFile = jpg;
          }
          return obj;
        } catch {}
      }
    }
  }
  return null;
}

function loadAllRawMessages() {
  const byId = new Map();
  for (const rootDir of [BT_RAW_DIR, LIVE_RAW_DIR]) {
    if (!fs.existsSync(rootDir)) continue;
    for (const day of fs.readdirSync(rootDir)) {
      const dayDir = path.join(rootDir, day);
      if (!fs.statSync(dayDir).isDirectory()) continue;
      for (const file of fs.readdirSync(dayDir)) {
        if (!file.startsWith('msg_') || !file.endsWith('.json')) continue;
        try {
          const obj = JSON.parse(fs.readFileSync(path.join(dayDir, file), 'utf8'));
          const jpg = path.join(dayDir, `msg_${obj.id}.jpg`);
          if (obj.hasPhoto && (!obj.mediaFile || !fs.existsSync(obj.mediaFile)) && fs.existsSync(jpg)) {
            obj.mediaFile = jpg;
          }
          if (obj.id && !byId.has(obj.id)) {
            byId.set(obj.id, obj);
          }
        } catch {}
      }
    }
  }
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

async function resolveSourceEntity(client, sourceChat) {
  const dialogs = await client.getDialogs({ limit: 100 });
  if (/^-?\d+$/.test(sourceChat)) {
    const match = dialogs.find((d) => String(d.id) === sourceChat);
    if (match && match.entity) return match.entity;
  }
  const lower = sourceChat.toLowerCase();
  const match = dialogs.find(
    (d) =>
      String(d.id) === sourceChat ||
      (d.entity?.username && d.entity.username.toLowerCase() === lower) ||
      (d.title && d.title.toLowerCase().includes(lower))
  );
  if (match && match.entity) return match.entity;
  return client.getEntity(sourceChat);
}

async function fetchHistoricalArchive(limit = 220) {
  const { TelegramClient } = require(path.join(ROOT, 'rose-agent', 'node_modules', 'telegram'));
  const { StringSession } = require(path.join(ROOT, 'rose-agent', 'node_modules', 'telegram', 'sessions'));
  const apiId = Number((process.env.ROSE_TELEGRAM_API_ID || '').trim());
  const apiHash = (process.env.ROSE_TELEGRAM_API_HASH || '').trim();
  const sourceChat = (process.env.ROSE_SOURCE_CHAT || '-1001127985395').trim();
  const sessionStr = fs.readFileSync(SESSION_FILE, 'utf8').trim();

  const client = new TelegramClient(new StringSession(sessionStr), apiId, apiHash, {
    connectionRetries: 10,
    autoReconnect: true,
    timeout: 20,
  });

  await client.connect();
  const entity = await resolveSourceEntity(client, sourceChat);
  const sourceLabel = entity.title || entity.username || sourceChat;
  const sourceId = String(entity.id);

  const collected = [];
  let offsetId = 0;
  while (collected.length < limit) {
    const batchSize = Math.min(100, limit - collected.length);
    const msgs = await client.getMessages(entity, { limit: batchSize, offsetId });
    if (!msgs || msgs.length === 0) break;
    for (const m of msgs) {
      collected.push(m);
    }
    offsetId = msgs[msgs.length - 1].id;
    if (msgs.length < batchSize) break;
  }

  console.log(`[Fetch] Retrieved metadata for ${collected.length} messages (#${collected[collected.length - 1]?.id} -> #${collected[0]?.id})`);
  let downloadedPhotos = 0;
  let skippedCached = 0;

  for (const m of collected.reverse()) {
    const existing = findExistingRecord(m.id);
    if (existing && (!existing.hasPhoto || (existing.mediaFile && fs.existsSync(existing.mediaFile)))) {
      skippedCached++;
      continue;
    }
    const dt = new Date((m.date || 0) * 1000);
    const dayStr = dt.toISOString().slice(0, 10);
    const dayDir = path.join(BT_RAW_DIR, dayStr);
    ensureDir(dayDir);
    const jsonPath = path.join(dayDir, `msg_${m.id}.json`);
    const jpgPath = path.join(dayDir, `msg_${m.id}.jpg`);

    let mediaFile = null;
    if (m.media && m.photo) {
      try {
        const buf = await withTimeout(client.downloadMedia(m, {}), 15_000, `downloadMedia #${m.id}`);
        if (buf && Buffer.isBuffer(buf)) {
          fs.writeFileSync(jpgPath, buf);
          mediaFile = jpgPath;
          downloadedPhotos++;
          if (downloadedPhotos % 15 === 0) {
            console.log(`[Fetch] Downloaded ${downloadedPhotos} photos so far (now at #${m.id} ${dayStr})...`);
          }
        }
      } catch (err) {
        console.warn(`[Fetch] Photo download failed #${m.id}: ${err.message}`);
      }
    }

    const record = {
      id: m.id,
      dateIso: dt.toISOString(),
      sourceTitle: sourceLabel,
      sourceId,
      text: m.message || '',
      hasPhoto: Boolean(m.photo),
      mediaFile,
      replyToMsgId: m.replyTo?.replyToMsgId || null,
    };
    saveJson(jsonPath, record);
  }

  // Also resolve any missing reply parents referenced by backtest messages
  const allMsgs = loadAllRawMessages();
  const haveIds = new Set(allMsgs.map((r) => r.id));
  const missingParents = [...new Set(allMsgs.map((r) => r.replyToMsgId).filter((id) => id && !haveIds.has(id)))];
  if (missingParents.length > 0) {
    console.log(`[Fetch] Resolving ${missingParents.length} referenced parent messages...`);
    for (let i = 0; i < missingParents.length; i += 20) {
      const chunk = missingParents.slice(i, i + 20);
      const parents = await client.getMessages(entity, { ids: chunk });
      for (const m of parents || []) {
        if (!m || !m.id) continue;
        const dt = new Date((m.date || 0) * 1000);
        const dayStr = dt.toISOString().slice(0, 10);
        const dayDir = path.join(BT_RAW_DIR, dayStr);
        ensureDir(dayDir);
        const jpgPath = path.join(dayDir, `msg_${m.id}.jpg`);
        let mediaFile = null;
        if (m.media && m.photo && !fs.existsSync(jpgPath)) {
          try {
            const buf = await withTimeout(client.downloadMedia(m, {}), 15_000, `downloadParentMedia #${m.id}`);
            if (buf && Buffer.isBuffer(buf)) {
              fs.writeFileSync(jpgPath, buf);
              mediaFile = jpgPath;
            }
          } catch {}
        } else if (fs.existsSync(jpgPath)) {
          mediaFile = jpgPath;
        }
        saveJson(path.join(dayDir, `msg_${m.id}.json`), {
          id: m.id,
          dateIso: dt.toISOString(),
          sourceTitle: sourceLabel,
          sourceId,
          text: m.message || '',
          hasPhoto: Boolean(m.photo),
          mediaFile,
          replyToMsgId: m.replyTo?.replyToMsgId || null,
        });
      }
    }
  }

  await client.disconnect();
  console.log(`[Fetch] Done. Cached skipped=${skippedCached}, newly downloaded photos=${downloadedPhotos}.`);
}

let cachedFutSymbols = null;
async function getFutSymbols() {
  if (cachedFutSymbols) return cachedFutSymbols;
  const res = await fetch('https://fapi.binance.com/fapi/v1/exchangeInfo', { signal: AbortSignal.timeout(10_000) });
  const data = await res.json();
  const set = new Set();
  for (const s of data.symbols || []) {
    if (s.status === 'TRADING' && s.quoteAsset === 'USDT' && s.contractType === 'PERPETUAL') set.add(s.symbol);
  }
  cachedFutSymbols = set;
  return set;
}

async function resolveSym(sym) {
  if (!sym) return null;
  const clean = String(sym).toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!clean) return null;
  const set = await getFutSymbols();
  const cands = clean.endsWith('USDT') ? [clean, `1000${clean}`] : [`${clean}USDT`, `1000${clean}USDT`, clean];
  for (const c of cands) {
    if (set.has(c)) return c;
  }
  return null;
}

async function fetchHistoricalEntryPx(sym, dateIso) {
  const ts = Date.parse(dateIso);
  if (!Number.isFinite(ts)) return null;
  for (const interval of ['1h', '4h']) {
    try {
      const res = await fetch(
        `https://fapi.binance.com/fapi/v1/klines?symbol=${sym}&interval=${interval}&startTime=${ts - 3_600_000}&limit=2`,
        { signal: AbortSignal.timeout(8_000) }
      );
      if (res.ok) {
        const rows = await res.json();
        if (Array.isArray(rows) && rows.length > 0) {
          // pick candle containing or closest to ts
          const match = rows.find((r) => Number(r[0]) <= ts) || rows[0];
          return Number(match[4]);
        }
      }
    } catch {}
  }
  return null;
}

async function runHistoricalBacktest(minMsgId = 0) {
  const allMsgs = loadAllRawMessages().filter((m) => m.id >= minMsgId);
  const byId = new Map(allMsgs.map((m) => [m.id, m]));
  // Ensure old parent lookup works across live+backtest raw
  for (const m of loadAllRawMessages()) {
    if (!byId.has(m.id)) byId.set(m.id, m);
  }

  console.log(`[Backtest] Loaded ${allMsgs.length} chronological messages (#${allMsgs[0]?.id} ${allMsgs[0]?.dateIso?.slice(0, 10)} -> #${allMsgs[allMsgs.length - 1]?.id} ${allMsgs[allMsgs.length - 1]?.dateIso?.slice(0, 10)})`);

  const extractionsCache = loadJson(BT_EXTRACTIONS_PATH, {});
  let apiCalls = 0;
  let totalCostUsd = 0;

  const pendingMsgs = allMsgs.filter((m) => (m.text || m.hasPhoto) && !extractionsCache[String(m.id)]);
  console.log(`[Extract] Need LLM extraction for ${pendingMsgs.length}/${allMsgs.length} messages...`);

  const CONCURRENCY = 3;
  for (let i = 0; i < pendingMsgs.length; i += CONCURRENCY) {
    const chunk = pendingMsgs.slice(i, i + CONCURRENCY);
    await Promise.all(
      chunk.map(async (msg) => {
        const key = String(msg.id);
        const parentMsg = msg.replyToMsgId ? byId.get(msg.replyToMsgId) || null : null;
        const jevRes = await classifyWithJev({
          text: msg.text,
          hasPhoto: msg.hasPhoto,
          isReply: Boolean(parentMsg),
          parentText: parentMsg?.text || '',
        });

        let rawExtraction;
        let visionCost = 0;
        let visionModel = 'skipped_jev';
        if (!jevRes.isRelevant && !msg.hasPhoto) {
          rawExtraction = { isMarketRelevant: false, kind: 'noise', primarySymbol: null, bias: 'NEUTRAL' };
        } else {
          const visionRes = await extractRoseWithVision({
            msg,
            parentMsg,
            wikiContext: '(Historical replay mode — judge strictly from current post + image + replied parent)',
            jevResult: jevRes,
          });
          rawExtraction = visionRes.parsed;
          visionCost = visionRes.costUsd || 0;
          visionModel = visionRes.model;
        }

        apiCalls++;
        totalCostUsd += (jevRes.costUsd || 0) + visionCost;
        extractionsCache[key] = {
          msgId: msg.id,
          dateIso: msg.dateIso,
          jev: { isRelevant: jevRes.isRelevant, kind: jevRes.kind },
          visionModel,
          rawExtraction,
          costUsd: Number(((jevRes.costUsd || 0) + visionCost).toFixed(6)),
        };
      })
    );
    if ((i + CONCURRENCY) % 15 === 0 || i + CONCURRENCY >= pendingMsgs.length) {
      saveJson(BT_EXTRACTIONS_PATH, extractionsCache);
      console.log(`[Extract] ${Math.min(i + CONCURRENCY, pendingMsgs.length)}/${pendingMsgs.length} processed (${apiCalls} LLM calls, $${totalCostUsd.toFixed(4)})`);
    }
  }
  saveJson(BT_EXTRACTIONS_PATH, extractionsCache);
  console.log(`[Extract] Complete. New LLM calls=${apiCalls}, batch cost=$${totalCostUsd.toFixed(4)}`);

  const ledger = {
    version: 2,
    source: 'rose-backtest',
    createdAt: new Date().toISOString(),
    stats: {},
    signals: [],
    reEntries: [],
  };

  let droppedNoSym = 0;
  let droppedNoHistPx = 0;

  for (const msg of allMsgs) {
    const rec = extractionsCache[String(msg.id)];
    if (!rec?.rawExtraction?.isMarketRelevant) continue;
    const parentMsg = msg.replyToMsgId ? byId.get(msg.replyToMsgId) || null : null;
    const resolvedSym = await resolveSym(rec.rawExtraction.primarySymbol);
    const histPx = resolvedSym ? await fetchHistoricalEntryPx(resolvedSym, msg.dateIso) : null;
    if (rec.rawExtraction.kind === 'directional_call' && !resolvedSym) droppedNoSym++;
    if (resolvedSym && !histPx) droppedNoHistPx++;

    const crossCheck = {
      resolvedSymbol: resolvedSym,
      snapshot: histPx ? { symbol: resolvedSym, price: histPx } : null,
      historicalEntryPrice: histPx,
      regime: 'unknown',
      alignment: 'THAM_KHAO',
    };

    const reconciled = reconcileExtractionWithMarket(rec.rawExtraction, crossCheck, { msg, parentMsg });
    upsertShadowSignal(ledger, { msg, extraction: reconciled, crossCheck });
  }

  console.log(`[Backtest] Upserted ${ledger.signals.filter((s) => !s.isFollowUp).length} primary signals (${ledger.signals.filter((s) => s.isFollowUp).length} follow-ups). Dropped: noSym=${droppedNoSym}, noHistPx=${droppedNoHistPx}. Grading against Binance Futures klines...`);

  await gradeActiveSignals(ledger, {});
  saveJson(BT_LEDGER_PATH, ledger);

  // Build detailed retrospective report
  const primary = ledger.signals.filter((s) => !s.isFollowUp);
  const closed = primary.filter((s) => s.status === 'CLOSED');
  const active = primary.filter((s) => s.status === 'ACTIVE');
  const swingClosed = closed.filter((s) => s.horizon === 'SWING');
  const ltClosed = closed.filter((s) => s.horizon === 'LONG_TERM');

  const calcMetrics = (arr) => {
    const wins = arr.filter((x) => (x.netPnlUsd || 0) > 0);
    const losses = arr.filter((x) => (x.netPnlUsd || 0) <= 0);
    const grossWin = wins.reduce((a, b) => a + (b.netPnlUsd || 0), 0);
    const grossLoss = Math.abs(losses.reduce((a, b) => a + (b.netPnlUsd || 0), 0));
    const netUsd = arr.reduce((a, b) => a + (b.netPnlUsd || 0), 0);
    let eq = 0, peak = 0, maxDd = 0;
    const chronological = [...arr].sort((a, b) => Date.parse(a.closedAt || a.createdAt) - Date.parse(b.closedAt || b.createdAt));
    for (const t of chronological) {
      eq += t.netPnlUsd || 0;
      if (eq > peak) peak = eq;
      if (peak - eq > maxDd) maxDd = peak - eq;
    }
    const sortedWins = [...wins].sort((a, b) => (b.netPnlUsd || 0) - (a.netPnlUsd || 0));
    const top2Usd = sortedWins.slice(0, 2).reduce((a, b) => a + (b.netPnlUsd || 0), 0);
    return {
      count: arr.length,
      wins: wins.length,
      losses: losses.length,
      winRatePct: arr.length ? Number(((wins.length / arr.length) * 100).toFixed(1)) : 0,
      pf: grossLoss > 0 ? Number((grossWin / grossLoss).toFixed(2)) : grossWin > 0 ? 999 : 0,
      netUsd: Number(netUsd.toFixed(2)),
      noTop2NetUsd: Number((netUsd - top2Usd).toFixed(2)),
      maxDdUsd: Number(maxDd.toFixed(2)),
    };
  };

  const pbClosed = primary.map((s) => s.pullback).filter((p) => p && p.status === 'CLOSED');
  const reClosed = (ledger.reEntries || []).filter((r) => r.status === 'CLOSED');

  const report = {
    windowStart: allMsgs[0]?.dateIso,
    windowEnd: allMsgs[allMsgs.length - 1]?.dateIso,
    totalRawMsgs: allMsgs.length,
    primarySignals: primary.length,
    followUps: ledger.signals.filter((s) => s.isFollowUp).length,
    activeCount: active.length,
    activeFloatingUsd: Number(active.reduce((a, s) => a + (s.livePnlPct || 0), 0).toFixed(2)),
    closedAll: calcMetrics(closed),
    closedSwing: calcMetrics(swingClosed),
    closedLongTerm: calcMetrics(ltClosed),
    pullbackClosed: calcMetrics(pbClosed),
    pullbackActiveCount: primary.map((s) => s.pullback).filter((p) => p && p.status === 'ACTIVE').length,
    pullbackActiveFloatingUsd: Number(
      primary
        .map((s) => s.pullback)
        .filter((p) => p && p.status === 'ACTIVE')
        .reduce((a, p) => a + (p.livePnlPct || 0), 0)
        .toFixed(2)
    ),
    reEntryStats: ledger.stats.reEntries,
    reEntryClosed: calcMetrics(reClosed),
    closedList: closed.map((s) => ({
      msgId: s.msgId,
      date: s.createdAt.slice(0, 10),
      sym: s.symbol.replace(/USDT$/, ''),
      bias: s.bias,
      horizon: s.horizon,
      entry: s.entryPrice,
      exit: s.exitPrice,
      reason: s.closeReason,
      netPct: s.netPnlPct,
    })),
  };

  saveJson(BT_REPORT_PATH, report);
  console.log('\n=== BACKTEST REPORT ===');
  console.log(JSON.stringify(report, null, 2));
}

async function main() {
  const args = process.argv.slice(2);
  const doFetch = args.includes('--fetch');
  const doRun = args.includes('--run');
  const limitIdx = args.indexOf('--limit');
  const limit = limitIdx >= 0 ? Number(args[limitIdx + 1]) || 220 : 220;
  const minIdIdx = args.indexOf('--min-id');
  const minMsgId = minIdIdx >= 0 ? Number(args[minIdIdx + 1]) || 0 : 0;

  if (!doFetch && !doRun) {
    console.log('Usage: node scripts/backtest-rose-historical.js [--fetch --limit 220] [--run --min-id 0]');
    process.exit(0);
  }
  if (doFetch) {
    await fetchHistoricalArchive(limit);
  }
  if (doRun) {
    await runHistoricalBacktest(minMsgId);
  }
}

main().catch((err) => {
  console.error('[Backtest] Fatal error:', err);
  process.exit(1);
});
