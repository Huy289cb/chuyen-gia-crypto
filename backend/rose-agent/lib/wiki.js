'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const BRAIN_DIR = path.join(ROOT, 'data', 'rose-brain');
const WIKI_DIR = path.join(BRAIN_DIR, 'wiki');
const COINS_DIR = path.join(WIKI_DIR, 'coins');
const SOURCES_DIR = path.join(WIKI_DIR, 'sources');

function atomicWrite(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, filePath);
}

function safeRead(filePath, maxChars = 1500) {
  if (!fs.existsSync(filePath)) return '';
  const txt = fs.readFileSync(filePath, 'utf8');
  if (txt.length <= maxChars) return txt;
  return txt.slice(0, maxChars) + '\n...(truncated)';
}

function normalizeSymbolShort(sym) {
  if (!sym) return null;
  return String(sym).toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/USDT$/, '') || null;
}

function readWikiContext(candidateSymbols = []) {
  const parts = [];
  const roseSummary = safeRead(path.join(SOURCES_DIR, 'rose.md'), 1400);
  if (roseSummary) {
    parts.push('[wiki/sources/rose.md]\n' + roseSummary);
  }
  const seen = new Set();
  for (const rawSym of candidateSymbols) {
    const shortSym = normalizeSymbolShort(rawSym);
    if (!shortSym || seen.has(shortSym)) continue;
    seen.add(shortSym);
    const coinPath = path.join(COINS_DIR, `${shortSym}.md`);
    const content = safeRead(coinPath, 900);
    if (content) {
      parts.push(`[wiki/coins/${shortSym}.md]\n` + content);
    }
    if (seen.size >= 2) break;
  }
  return parts.join('\n\n');
}

function appendWikiLog(operation, summary) {
  const logPath = path.join(WIKI_DIR, 'log.md');
  const existing = fs.existsSync(logPath)
    ? fs.readFileSync(logPath, 'utf8')
    : '# Rose Second Brain — Activity Log\n';
  const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const entry = `\n## [${stamp} UTC] ${operation} | ${summary}\n`;
  atomicWrite(logPath, existing.trimEnd() + '\n' + entry);
}

function rebuildIndex(ledger) {
  fs.mkdirSync(COINS_DIR, { recursive: true });
  const coinFiles = fs
    .readdirSync(COINS_DIR)
    .filter((f) => f.endsWith('.md'))
    .sort();
  const s = ledger?.stats || {};
  const lines = [
    '# Rose Second Brain — Index',
    '',
    `- Last Updated: ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`,
    `- Source Channel: \`Rose 🌹\` ([[sources/rose]])`,
    `- Tracked Directional Signals: \`${s.totalSignals || 0}\` (Closed: \`${s.closed || 0}\`, Wins: \`${s.wins || 0}\`, Losses: \`${s.losses || 0}\`, Net: \`${Number(s.netPnlUsd || 0).toFixed(2)} USDT\`)`,
    '',
    '## Sources',
    '- [[sources/rose]] — Performance breakdown & BTC regime alignment.',
    '',
    '## Coins',
  ];
  if (coinFiles.length === 0) {
    lines.push('*(Auto-populated as signals arrive)*');
  } else {
    for (const f of coinFiles) {
      const name = f.replace(/\.md$/, '');
      lines.push(`- [[coins/${name}]]`);
    }
  }
  atomicWrite(path.join(WIKI_DIR, 'index.md'), lines.join('\n') + '\n');
}

function rebuildRoseSourcePage(ledger) {
  const s = ledger?.stats || {};
  const closed = Number(s.closed || 0);
  const wins = Number(s.wins || 0);
  const losses = Number(s.losses || 0);
  const wr = closed > 0 ? ((wins / closed) * 100).toFixed(1) + '%' : 'N/A';

  const signals = Array.isArray(ledger?.signals) ? ledger.signals : [];
  const primary = signals.filter((x) => !x.isFollowUp);
  const closedList = primary.filter((x) => x.status === 'CLOSED');
  const winSum = closedList.filter((x) => (x.netPnlUsd || 0) > 0).reduce((a, b) => a + (b.netPnlUsd || 0), 0);
  const lossSum = Math.abs(
    closedList.filter((x) => (x.netPnlUsd || 0) <= 0).reduce((a, b) => a + (b.netPnlUsd || 0), 0)
  );
  const pf = lossSum > 0 ? (winSum / lossSum).toFixed(2) : winSum > 0 ? 'INF' : 'N/A';

  const byRegime = {};
  for (const sig of closedList) {
    const reg = sig.turtleRegime || 'unknown';
    if (!byRegime[reg]) byRegime[reg] = { total: 0, wins: 0, pnl: 0 };
    byRegime[reg].total += 1;
    if ((sig.netPnlUsd || 0) > 0) byRegime[reg].wins += 1;
    byRegime[reg].pnl += sig.netPnlUsd || 0;
  }

  const lines = [
    '# Source Profile: Rose (`Rose 🌹` / `-1001127985395`)',
    '',
    '- Status: **Shadow Only (0 USDT live capital)**',
    '- Grading Rule: `0.055%` taker fee per side + `0.05%` slippage (`0.16%` total friction), directional evaluation at `24h / 72h / 7d` or chart target hit.',
    '',
    '## Performance Summary',
    `- Total Tracked Calls: \`${s.totalSignals || 0}\` (Active: \`${s.active || 0}\`, Closed: \`${closed}\`)`,
    `- Wins / Losses: \`${wins} / ${losses}\` (Win Rate: \`${wr}\`)`,
    `- Profit Factor: \`${pf}\``,
    `- Simulated Net PnL ($100/signal): \`${Number(s.netPnlUsd || 0) >= 0 ? '+' : ''}${Number(s.netPnlUsd || 0).toFixed(2)} USDT\``,
    '',
    '## Performance by Turtle BTC Regime',
  ];

  const regEntries = Object.entries(byRegime);
  if (regEntries.length === 0) {
    lines.push('*(Pending closed shadow outcomes)*');
  } else {
    for (const [reg, st] of regEntries) {
      lines.push(`- \`${reg}\`: ${st.wins}/${st.total} wins | Net \`${st.pnl >= 0 ? '+' : ''}${st.pnl.toFixed(2)} USDT\``);
    }
  }

  lines.push('', '## Recent Calls');
  const recent = signals.slice(-8).reverse();
  if (recent.length === 0) {
    lines.push('*(None yet)*');
  } else {
    for (const r of recent) {
      const outcomeStr = r.status === 'CLOSED'
        ? `Closed (${r.closeReason}: ${r.netPnlPct >= 0 ? '+' : ''}${Number(r.netPnlPct || 0).toFixed(2)}%)`
        : r.status === 'FOLLOW_UP' || r.isFollowUp
        ? `Follow-up (#${r.parentSignalMsgId || '?'}, Entry ${r.entryPrice})`
        : `Active (Entry ${r.entryPrice})`;
      lines.push(`- [${(r.createdAt || '').slice(0, 10)}] [[coins/${normalizeSymbolShort(r.symbol)}]] ${r.bias} — ${outcomeStr} | ${r.summaryVi || ''}`);
    }
  }

  atomicWrite(path.join(SOURCES_DIR, 'rose.md'), lines.join('\n') + '\n');
}

