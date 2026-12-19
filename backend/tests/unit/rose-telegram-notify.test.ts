import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-var-requires
const notify = require('../../rose-agent/lib/telegram-notify.js') as {
  sendTelegramMessage: (text: string, opts?: { attempts?: number }) => Promise<boolean>;
};

describe('Rose Telegram notify retry budget', () => {
  const originalFetch = global.fetch;
  const saved = { token: process.env.TELEGRAM_BOT_TOKEN, chats: process.env.TELEGRAM_CHAT_IDS };

  beforeEach(() => {
    process.env.TELEGRAM_BOT_TOKEN = 'test-token';
    process.env.TELEGRAM_CHAT_IDS = '-100123';
  });
  afterEach(() => {
    global.fetch = originalFetch;
    process.env.TELEGRAM_BOT_TOKEN = saved.token;
    process.env.TELEGRAM_CHAT_IDS = saved.chats;
    if (saved.token === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    if (saved.chats === undefined) delete process.env.TELEGRAM_CHAT_IDS;
  });

  it('queue flush mode (attempts: 1) fails fast without backoff sleeps', async () => {
    const fetchMock = vi.fn().mockRejectedValue(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ETIMEDOUT' } }));
    global.fetch = fetchMock as unknown as typeof global.fetch;
    const t0 = Date.now();
    const ok = await notify.sendTelegramMessage('hello', { attempts: 1 });
    expect(ok).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(Date.now() - t0).toBeLessThan(1_000);
  });

  it('returns true on the first ok response', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ json: () => Promise.resolve({ ok: true }) });
    global.fetch = fetchMock as unknown as typeof global.fetch;
    expect(await notify.sendTelegramMessage('hello')).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
