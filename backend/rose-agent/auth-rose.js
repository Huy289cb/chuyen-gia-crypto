#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');
const qrcode = require('qrcode-terminal');

const ROOT = path.resolve(__dirname, '..');
require('dotenv').config({ path: path.join(ROOT, '.env') });

const SESSION_FILE = path.join(ROOT, 'data', 'rose-brain', '.rose.session');

function ask(question, hidden = false) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    if (!hidden) {
      rl.question(question, (ans) => {
        rl.close();
        resolve(ans.trim());
      });
      return;
    }
    const stdin = process.stdin;
    process.stdout.write(question);
    let value = '';
    const onData = (charBuf) => {
      const ch = charBuf.toString('utf8');
      if (ch === '\n' || ch === '\r' || ch === '\u0004') {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.removeListener('data', onData);
        process.stdout.write('\n');
        rl.close();
        resolve(value.trim());
      } else if (ch === '\u0003') {
        process.exit(1);
      } else if (ch === '\u007f' || ch === '\b') {
        value = value.slice(0, -1);
      } else {
        value += ch;
      }
    };
    stdin.resume();
    if (stdin.isTTY) stdin.setRawMode(true);
    stdin.on('data', onData);
  });
}

function normalizePhone(raw) {
  let cleaned = raw.replace(/[\s\-().]/g, '');
  if (cleaned.startsWith('00')) {
    cleaned = '+' + cleaned.slice(2);
  } else if (cleaned.startsWith('0') && cleaned.length >= 9 && cleaned.length <= 11) {
    cleaned = '+84' + cleaned.slice(1);
  } else if (cleaned.startsWith('840')) {
    cleaned = '+84' + cleaned.slice(3);
  } else if (cleaned.startsWith('+840')) {
    cleaned = '+84' + cleaned.slice(4);
  } else if (cleaned.startsWith('84') && !cleaned.startsWith('+')) {
    cleaned = '+' + cleaned;
  }
  return cleaned;
}

async function main() {
  const useQr = process.argv.includes('--qr');
  const apiId = Number((process.env.ROSE_TELEGRAM_API_ID || '').trim());
  const apiHash = (process.env.ROSE_TELEGRAM_API_HASH || '').trim();
  const sourceChat = (process.env.ROSE_SOURCE_CHAT || 'rose').trim();

  if (!Number.isInteger(apiId) || apiId <= 0 || !apiHash) {
    console.error('Missing ROSE_TELEGRAM_API_ID or ROSE_TELEGRAM_API_HASH in backend/.env');
    process.exit(1);
  }

  const existing = fs.existsSync(SESSION_FILE) ? fs.readFileSync(SESSION_FILE, 'utf8').trim() : '';
  const client = new TelegramClient(new StringSession(existing), apiId, apiHash, {
    connectionRetries: 5,
  });

  if (useQr) {
    await client.connect();
    await client.signInUserWithQrCode(
      { apiId, apiHash },
      {
        qrCode: async (code) => {
          const url = `tg://login?token=${code.token.toString('base64url')}`;
          console.clear();
          console.log('Scan this QR in Telegram App -> Settings -> Devices -> Link Desktop Device:\n');
          qrcode.generate(url, { small: true });
        },
        password: async () => ask('2FA Cloud Password (if enabled): ', true),
        onError: (err) => {
          console.error('QR Auth error:', err.message);
          return false;
        },
      }
    );
  } else {
    await client.start({
      phoneNumber: async () => {
        const raw = await ask('Phone number (e.g. +84912345678, NO zero after +84): ');
        const normalized = normalizePhone(raw);
        if (normalized !== raw) {
          console.log(`Normalized phone -> ${normalized}`);
        }
        return normalized;
      },
      password: async () => ask('2FA Cloud Password (leave blank if none): ', true),
      phoneCode: async () => ask('Telegram OTP code (5 digits): '),
      onError: (err) => console.error('Auth error:', err.message),
    });
  }

  const savedSession = client.session.save();
  fs.mkdirSync(path.dirname(SESSION_FILE), { recursive: true });
  fs.writeFileSync(SESSION_FILE, savedSession + '\n', { mode: 0o600 });
  fs.chmodSync(SESSION_FILE, 0o600);
  console.log(`Session saved securely (chmod 600) to ${SESSION_FILE}`);

  try {
    const entity = await client.getEntity(sourceChat);
    const label = entity.title || entity.username || sourceChat;
    console.log(`Verified read access to source "${sourceChat}": ${label} (id=${entity.id})`);
  } catch (err) {
    console.warn(`Session saved, but could not resolve "${sourceChat}": ${err.message}`);
  }

  await client.disconnect();
}

main().catch((err) => {
  console.error('Fatal auth error:', err);
  process.exit(1);
});
