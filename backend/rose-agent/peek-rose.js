#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');

const ROOT = path.resolve(__dirname, '..');
require('dotenv').config({ path: path.join(ROOT, '.env') });

const BRAIN_DIR = path.join(ROOT, 'data', 'rose-brain');
const SESSION_FILE = path.join(BRAIN_DIR, '.rose.session');

async function resolveSourceEntity(client, sourceChat) {
  if (/^-?\d+$/.test(sourceChat)) {
    const dialogs = await client.getDialogs({ limit: 100 });
    const match = dialogs.find((d) => String(d.id) === sourceChat);
    if (match && match.entity) return match.entity;
    return client.getEntity(Number(sourceChat));
  }
  try {
    return await client.getEntity(sourceChat);
  } catch {
    const dialogs = await client.getDialogs({ limit: 100 });
    const lower = sourceChat.toLowerCase();
    const match = dialogs.find(
      (d) =>
        (d.entity?.username && d.entity.username.toLowerCase() === lower) ||
        (d.title && d.title.toLowerCase().includes(lower))
    );
    if (match && match.entity) return match.entity;
    throw new Error(`Cannot resolve source chat "${sourceChat}"`);
  }
}

async function main() {
  const limit = Math.max(1, Math.min(50, Number(process.argv[2] || 15)));
  const apiId = Number((process.env.ROSE_TELEGRAM_API_ID || '').trim());
  const apiHash = (process.env.ROSE_TELEGRAM_API_HASH || '').trim();
  const sourceChat = (process.env.ROSE_SOURCE_CHAT || '-1001127985395').trim();

  if (!fs.existsSync(SESSION_FILE)) {
    console.error('Session file missing. Run: node /home/ubuntu/chuyen-gia-crypto/backend/rose-agent/auth-rose.js --qr');
    process.exit(1);
  }
  const sessionStr = fs.readFileSync(SESSION_FILE, 'utf8').trim();
  const client = new TelegramClient(new StringSession(sessionStr), apiId, apiHash, {
    connectionRetries: 5,
  });

  await client.connect();
  const entity = await resolveSourceEntity(client, sourceChat);
  const label = entity.title || entity.username || sourceChat;
  const msgs = await client.getMessages(entity, { limit });

  const summary = [];
  for (const m of msgs.reverse()) {
    const dt = new Date((m.date || 0) * 1000);
    const dayStr = dt.toISOString().slice(0, 10);
    const dayDir = path.join(BRAIN_DIR, 'raw', dayStr);
    fs.mkdirSync(dayDir, { recursive: true });

    let mediaFile = null;
    if (m.media && m.photo) {
      const jpgPath = path.join(dayDir, `msg_${m.id}.jpg`);
      if (!fs.existsSync(jpgPath)) {
        const buf = await client.downloadMedia(m, {});
        if (buf && Buffer.isBuffer(buf)) {
          fs.writeFileSync(jpgPath, buf);
        }
      }
      if (fs.existsSync(jpgPath)) mediaFile = jpgPath;
    }

    const record = {
      id: m.id,
      dateIso: dt.toISOString(),
      sourceTitle: label,
      sourceId: String(entity.id),
      text: m.message || '',
      hasPhoto: Boolean(m.photo),
      mediaFile,
      replyToMsgId: m.replyTo?.replyToMsgId || null,
    };
    const jsonPath = path.join(dayDir, `msg_${m.id}.json`);
    if (!fs.existsSync(jsonPath)) {
      fs.writeFileSync(jsonPath, JSON.stringify(record, null, 2));
    }

    summary.push({
      id: m.id,
      date: dt.toISOString().slice(0, 16).replace('T', ' '),
      hasPhoto: record.hasPhoto,
      preview: (record.text || '').replace(/\s+/g, ' ').slice(0, 110),
    });
  }

  console.log(`Fetched ${summary.length} messages from "${label}" (id=${entity.id}):`);
  for (const item of summary) {
    console.log(`#${item.id} [${item.date}] ${item.hasPhoto ? '[IMG] ' : ''}${item.preview}`);
  }
  await client.disconnect();
  process.exit(0);
}

main().catch((err) => {
  console.error('Peek error:', err.message);
  process.exit(1);
});
