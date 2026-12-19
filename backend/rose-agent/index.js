#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { NewMessage } = require('telegram/events');

const ROOT = path.resolve(__dirname, '..');
require('dotenv').config({ path: path.join(ROOT, '.env') });

const { classifyWithJev, extractRoseWithVision } = require('./lib/openrouter');
const { readWikiContext, recordAnalysisToWiki, recordOutcomeToWiki } = require('./lib/wiki');
const {
  loadLedger,
  saveLedger,
  loadProcessedIds,
  saveProcessedIds,
  buildCrossCheck,
  reconcileExtractionWithMarket,
  upsertShadowSignal,
  gradeActiveSignals,
} = require('./lib/shadow');
const {
  sendTelegramMessage,
  sendTelegramPhoto,
  sendRoseOriginalPost,
  formatRoseAnalysisNotice,
  formatRoseReEntryNotice,
} = require('./lib/telegram-notify');

const BRAIN_DIR = path.join(ROOT, 'data', 'rose-brain');
const SESSION_FILE = path.join(BRAIN_DIR, '.rose.session');
const PENDING_NOTIFY_PATH = path.join(BRAIN_DIR, 'pending-notify.json');

// Last queue step entered; logged by the watchdog so a hung step can be identified instead of guessed.
const stage = { name: 'startup', since: Date.now() };
function setStage(name) {
  stage.name = name;
  stage.since = Date.now();
}