const NON_CRYPTO_NOISE = new Set(['USD', 'USDT', 'USDC', 'TSLA', 'SPY', 'QQQ', 'NVDA']);

function recordAnalysisToWiki({ msg, parentMsg, extraction, crossCheck, ledger }) {
  const targets = [];
  const primary = normalizeSymbolShort(extraction.primarySymbol);
  if (primary && !NON_CRYPTO_NOISE.has(primary)) targets.push(primary);
  for (const s of extraction.symbols || []) {
    const shortS = normalizeSymbolShort(s);
    if (shortS && !NON_CRYPTO_NOISE.has(shortS) && !targets.includes(shortS)) targets.push(shortS);
  }
  if (targets.length === 0) targets.push('MARKET');

  for (const shortSym of targets.slice(0, 3)) {
    const coinPath = path.join(COINS_DIR, `${shortSym}.md`);
    let existing = fs.existsSync(coinPath)
      ? fs.readFileSync(coinPath, 'utf8')
      : `# ${shortSym} — Rose Second Brain Memory\n\n- Source: [[sources/rose]]\n\n## Timeline\n`;

    if (existing.includes(`**#${msg.id}**`)) continue;

    const dateTag = (msg.dateIso || new Date().toISOString()).slice(0, 16).replace('T', ' ');
    const targetTxt =
      extraction.targetLow || extraction.targetHigh
        ? ` | Target: ${extraction.targetLow ?? '?'}–${extraction.targetHigh ?? '?'}`
        : '';
    const refTxt = extraction.entryRef ? ` | Ref: ${extraction.entryRef}` : '';
    const replyTxt = parentMsg ? ` (Reply to #${parentMsg.id})` : '';
    const turtleTxt = crossCheck?.regime ? ` | Turtle BTC: ${crossCheck.regime}` : '';

    const block = [
      `- **#${msg.id}** [${dateTag} UTC]${replyTxt} **${extraction.bias}** (${extraction.kind}, tf=${extraction.timeframe || 'N/A'}${refTxt}${targetTxt}${turtleTxt})`,
      `  - ${extraction.summaryVi || ''}`,
      extraction.reasoningVi ? `  - *Note*: ${extraction.reasoningVi}` : null,
    ]
      .filter(Boolean)
      .join('\n');

    atomicWrite(coinPath, existing.trimEnd() + '\n' + block + '\n');
  }

  rebuildRoseSourcePage(ledger);
  rebuildIndex(ledger);
  appendWikiLog(
    parentMsg ? 'THREAD_UPDATE' : 'INGEST',
    `#${msg.id} ${targets.join(',')} (${extraction.bias}): ${(extraction.summaryVi || '').slice(0, 90)}`
  );
}

function recordOutcomeToWiki(signal, ledger) {
  const shortSym = normalizeSymbolShort(signal.symbol) || 'MARKET';
  const coinPath = path.join(COINS_DIR, `${shortSym}.md`);
  if (fs.existsSync(coinPath)) {
    const existing = fs.readFileSync(coinPath, 'utf8');
    const pnlTxt = `${signal.netPnlPct >= 0 ? '+' : ''}${Number(signal.netPnlPct).toFixed(2)}% ($${Number(signal.netPnlUsd).toFixed(2)})`;
    const line = `- **SHADOW CLOSE #${signal.msgId}** [${(signal.closedAt || '').slice(0, 16).replace('T', ' ')} UTC] ${signal.bias} -> **${signal.closeReason}** | Net: ${pnlTxt} (Entry ${signal.entryPrice} -> Exit ${signal.exitPrice})`;
    atomicWrite(coinPath, existing.trimEnd() + '\n' + line + '\n');
  }
  rebuildRoseSourcePage(ledger);
  rebuildIndex(ledger);
  appendWikiLog('SHADOW_CLOSE', `#${signal.msgId} ${signal.symbol} ${signal.bias} -> ${signal.closeReason} (${signal.netPnlPct >= 0 ? '+' : ''}${Number(signal.netPnlPct).toFixed(2)}%)`);
}

module.exports = {
  readWikiContext,
  recordAnalysisToWiki,
  recordOutcomeToWiki,
  rebuildIndex,
  rebuildRoseSourcePage,
};
