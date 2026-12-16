import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const studioDir = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const distDir = join(studioDir, 'dist');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.txt': 'text/plain; charset=utf-8',
};

async function startStaticServer() {
  const server = createServer(async (req, res) => {
    const reqPath = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const rel = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
    let filePath = resolve(distDir, rel);
    if (!filePath.startsWith(distDir)) {
      res.writeHead(403).end();
      return;
    }
    try {
      const info = await stat(filePath);
      if (!info.isFile()) filePath = join(distDir, 'index.html');
    } catch {
      filePath = join(distDir, 'index.html');
    }
    try {
      const body = await readFile(filePath);
      const mime = MIME_TYPES[extname(filePath).toLowerCase()] ?? 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': mime });
      res.end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return { server, origin: `http://127.0.0.1:${address.port}/` };
}

async function launchBrowser() {
  if (process.env.STUDIO_BROWSER) {
    return await chromium.launch({ channel: process.env.STUDIO_BROWSER, headless: true });
  }
  const attempts = [undefined, 'msedge', 'chrome'];
  let lastError;
  for (const channel of attempts) {
    try {
      return await chromium.launch({ ...(channel ? { channel } : {}), headless: true });
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

const hosted = process.env.STUDIO_ORIGIN ? null : await startStaticServer();
const url = process.env.STUDIO_ORIGIN ?? hosted.origin;
const browser = await launchBrowser();
const errors = [];
const now = Math.floor(Date.now() / 1000);
const day = Math.floor(now / 86400) * 86400;
const minute = Math.floor(now / 60) * 60;
const binance = { id: 'binance:spot', provider: 'binance', scope: 'spot', session: 'continuous', adjustment: 'raw' };
const yahoo = { id: 'yahoo_chart:regular', provider: 'yahoo_chart', scope: 'regular', session: 'regular', adjustment: 'raw', transport: 'poll' };
const iex = { id: 'alpaca:iex', provider: 'alpaca', scope: 'iex', session: 'unknown', adjustment: 'raw', transport: 'stream' };
const feed = (identity, transport) => ({ ...identity, transport });
const bar = (time, close, closed = true) => ({ time, open: close - .5, high: close + 1, low: close - 1, close, volume: 400, closed });
const format = new Intl.NumberFormat('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 8 });
const quoteText = (page, value) => page.waitForFunction(text => document.querySelector('.instrument-value strong')?.textContent === text, format.format(value));
const candleText = (page, value) => page.locator('.chart-legend').getByText(`K ${format.format(value)}`, { exact: true }).waitFor();

async function workspace(mode, symbol, interval) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(10000);
  page.on('console', msg => {
    if (msg.type() === 'error') console.error('CONSOLE:', msg.text());
  });
  page.on('pageerror', error => {
    console.error('PAGEERROR:', error);
    errors.push(error.message);
  });
  await page.addInitScript(({ mode, symbol, interval }) => {
    const prefix = 'crocodile.studio.v1.';
    localStorage.setItem(`${prefix}mode`, JSON.stringify(mode));
    localStorage.setItem(`${prefix}layout`, '1');
    localStorage.setItem(`${prefix}${mode}-slots`, JSON.stringify([{ symbol, interval }]));
    localStorage.setItem(`${prefix}studies`, '[]');
  }, { mode, symbol, interval });
  await page.route('**/api/health', route => route.fulfill({ json: { engine: 'Crocodile', version: '0.6.0', equityLive: 'iex', lake: false } }));
  await page.route('**/api/overview', route => route.fulfill({ json: { rows: [], observedAt: now } }));
  await page.route('**/api/alerts', route => route.fulfill({ json: { rules: [], events: [], monitor: { lastCycleAt: now } } }));
  return page;
}

async function stockIsolation() {
  const page = await workspace('stock', 'NVDA', '1d');
  try {
    let socket;
    await page.routeWebSocket('**/api/stream?**', route => { socket = route; });
    await page.route('**/api/quote?**', route => route.fulfill({ json: {
      symbol: 'NVDA', source: 'yahoo_chart', feed: yahoo, price: 166.25, time: minute + 5,
      observedAt: minute + 6, sessionStart: day, sessionEnd: day + 86400,
      sessionSchedule: {
        timeZone: 'America/New_York',
        venue: 'XNAS',
        hasExtended: true,
        windows: [
          { session: 'pre', start: minute - 1800, end: minute + 1800 },
          { session: 'regular', start: minute + 1800, end: minute + 25200 },
          { session: 'regular', start: minute + 90000, end: minute + 113400 },
        ],
      },
    } }));
    await page.route('**/api/bars?**', route => {
      const query = new URL(route.request().url()).searchParams;
      const interval = query.get('interval');
      const daily = interval === '1d';
      const stamp = daily ? day : minute;
      const step = daily ? 86400 : 60;
      const past = Array.from({ length: 32 }, (_, index) => bar(stamp - step * (32 - index), 150 + index / 4));
      return route.fulfill({ json: {
        symbol: 'NVDA', label: 'NVDA', mode: 'stock', interval, source: 'yahoo_chart',
        feed: { ...yahoo, adjustment: daily ? 'split_adjusted' : 'raw' }, observedAt: minute + 6,
        supportedIntervals: ['1m', '1d'], bars: query.has('before') ? [] : past,
        openBar: query.has('before') ? undefined : {
          ...bar(stamp, 166, false), feed: yahoo, startTime: stamp, sampledAt: minute, endTime: stamp + step,
        },
      } });
    });
    await page.goto(url);
    await quoteText(page, 166.25);
    await candleText(page, 166.25);
    const strip = page.locator('.session-strip');
    await strip.waitFor();
    const curPill = strip.locator('.session-pill-current');
    const nxtPill = strip.locator('.session-pill-next');
    assert.match(await curPill.textContent(), /Açılış öncesi.*Kapanış/);
    assert.match(await nxtPill.textContent(), /Sonraki.*Normal seans.*Açılış.*Kapanış/);
    const noOverflow = await page.evaluate(() => {
      const head = document.querySelector('.instrument-head');
      const s = document.querySelector('.session-strip');
      return !!head && !!s && head.scrollWidth <= head.clientWidth && s.scrollWidth <= s.clientWidth;
    });
    assert.ok(noOverflow, 'Header and session strip must fit without horizontal overflow');
    await page.locator('.extended-toggle').click();
    await page.waitForFunction(() => document.querySelector('.session-pill-current')?.textContent?.includes('Piyasa kapalı'));
    assert.match(await nxtPill.textContent(), /Sonraki.*Normal seans.*Açılış.*Kapanış/);
    await page.locator('.extended-toggle').click();
    await page.waitForFunction(() => document.querySelector('.session-pill-current')?.textContent?.includes('Açılış öncesi'));
    assert.ok(socket, 'Alpaca socket should be available in fixture');
    socket.send(JSON.stringify({ type: 'execution', id: 'e1', feed: iex, price: 201, time: (minute + 10) * 1000, receivedAt: Date.now() }));
    await page.getByRole('button', { name: 'Canlı fiyat çizgisi' }).click();
    await quoteText(page, 201);
    assert.match(await page.locator('.instrument-value').getAttribute('title'), /Alpaca IEX/);
    await page.getByRole('button', { name: 'Canlı fiyat çizgisi' }).click();
    await quoteText(page, 166.25);
    await candleText(page, 166.25);
    assert.match(await page.locator('.instrument-value').getAttribute('title'), /Yahoo Chart/);
    await page.getByRole('button', { name: '1 dk', exact: true }).click();
    await quoteText(page, 166.25);
    await candleText(page, 166.25);
    console.log('PASS NVDA daily and 1m remain coherent; independent Alpaca execution is visible on its own trace');
  } finally {
    await page.close();
  }
}

async function spotRecovery() {
  const page = await workspace('live', 'binance:BTCUSDT', '1m');
  try {
    let socket;
    await page.routeWebSocket('**/api/stream?**', route => { socket = route; });
    await page.route('**/api/bars?**', route => {
      const query = new URL(route.request().url()).searchParams;
      const past = Array.from({ length: 45 }, (_, index) => bar(minute - (45 - index) * 60, 100));
      return route.fulfill({ json: { symbol: 'binance:BTCUSDT', label: 'BTC/USDT', mode: 'live', interval: '1m',
        source: 'binance', feed: feed(binance, 'poll'), observedAt: now, bars: query.has('before') ? [] : past } });
    });
    const send = value => socket.send(JSON.stringify({ ...value, feed: feed(binance, 'stream'), receivedAt: Date.now() }));
    const trade = (id, price) => send({ type: 'trade', id: String(id), firstId: id, lastId: id,
      time: (minute + 2) * 1000, eventTime: (minute + 2) * 1000, price, amount: .1, side: 'buy' });
    const anchor = (id, price) => send({ type: 'bar', lastId: id, eventTime: (minute + 3) * 1000, bar: bar(minute, price, false) });
    await page.goto(url);
    await candleText(page, 100);
    assert.ok(socket, 'Spot socket should be available in fixture');
    anchor(100, 101);
    trade(101, 103);
    await quoteText(page, 103);
    await candleText(page, 103);
    const refresh = page.waitForRequest(request => new URL(request.url()).searchParams.get('reconcile') === '1');
    send({ type: 'status', state: 'reconnecting', coverage: 'gap', resyncBars: true, reason: 'trade_id_gap' });
    await refresh;
    await page.getByText('Akışta boşluk algılandı', { exact: true }).waitFor();
    await candleText(page, 100);
    trade(500, 120);
    await quoteText(page, 120);
    await candleText(page, 100);
    anchor(500, 121);
    trade(501, 122);
    await quoteText(page, 122);
    await candleText(page, 122);
    assert.ok(await page.getByText('Akışta boşluk algılandı', { exact: true }).isVisible());
    console.log('PASS BTC gap discards unconfirmed candles, refreshes REST history and waits for a new native anchor');
  } finally {
    await page.close();
  }
}

async function corruptStorageAndLayout() {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(10000);
  page.on('console', msg => {
    if (msg.type() === 'error') console.error('CONSOLE:', msg.text());
  });
  page.on('pageerror', error => {
    console.error('PAGEERROR:', error);
    errors.push(error.message);
  });
  await page.addInitScript(() => {
    if (sessionStorage.getItem('seeded-corrupt')) return;
    sessionStorage.setItem('seeded-corrupt', '1');
    const prefix = 'crocodile.studio.v1.';
    localStorage.setItem(`${prefix}mode`, '"live"');
    localStorage.setItem(`${prefix}layout`, '999');
    localStorage.setItem(`${prefix}live-slots`, JSON.stringify([{ symbol: 'binance:BTCUSDT', interval: '1h' }]));
    localStorage.setItem(`${prefix}studies`, '[{"bad":true}]');
    localStorage.setItem(`${prefix}chart-type`, '"invalid-type"');
    localStorage.setItem(`${prefix}flow-settings`, '{not-valid-json');
    localStorage.setItem(`${prefix}drawings`, '{"bad":1}');
  });
  await page.route('**/api/health', route => route.fulfill({ json: { engine: 'Crocodile', version: '0.6.0', equityLive: null, lake: false } }));
  await page.route('**/api/overview', route => route.fulfill({ json: { rows: [], observedAt: now } }));
  await page.route('**/api/alerts', route => route.fulfill({ json: { rules: [], events: [], monitor: { lastCycleAt: now } } }));
  await page.routeWebSocket('**/api/stream?**', () => {});
  await page.route('**/api/bars?**', route => {
    const past = Array.from({ length: 40 }, (_, index) => bar(minute - (40 - index) * 3600, 50000 + index * 10));
    return route.fulfill({ json: { symbol: 'binance:BTCUSDT', label: 'BTC/USDT', mode: 'live', interval: '1h',
      source: 'binance', feed: feed(binance, 'poll'), observedAt: now, bars: past } });
  });
  try {
    await page.goto(url);
    assert.equal(await page.locator('.workspace-pane').count(), 1);
    const layoutSelect = page.getByLabel('Grafik sayısı');
    assert.equal(await layoutSelect.inputValue(), '1');
    await layoutSelect.selectOption('2');
    await page.waitForFunction(() => document.querySelectorAll('.workspace-pane').length === 2);
    await layoutSelect.selectOption('1');
    await page.waitForFunction(() => document.querySelectorAll('.workspace-pane').length === 1);
    await page.reload();
    assert.equal(await page.getByLabel('Grafik sayısı').inputValue(), '1');
    console.log('PASS Corrupt storage falls back cleanly and layout changes persist');
  } finally {
    await page.close();
  }
}

async function indicatorSettingsAndModalFlow() {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(10000);
  page.on('console', msg => {
    if (msg.type() === 'error') console.error('CONSOLE:', msg.text());
  });
  page.on('pageerror', error => {
    console.error('PAGEERROR:', error);
    errors.push(error.message);
  });
  await page.addInitScript(() => {
    const prefix = 'crocodile.studio.v1.';
    localStorage.setItem(`${prefix}mode`, '"live"');
    localStorage.setItem(`${prefix}layout`, '1');
    localStorage.setItem(`${prefix}live-slots`, JSON.stringify([{ symbol: 'binance:BTCUSDT', interval: '1h' }]));
    localStorage.removeItem(`${prefix}studies`);
  });
  await page.route('**/api/health', route => route.fulfill({ json: { engine: 'Crocodile', version: '0.6.0', equityLive: null, lake: false } }));
  await page.route('**/api/overview', route => route.fulfill({ json: { rows: [], observedAt: now } }));
  await page.route('**/api/alerts', route => route.fulfill({ json: { rules: [], events: [], monitor: { lastCycleAt: now } } }));
  await page.routeWebSocket('**/api/stream?**', () => {});
  await page.route('**/api/bars?**', route => {
    const past = Array.from({ length: 45 }, (_, index) => bar(minute - (45 - index) * 3600, 60000 + index * 20));
    return route.fulfill({ json: { symbol: 'binance:BTCUSDT', label: 'BTC/USDT', mode: 'live', interval: '1h',
      source: 'binance', feed: feed(binance, 'poll'), observedAt: now, bars: past } });
  });
  try {
    await page.goto(url);
    await page.getByRole('button', { name: 'Göstergeler' }).click();
    const pickerDialog = page.locator('dialog[open]');
    await pickerDialog.waitFor();
    await pickerDialog.getByRole('button', { name: 'Varsayılan' }).click();
    await pickerDialog.getByRole('button', { name: 'RSI ayarları' }).click();
    await page.getByRole('tablist').waitFor();
    await page.getByRole('tabpanel').waitFor();
    const numInput = page.locator('dialog[open] input[type="number"]').first();
    await numInput.fill('');
    assert.equal(await numInput.inputValue(), '');
    await numInput.fill('21');
    assert.equal(await numInput.inputValue(), '21');
    await page.getByRole('button', { name: 'Tamam' }).click();
    await page.waitForFunction(() => !document.querySelector('dialog[open]'));

    const settingsBtn = page.getByRole('button', { name: 'Ayarlar', exact: true });
    await settingsBtn.focus();
    await settingsBtn.click();
    await page.locator('dialog[open]').waitFor();
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('dialog[open]'));
    const restoredFocus = await page.evaluate(() => document.activeElement?.getAttribute('aria-label'));
    assert.equal(restoredFocus, 'Ayarlar');
    console.log('PASS IndicatorSettings ARIA tabs/free numeric input and modal Escape focus restore work');
  } finally {
    await page.close();
  }
}

async function fullHistoryAndPre1970Coherence() {
  const page = await workspace('stock', 'NVDA', '1d');
  try {
    let sawFull = false;
    const nvdaBirth = Math.floor(Date.UTC(1999, 0, 22) / 1000);
    const nvdaBars = Array.from({ length: 2400 }, (_, idx) => bar(nvdaBirth + idx * 86400, 10 + idx * 0.05));
    await page.routeWebSocket('**/api/stream?**', () => {});
    await page.route('**/api/quote?**', route => route.fulfill({ json: {
      symbol: 'NVDA', source: 'yahoo_chart', feed: yahoo, price: 130.0, time: minute + 5,
      observedAt: minute + 6, sessionStart: day, sessionEnd: day + 86400,
    } }));
    await page.route('**/api/bars?**', route => {
      const query = new URL(route.request().url()).searchParams;
      if (query.get('full') === '1') sawFull = true;
      return route.fulfill({ json: {
        symbol: 'NVDA', label: 'NVDA', mode: 'stock', interval: '1d', source: 'yahoo_chart',
        feed: { ...yahoo, adjustment: 'split_adjusted' }, observedAt: minute + 6,
        supportedIntervals: ['1m', '5m', '15m', '30m', '1h', '1d', '1w'],
        complete: true,
        bars: query.has('before') ? [] : nvdaBars,
      } });
    });
    await page.goto(url);
    await page.getByText('İlk bar 22.01.1999', { exact: true }).waitFor();
    await page.getByText('Kaynağın ilk barına ulaşıldı', { exact: true }).waitFor();
    assert.ok(sawFull, 'Stock 1d must request full=1');
    assert.match(await page.locator('.pane-status').textContent(), /2,4\s*B\s*bar|2\.400\s*bar/);
    await page.getByRole('button', { name: 'Tüm geçmişi sığdır' }).click();
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));

    // Pre-1970 timestamps render cleanly in lightweight-charts
    const pagePre = await workspace('stock', 'yahoo_chart:^GSPC', '1d');
    try {
      const gspcBirth = Math.floor(Date.UTC(1927, 11, 30) / 1000);
      const preBars = Array.from({ length: 32 }, (_, idx) => bar(gspcBirth + idx * 86400, 17.66 + idx * 0.1));
      await pagePre.routeWebSocket('**/api/stream?**', () => {});
      await pagePre.route('**/api/quote?**', route => route.fulfill({ status: 404, json: { error: { code: 'quote_unavailable', message: 'none' } } }));
      await pagePre.route('**/api/bars?**', route => route.fulfill({ json: {
        symbol: 'yahoo_chart:^GSPC', label: 'SPX', mode: 'stock', interval: '1d', source: 'yahoo_chart',
        feed: { ...yahoo, adjustment: 'unknown' }, observedAt: minute + 6,
        supportedIntervals: ['1m', '5m', '15m', '30m', '1h', '1d', '1w'],
        complete: true,
        bars: preBars,
      } }));
      await pagePre.goto(url);
      await pagePre.getByText('İlk bar 30.12.1927', { exact: true }).waitFor();
    } finally {
      await pagePre.close();
    }
    console.log('PASS Full history (>2400 bars back to 1999), fitContent, and pre-1970 (1927) render cleanly');
  } finally {
    await page.close();
  }
}

async function mixedWorkspaceSymbolDialogAndDrawingFlow() {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(10000);
  page.on('console', msg => {
    if (msg.type() === 'error') console.error('CONSOLE:', msg.text());
  });
  page.on('pageerror', error => {
    console.error('PAGEERROR:', error);
    errors.push(error.message);
  });
  await page.addInitScript(() => {
    const prefix = 'crocodile.studio.v1.';
    localStorage.setItem(`${prefix}layout`, '2');
    localStorage.setItem(`${prefix}slots`, JSON.stringify([
      { symbol: 'NVDA', interval: '1d', mode: 'stock' },
      { symbol: 'binance:BTCUSDT', interval: '1h', mode: 'live' },
    ]));
    localStorage.setItem(`${prefix}studies`, '[]');
  });
  await page.route('**/api/health', route => route.fulfill({ json: { engine: 'Crocodile', version: '0.6.0', equityLive: 'iex', lake: false } }));
  await page.route('**/api/overview', route => route.fulfill({ json: {
    rows: [{ id: 'binance:BTCUSDT', label: 'BTC/USDT', exchange: 'Binance Spot', kind: 'spot', currency: 'USDT', price: 95000, change: 2.5, high: 96000, low: 93000, volume: 12000, quoteVolume: 1_100_000_000 }],
    observedAt: now,
  } }));
  await page.route('**/api/symbols?**', route => {
    const m = new URL(route.request().url()).searchParams.get('mode');
    return route.fulfill({ json: { symbols: m === 'live'
      ? [{ id: 'binance:BTCUSDT', label: 'BTC/USDT', exchange: 'Binance Spot', kind: 'spot', currency: 'USDT', name: 'Bitcoin' }]
      : [{ id: 'NVDA', label: 'NVDA', exchange: 'NASDAQ', kind: 'equity', currency: 'USD', name: 'NVIDIA' },
         { id: 'THYAO@XIST', label: 'THYAO', exchange: 'BIST', kind: 'equity', currency: 'TRY', name: 'Türk Hava Yolları' }],
    } });
  });
  await page.route('**/api/assets?kind=stock', route => route.fulfill({ json: {
    rows: [{ id: 'NVDA', price: 140, change: 3.2, volume: 45_000_000 }],
  } }));
  await page.route('**/api/alerts', route => route.fulfill({ json: { rules: [], events: [], monitor: { lastCycleAt: now } } }));
  await page.route('**/api/quote?**', route => route.fulfill({ json: {
    symbol: 'NVDA', source: 'yahoo_chart', feed: yahoo, price: 140, time: minute, observedAt: minute + 1,
  } }));
  await page.routeWebSocket('**/api/stream?**', () => {});
  const seenIntervals = [];
  await page.route('**/api/bars?**', route => {
    const query = new URL(route.request().url()).searchParams;
    const sym = query.get('symbol') ?? 'NVDA';
    const iv = query.get('interval') ?? '1d';
    seenIntervals.push({ sym, iv });
    const step = iv === '1d' ? 86400 : 3600;
    const isUp = sym === 'NVDA';
    const base = isUp ? 130 : 95000;
    const bars = Array.from({ length: 30 }, (_, idx) => bar(minute - step * (30 - idx), isUp ? base + idx : base - idx * 100));
    return route.fulfill({ json: {
      symbol: sym,
      label: sym === 'binance:BTCUSDT' ? 'BTC/USDT' : sym,
      mode: sym.startsWith('binance:') ? 'live' : 'stock',
      interval: iv,
      source: sym.startsWith('binance:') ? 'binance' : 'yahoo_chart',
      feed: sym.startsWith('binance:') ? feed(binance, 'poll') : yahoo,
      observedAt: minute + 1,
      supportedIntervals: ['1m', '5m', '15m', '30m', '1h', '1d', '1w'],
      complete: true,
      bars: query.has('before') ? [] : bars,
    } });
  });
  try {
    await page.goto(url);
    await page.waitForFunction(() =>
      !!document.querySelector('[data-mode="stock"]') && !!document.querySelector('[data-mode="live"]'));
    await page.locator('.pane-price-up').waitFor();
    await page.locator('.pane-price-down').waitFor();

    // Open Sembol ara and verify immediate keyboard focus, SVG ticker icons & category tabs
    await page.getByRole('button', { name: /Sembol ara/i }).click();
    await page.locator('dialog[open]').waitFor();
    const isSearchFocused = await page.evaluate(() => {
      const active = document.activeElement;
      return active instanceof HTMLInputElement && !!active.closest('dialog[open]');
    });
    assert.ok(isSearchFocused, 'SymbolDialog search input must autofocus immediately');
    await page.locator('dialog[open] .ticker-icon').first().waitFor();
    await page.locator('dialog[open]').getByRole('tab', { name: 'BIST' }).waitFor();
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('dialog[open]'));

    // Top bulk interval selector applies to all panes (both NVDA and BTCUSDT fetch 15m)
    seenIntervals.length = 0;
    await page.locator('.bulk-intervals').getByRole('button', { name: '15 dk' }).click();
    await page.waitForFunction(() =>
      Array.from(document.querySelectorAll('.pane-interval-select')).every(el => el.value === '15m'));
    assert.ok(seenIntervals.some(x => x.sym === 'NVDA' && x.iv === '15m'));
    assert.ok(seenIntervals.some(x => x.sym === 'binance:BTCUSDT' && x.iv === '15m'));

    // Right-click canvas opens chart context menu
    const stage = page.locator('.workspace-pane[data-mode="stock"] .chart-stage');
    const box = await stage.boundingBox();
    assert.ok(box);
    // Reproduce a toolbar below the canvas. The projected label belongs on the time axis.
    const host = stage.locator('.chart-host');
    await host.evaluate(el => { el.style.bottom = '37px'; });
    const pane = host.locator('tr:first-child td:nth-child(2) canvas').first();
    const plot = await pane.boundingBox();
    assert.ok(plot);
    const y = plot.y + plot.height * 0.4;
    await page.mouse.move(plot.x + plot.width * 0.65, y);
    await page.mouse.down();
    await page.mouse.move(plot.x + plot.width * 0.3, y, { steps: 10 });
    await page.mouse.up();
    const future = stage.locator('.chart-future-time');
    await page.mouse.move(plot.x + plot.width * 0.82, y);
    await future.waitFor();
    const label = await future.boundingBox();
    const bounds = await host.boundingBox();
    assert.ok(label && bounds);
    assert.ok(label.y + label.height <= bounds.y + bounds.height && label.y > bounds.y + bounds.height - 32);
    const firstTime = await future.getAttribute('datetime');
    await page.mouse.move(plot.x + plot.width * 0.9, y);
    await page.waitForFunction(previous => {
      const next = document.querySelector('.chart-future-time')?.dateTime;
      return next && Date.parse(next) > Date.parse(previous);
    }, firstTime);
    await host.evaluate(el => el.style.removeProperty('bottom'));
    await page.mouse.click(box.x + box.width * 0.4, box.y + box.height * 0.4, { button: 'right' });
    await page.locator('.chart-context-menu').waitFor();
    await page.keyboard.press('Escape');

    // Shared workspace drawing bar Cetvel activates drawing-gate with crosshair cursor
    await page.locator('.shared-drawing-bar').getByRole('button', { name: 'Cetvel' }).click();
    const gate = page.locator('.workspace-pane[data-mode="stock"] .drawing-gate');
    await gate.waitFor();
    const cursor = await gate.evaluate(el => getComputedStyle(el).cursor);
    assert.equal(cursor, 'crosshair');
    console.log('PASS Mixed stock+crypto 2-pane, autofocus SymbolDialog, bulk interval, right-click menu, and shared Cetvel work');
  } finally {
    await page.close();
  }
}

try {
  await stockIsolation();
  await fullHistoryAndPre1970Coherence();
  await spotRecovery();
  await corruptStorageAndLayout();
  await indicatorSettingsAndModalFlow();
  await mixedWorkspaceSymbolDialogAndDrawingFlow();
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  if (hosted) await new Promise(resolveClose => hosted.server.close(resolveClose));
}