function loadPendingNotifies() {
  if (!fs.existsSync(PENDING_NOTIFY_PATH)) return [];
  try {
    const arr = JSON.parse(fs.readFileSync(PENDING_NOTIFY_PATH, 'utf8'));
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

const MAX_PENDING_NOTIFIES = 200;

function savePendingNotifies(items) {
  fs.mkdirSync(path.dirname(PENDING_NOTIFY_PATH), { recursive: true });
  const all = items || [];
  if (all.length > MAX_PENDING_NOTIFIES) {
    console.warn(`[RoseAgent] Pending notify queue full: dropping ${all.length - MAX_PENDING_NOTIFIES} oldest item(s).`);
  }
  const trimmed = all.slice(-MAX_PENDING_NOTIFIES);
  fs.writeFileSync(PENDING_NOTIFY_PATH, JSON.stringify(trimmed, null, 2) + '\n', 'utf8');
}

function queuePendingNotify(item) {
  const list = loadPendingNotifies();
  list.push({ ...item, queuedAt: new Date().toISOString() });
  savePendingNotifies(list);
}

// Queue flush uses a single fast attempt per item: the item stays queued on failure and the next 2-minute poll
// retries it, so a Telegram outage no longer blocks the poll loop for ~70s per item (4 attempts + backoff).
const FLUSH_SEND_OPTS = { attempts: 1 };

async function flushPendingNotifies() {
  const list = loadPendingNotifies();
  if (list.length === 0) return;
  const remaining = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    let ok = false;
    try {
      if (item.kind === 'original') {
        ok = await sendRoseOriginalPost(
          { msg: item.msg, parentMsg: item.parentMsg || null },
          {
            sendPhotoFn: (file, caption) => sendTelegramPhoto(file, caption, FLUSH_SEND_OPTS),
            sendMessageFn: (text) => sendTelegramMessage(text, FLUSH_SEND_OPTS),
          }
        );
      } else if (item.kind === 'text' && item.text) {
        ok = await sendTelegramMessage(item.text, FLUSH_SEND_OPTS);
      } else {
        ok = true;
      }
    } catch {
      ok = false;
    }
    if (!ok) {
      remaining.push(...list.slice(i));
      break;
    }
  }
  savePendingNotifies(remaining);
}

/** Re-entry (SPAWNED/FILLED/CLOSED/MISSED) notices: queue on failure instead of dropping them. */
async function notifyReEntryEvents(events) {
  for (const evt of events || []) {
    const text = formatRoseReEntryNotice(evt);
    if (!text) continue;
    const ok = await sendTelegramMessage(text);
    if (!ok) queuePendingNotify({ kind: 'text', text });
  }
}

function withTimeout(promise, ms, label) {
  let timerId;
  const timeout = new Promise((_, reject) => {
    timerId = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timerId));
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

async function persistRawMessage(client, m, sourceLabel, sourceId) {
  const dt = new Date((m.date || Math.floor(Date.now() / 1000)) * 1000);
  const dayStr = dt.toISOString().slice(0, 10);
  const dayDir = path.join(BRAIN_DIR, 'raw', dayStr);
  fs.mkdirSync(dayDir, { recursive: true });

  const jsonPath = path.join(dayDir, `msg_${m.id}.json`);
  const jpgPath = path.join(dayDir, `msg_${m.id}.jpg`);

  if (fs.existsSync(jsonPath)) {
    const existing = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    if (existing.hasPhoto && !existing.mediaFile && fs.existsSync(jpgPath)) {
      existing.mediaFile = jpgPath;
    }
    return existing;
  }

  let mediaFile = null;
  if (m.media && m.photo) {
    try {
      const buf = await withTimeout(client.downloadMedia(m, {}), 25_000, `downloadMedia #${m.id}`);
      if (buf && Buffer.isBuffer(buf)) {
        fs.writeFileSync(jpgPath, buf);
        mediaFile = jpgPath;
      }
    } catch (err) {
      console.warn(`[RoseAgent] Failed downloading photo for #${m.id}:`, err.message);
    }
  }

  const record = {
    id: m.id,
    dateIso: dt.toISOString(),
    sourceTitle: sourceLabel,
    sourceId: String(sourceId),
    text: m.message || '',
    hasPhoto: Boolean(m.photo),
    mediaFile,
    replyToMsgId: m.replyTo?.replyToMsgId || null,
  };
  fs.writeFileSync(jsonPath, JSON.stringify(record, null, 2));
  return record;
}

function findRawRecordById(msgId) {
  const rawRoot = path.join(BRAIN_DIR, 'raw');
  if (!fs.existsSync(rawRoot)) return null;
  for (const day of fs.readdirSync(rawRoot)) {
    const p = path.join(rawRoot, day, `msg_${msgId}.json`);
    if (fs.existsSync(p)) {
      try {
        return JSON.parse(fs.readFileSync(p, 'utf8'));
      } catch {
        return null;
      }
    }
  }
  return null;
}

async function resolveParentMessage(client, entity, sourceLabel, sourceId, replyToMsgId) {
  if (!replyToMsgId) return null;
  const cached = findRawRecordById(replyToMsgId);
  if (cached && (!cached.hasPhoto || (cached.mediaFile && fs.existsSync(cached.mediaFile)))) {
    return cached;
  }
  try {
    const [parent] = await withTimeout(client.getMessages(entity, { ids: [replyToMsgId] }), 20_000, `getParent #${replyToMsgId}`);
    if (parent) {
      return await persistRawMessage(client, parent, sourceLabel, sourceId);
    }
  } catch (err) {
    console.warn(`[RoseAgent] Failed fetching parent #${replyToMsgId}:`, err.message);
  }
  return cached;
}

async function processSingleMessage(client, entity, sourceLabel, sourceId, m, options = { notifyTelegram: true }) {
  const processedIds = loadProcessedIds();
  if (processedIds.has(m.id)) return;

  const msg = await persistRawMessage(client, m, sourceLabel, sourceId);
  if (!msg.text && !msg.hasPhoto) {
    processedIds.add(m.id);
    saveProcessedIds(processedIds);
    return;
  }
  setStage(`msg#${m.id}:parent`);
  const parentMsg = await resolveParentMessage(client, entity, sourceLabel, sourceId, msg.replyToMsgId);

  setStage(`msg#${msg.id}:jev`);
  const jevRes = await classifyWithJev({
    text: msg.text,
    hasPhoto: msg.hasPhoto,
    isReply: Boolean(parentMsg),
    parentText: parentMsg?.text || '',
  });
  console.log(`[RoseAgent] #${msg.id} Jev gate: relevant=${jevRes.isRelevant}, kind=${jevRes.kind}, ok=${jevRes.ok}`);

  const guessSymbols = [];
  const combinedText = `${msg.text || ''} ${parentMsg?.text || ''}`;
  for (const match of combinedText.matchAll(/#([A-Za-z0-9]{2,12})\b/g)) {
    guessSymbols.push(match[1].toUpperCase());
  }
  const wikiContext = readWikiContext(guessSymbols);

  setStage(`msg#${msg.id}:vision`);
  const visionRes = await extractRoseWithVision({ msg, parentMsg, wikiContext, jevResult: jevRes });
  const rawExtraction = visionRes.parsed;
  const ledger = loadLedger();
  setStage(`msg#${msg.id}:crosscheck`);
  const crossCheck = await buildCrossCheck(rawExtraction, msg.dateIso);
  const extraction = reconcileExtractionWithMarket(rawExtraction, crossCheck, { msg, parentMsg });
  console.log(
    `[RoseAgent] #${msg.id} Vision (${visionRes.model}): rel=${extraction.isMarketRelevant}, sym=${extraction.primarySymbol}, bias=${extraction.bias}, kind=${extraction.kind}, ref=${extraction.entryRef}`
  );

  const addedShadow = extraction.isMarketRelevant
    ? upsertShadowSignal(ledger, { msg, extraction, crossCheck })
    : null;

  if (extraction.isMarketRelevant) {
    saveLedger(ledger);
    recordAnalysisToWiki({ msg, parentMsg, extraction, crossCheck, ledger });
  }

  processedIds.add(m.id);
  saveProcessedIds(processedIds);

  if (options.notifyTelegram) {
    setStage(`msg#${msg.id}:notify`);
    const origOk = await sendRoseOriginalPost({ msg, parentMsg });
    if (!origOk && (msg.text || msg.mediaFile || parentMsg?.mediaFile)) {
      queuePendingNotify({ kind: 'original', msg, parentMsg });
    }
    const notice = formatRoseAnalysisNotice({
      msg,
      parentMsg,
      extraction,
      crossCheck,
      addedShadow,
      skipRawSnippet: true,
    });
    const noteOk = await sendTelegramMessage(notice);
    if (!noteOk && notice) {
      queuePendingNotify({ kind: 'text', text: notice });
    }
  }
}

async function main() {
  const apiId = Number((process.env.ROSE_TELEGRAM_API_ID || '').trim());
  const apiHash = (process.env.ROSE_TELEGRAM_API_HASH || '').trim();
  const sourceChat = (process.env.ROSE_SOURCE_CHAT || '-1001127985395').trim();
  const backfillOnly = process.argv.includes('--backfill-only');
  const catchupNotify = process.argv.includes('--catchup-notify');

  if (!fs.existsSync(SESSION_FILE)) {
    console.error('[RoseAgent] Missing .rose.session. Authenticate first.');
    process.exit(1);
  }

  const sessionStr = fs.readFileSync(SESSION_FILE, 'utf8').trim();
  const client = new TelegramClient(new StringSession(sessionStr), apiId, apiHash, {
    connectionRetries: 20,
    autoReconnect: true,
    timeout: 20,
  });

  await client.connect();
  const entity = await resolveSourceEntity(client, sourceChat);
  const sourceLabel = entity.title || entity.username || sourceChat;
  const sourceId = String(entity.id);
  const sourceChatApiId = `-100${sourceId}`.replace(/^-100-100/, '-100');

  console.log(`[RoseAgent] Connected read-only to "${sourceLabel}" (id=${sourceId})`);

  // Silent initial backfill for old messages, but still notify recent messages (<20m) that arrived during a restart
  const initialMsgs = await withTimeout(client.getMessages(entity, { limit: 10 }), 20_000, 'initial getMessages');
  for (const m of initialMsgs.reverse()) {
    try {
      const isRecent = Date.now() - (m.date || 0) * 1000 < 20 * 60_000;
      await processSingleMessage(client, entity, sourceLabel, sourceId, m, { notifyTelegram: catchupNotify || isRecent });
    } catch (err) {
      console.error(`[RoseAgent] Backfill error on #${m.id}:`, err.message);
    }
  }
  await flushPendingNotifies();

  // Run initial Shadow grading pass
  const ledgerInit = loadLedger();
  const reEventsInit = [];
  const changedInit = await gradeActiveSignals(ledgerInit, {
    onClosed: (closedSig) => recordOutcomeToWiki(closedSig, ledgerInit),
    onReEntryEvent: (evt) => reEventsInit.push(evt),
  });
  if (changedInit) saveLedger(ledgerInit);
  await notifyReEntryEvents(reEventsInit);

  if (backfillOnly) {
    console.log('[RoseAgent] Backfill-only run complete.');
    await client.disconnect();
    process.exit(0);
  }

  let processing = Promise.resolve();
  const enqueue = (fn) => {
    processing = processing.then(fn).catch((err) => {
      console.error('[RoseAgent] Queue error:', err.message);
    });
  };

  // Real-time MTProto NewMessage listener (strictly filtered inside handler to avoid GramJS _intoIdSet object bug)
  client.addEventHandler((event) => {
    const m = event.message;
    if (!m) return;
    const chatId = String(event.chatId || m.peerId?.channelId || '');
    if (chatId !== sourceId && chatId !== sourceChatApiId) return;
    enqueue(() => processSingleMessage(client, entity, sourceLabel, sourceId, m, { notifyTelegram: true }));
  }, new NewMessage({}));

  // 2-minute safety catch-up poll + Shadow outcome grader + hung-socket watchdog
  let lastPollOkAt = Date.now();
  let pollQueued = false;
  const timer = setInterval(() => {
    if (Date.now() - lastPollOkAt > 10 * 60_000) {
      console.error(
        `[RoseAgent] Watchdog: no healthy Telegram poll for >10m (stuck stage=${stage.name} for ${Math.round(
          (Date.now() - stage.since) / 1000
        )}s, client.connected=${client.connected}) — exiting for PM2 restart.`
      );
      process.exit(1);
    }
    if (pollQueued) return;
    pollQueued = true;
    enqueue(async () => {
      try {
        setStage('poll:connect');
        if (!client.connected) {
          await withTimeout(client.connect(), 15_000, 'reconnect');
        }
        setStage('poll:flush');
        await flushPendingNotifies();
        setStage('poll:getMessages');
        const recent = await withTimeout(client.getMessages(entity, { limit: 5 }), 20_000, 'poll getMessages');
        for (const m of recent.reverse()) {
          await processSingleMessage(client, entity, sourceLabel, sourceId, m, { notifyTelegram: true });
        }
        setStage('poll:grade');
        const ledger = loadLedger();
        const reEvents = [];
        const changed = await gradeActiveSignals(ledger, {
          onClosed: (closedSig) => recordOutcomeToWiki(closedSig, ledger),
          onReEntryEvent: (evt) => reEvents.push(evt),
        });
        if (changed) saveLedger(ledger);
        await notifyReEntryEvents(reEvents);
        lastPollOkAt = Date.now();
        setStage('idle');
      } catch (err) {
        console.warn('[RoseAgent] Poll error:', err instanceof Error ? err.message : err);
      } finally {
        pollQueued = false;
      }
    });
  }, 2 * 60_000);

  const shutdown = async () => {
    clearInterval(timer);
    console.log('[RoseAgent] Shutting down cleanly...');
    try {
      await client.disconnect();
    } catch {}
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[RoseAgent] Fatal startup error:', err);
  process.exit(1);
});
