import assert from 'node:assert/strict';
import test from 'node:test';
import type { UTCTimestamp } from 'lightweight-charts';
import { findBarIndex, findByTime, lowerBound } from '../../src/binary-search';
import { amount, barsUrl, inferSymbolMode, livePrice, percent, price, shortSymbol, stockIntervals, timestamp, wantsFullHistory, type Bar, type ChartType, type Interval, type Mode, type SessionSchedule } from '../../src/data';

type TestSlot = { symbol: string; interval: Interval; mode?: Mode };
type TestPreset = { name: string; mode: Mode; layout: 1 | 2 | 4 | 8 | 16; slots: TestSlot[] };
import { chartTypeGroups, chartTypes, isTransformedChartType, singlePointForType, transformSeriesData } from '../../src/chart-series';
import { CHART_APPEARANCE_PRESETS, DEFAULT_CHART_APPEARANCE, DEFAULT_UI_PREFERENCES } from '../../src/chart-theme';
import { formatMeasureParts } from '../../src/Drawings';
import { formatSessionClock, formatSessionCountdown, formatSessionDayTag, resolveSessionWindows } from '../../src/stock-sessions';
import { createStudyInstance } from '../../src/indicators/types';
import { INDICATOR_MAP } from '../../src/indicators/catalog';
import { resetStudioStorage, SHARED_STORAGE_KEYS, validateStored } from '../../src/storage-validators';

test('validateStored validates and sanitizes all 17+ storage keys', () => {
  assert.equal(validateStored('mode', 'stock', 'live'), 'stock');
  assert.equal(validateStored('mode', 'invalid-mode', 'live'), 'live');

  assert.equal(validateStored('preference', 'lake', 'auto'), 'lake');
  assert.equal(validateStored('source-preference', 'bad', 'auto'), 'auto');

  assert.equal(validateStored('layout', 4, 1), 4);
  assert.equal(validateStored('layout', 999, 1), 1);

  const slotFallback: TestSlot[] = [{ symbol: 'binance:BTCUSDT', interval: '1h', mode: 'live' }];
  const cleanSlots = validateStored(
    'live-slots',
    [{ symbol: 'binance:ETHUSDT', interval: '15m' }, { symbol: '', interval: '1m' }, { symbol: 'X', interval: 'bad' }],
    slotFallback,
  );
  assert.deepEqual(cleanSlots, [{ symbol: 'binance:ETHUSDT', interval: '15m', mode: 'live' }]);
  assert.deepEqual(validateStored('stock-slots', 'not-an-array', slotFallback), slotFallback);
  assert.deepEqual(validateStored('lake-slots', [], slotFallback), slotFallback);
  assert.deepEqual(
    validateStored('slots', [
      { symbol: 'NVDA', interval: '1d', mode: 'stock' },
      { symbol: 'binance:BTCUSDT', interval: '1h' },
    ], slotFallback),
    [
      { symbol: 'NVDA', interval: '1d', mode: 'stock' },
      { symbol: 'binance:BTCUSDT', interval: '1h', mode: 'live' },
    ],
  );
  assert.deepEqual(validateStored('watch', ['NVDA', 'binance:BTCUSDT', 'NVDA'], []), ['NVDA', 'binance:BTCUSDT']);

  assert.deepEqual(validateStored('watch-live', ['NVDA', 'NVDA', '\x00bad', 'AAPL'], []), ['NVDA', 'AAPL']);
  assert.deepEqual(validateStored('watch-stock', { bad: true }, ['MSFT']), ['MSFT']);
  assert.deepEqual(validateStored('watch-lake', ['binance:BTCUSDT'], []), ['binance:BTCUSDT']);

  const presets = validateStored('presets', [
    { name: '  Desk 1  ', mode: 'live', layout: 2, slots: [{ symbol: 'binance:BTCUSDT', interval: '1h' }] },
    { name: '', mode: 'live', layout: 2, slots: [{ symbol: 'binance:BTCUSDT', interval: '1h' }] },
    { name: 'BadLayout', mode: 'live', layout: 7, slots: [{ symbol: 'binance:BTCUSDT', interval: '1h' }] },
  ], []);
  assert.deepEqual(presets, [{ name: 'Desk 1', mode: 'live', layout: 2, slots: [{ symbol: 'binance:BTCUSDT', interval: '1h', mode: 'live' }] }]);

  const drawings = validateStored<Record<string, unknown[]>>('drawings', {
    'live:binance:BTCUSDT': [
      { tool: 'trend', a: { time: 100, price: 50 }, b: { time: 200, price: 55 }, color: '#85f0d4', width: 2 },
      { tool: 'bogus', a: { time: 100, price: 50 } },
      { tool: 'price', a: { time: Number.NaN, price: 50 } },
    ],
  }, {});
  assert.equal(Object.keys(drawings).length, 1);
  assert.equal(drawings['live:binance:BTCUSDT'].length, 1);

  const rules = validateStored('rules', [
    { id: 'r1', symbol: 'binance:BTCUSDT', price: 100, direction: 'up' },
    { id: 'r2', symbol: 'binance:BTCUSDT', price: -5, direction: 'up' },
  ], []);
  assert.deepEqual(rules, [{ id: 'r1', symbol: 'binance:BTCUSDT', price: 100, direction: 'up' }]);

  assert.deepEqual(validateStored('flow-settings', { levels: 24, periodMinutes: 15.9, archiveSource: 'ok' }, {}), {
    levels: 24,
    periodMinutes: 15,
    archiveSource: 'ok',
  });
  assert.deepEqual(validateStored('flow-settings', { levels: 99, periodMinutes: -1, archiveSource: 5 }, {}), {
    levels: 16,
    periodMinutes: 60,
    archiveSource: '',
  });

  assert.equal(validateStored('chart-type', 'heikin', 'candles'), 'heikin');
  assert.equal(validateStored('chart-type', 'unknown', 'candles'), 'candles');
  assert.equal(validateStored('extended-hours-v2', false, true), false);
  assert.equal(validateStored('extended-hours-v2', 'false', true), true);

  const study = createStudyInstance(INDICATOR_MAP.rsi, { id: 'rsi-1' });
  const normalized = validateStored('studies', [study, { broken: true }], []);
  assert.equal(Array.isArray(normalized) && normalized.length, 1);

  assert.deepEqual(validateStored('favorite-studies', ['rsi', 'rsi', '', 'ema'], []), ['rsi', 'ema']);
  assert.equal(validateStored('unknown-key', 123, 'fallback'), 'fallback');
  assert.ok(SHARED_STORAGE_KEYS.has('chart-type') && SHARED_STORAGE_KEYS.has('studies'));
});

test('resetStudioStorage clears only crocodile.studio.* keys', () => {
  const store = new Map<string, string>([
    ['crocodile.studio.v1.mode', '"live"'],
    ['crocodile.studio.v1.layout', '4'],
    ['unrelated.key', 'keep'],
  ]);
  const mockStorage: Storage = {
    get length() { return store.size; },
    clear() { store.clear(); },
    getItem(key) { return store.get(key) ?? null; },
    key(index) { return [...store.keys()][index] ?? null; },
    removeItem(key) { store.delete(key); },
    setItem(key, val) { store.set(key, val); },
  };
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: mockStorage });
  try {
    resetStudioStorage();
    assert.deepEqual([...store.keys()], ['unrelated.key']);
  } finally {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete (globalThis as Record<string, unknown>).localStorage;
  }
});

test('binary-search helpers handle empty, duplicate, and exact matches', () => {
  const rows = [{ time: 10 }, { time: 20 }, { time: 20 }, { time: 40 }];
  assert.equal(lowerBound([] as { time: number }[], 15, x => x.time), 0);
  assert.equal(lowerBound(rows, 5, x => x.time), 0);
  assert.equal(lowerBound(rows, 20, x => x.time), 1);
  assert.equal(lowerBound(rows, 50, x => x.time), 4);
  assert.equal(findByTime(rows, 40), 3);
  assert.equal(findByTime(rows, 25), -1);
  assert.equal(findBarIndex(undefined, 10), undefined);
  assert.equal(findBarIndex(rows, 20), 1);
  assert.equal(findBarIndex(rows, 99), undefined);
});

test('data formatters and barsUrl handle bounds and symbols safely', () => {
  assert.equal(timestamp(undefined), '—');
  assert.equal(timestamp(0), '—');
  assert.equal(timestamp(Number.NaN), '—');
  assert.equal(timestamp(9e12), '—');
  assert.notEqual(timestamp(1_700_000_000, true), '—');

  assert.equal(price(undefined), '—');
  assert.equal(livePrice(Infinity), '—');
  assert.equal(amount(null), '—');
  assert.ok(percent(1.25).startsWith('+'));
  assert.equal(percent(-2), '-2,00%');
  assert.equal(shortSymbol('binance:BTCUSDT'), 'BTC/USDT');
  assert.equal(shortSymbol('THYAO@XIST'), 'THYAO');
  assert.equal(shortSymbol('yahoo_chart:AAPL'), 'AAPL');

  const url = barsUrl('stock', 'NVDA', '1m', 1700000000, 300, true, true);
  assert.ok(url.includes('mode=stock'));
  assert.ok(url.includes('symbol=NVDA'));
  assert.ok(url.includes('before=1700000000'));
  assert.ok(!url.includes('includeOpen=1'));
  assert.ok(url.includes('extended=1'));
  assert.ok(!url.includes('full=1'));

  const fullHead = barsUrl('stock', 'NVDA', '1d', undefined, 650, true, true, true);
  assert.ok(fullHead.includes('full=1'));
  assert.ok(!barsUrl('stock', 'NVDA', '1d', 1700000000, 650, false, true, true).includes('full=1'));

  assert.ok(stockIntervals.includes('1w'));
  assert.equal(wantsFullHistory('stock', '1d'), true);
  assert.equal(wantsFullHistory('stock', '1w'), true);
  assert.equal(wantsFullHistory('stock', '1m'), true);
  assert.equal(wantsFullHistory('lake', '1m'), true);
  assert.equal(wantsFullHistory('live', '1d'), true);
  assert.equal(wantsFullHistory('live', '1w'), true);
  assert.equal(wantsFullHistory('live', '1h'), false);
});

test('resolveSessionWindows and session formatting helpers handle extended, breaks, closed weekends, and DST-safe midnight', () => {
  const usSchedule: SessionSchedule = {
    timeZone: 'America/New_York',
    venue: 'XNAS',
    hasExtended: true,
    windows: [
      { session: 'overnight', start: Date.UTC(2026, 11, 4, 1, 0) / 1000, end: Date.UTC(2026, 11, 4, 9, 0) / 1000 },
      { session: 'pre', start: Date.UTC(2026, 11, 4, 9, 0) / 1000, end: Date.UTC(2026, 11, 4, 14, 30) / 1000 },
      { session: 'regular', start: Date.UTC(2026, 11, 4, 14, 30) / 1000, end: Date.UTC(2026, 11, 4, 21, 0) / 1000 },
      { session: 'post', start: Date.UTC(2026, 11, 4, 21, 0) / 1000, end: Date.UTC(2026, 11, 5, 1, 0) / 1000 },
      { session: 'regular', start: Date.UTC(2026, 11, 7, 14, 30) / 1000, end: Date.UTC(2026, 11, 7, 21, 0) / 1000 },
    ],
  };

  // Pre-market with extended on -> current=pre, next=regular today
  const inPre = Date.UTC(2026, 11, 4, 11, 0) / 1000;
  const preRes = resolveSessionWindows(usSchedule, inPre, { extended: true, includeOvernight: false });
  assert.equal(preRes?.current?.session, 'pre');
  assert.equal(preRes?.next?.session, 'regular');
  assert.equal(preRes?.next?.start, Date.UTC(2026, 11, 4, 14, 30) / 1000);

  // Regular with extended off -> current=regular, next=next day regular
  const inReg = Date.UTC(2026, 11, 4, 16, 0) / 1000;
  const regNoExt = resolveSessionWindows(usSchedule, inReg, { extended: false, includeOvernight: false });
  assert.equal(regNoExt?.current?.session, 'regular');
  assert.equal(regNoExt?.next?.start, Date.UTC(2026, 11, 7, 14, 30) / 1000);

  // Regular with extended on -> next=post today
  const regExt = resolveSessionWindows(usSchedule, inReg, { extended: true, includeOvernight: false });
  assert.equal(regExt?.next?.session, 'post');
  assert.equal(regExt?.nextRegular?.start, Date.UTC(2026, 11, 7, 14, 30) / 1000);

  // Overnight gated by includeOvernight
  const inNight = Date.UTC(2026, 11, 4, 3, 0) / 1000;
  assert.equal(resolveSessionWindows(usSchedule, inNight, { extended: true, includeOvernight: false })?.current, null);
  assert.equal(resolveSessionWindows(usSchedule, inNight, { extended: true, includeOvernight: true })?.current?.session, 'overnight');

  // Tokyo break window skips break when picking next session
  const tokyoSchedule: SessionSchedule = {
    timeZone: 'Asia/Tokyo',
    venue: 'XJPX',
    hasExtended: false,
    windows: [
      { session: 'regular', start: Date.UTC(2026, 11, 4, 0, 0) / 1000, end: Date.UTC(2026, 11, 4, 2, 30) / 1000 },
      { session: 'break', start: Date.UTC(2026, 11, 4, 2, 30) / 1000, end: Date.UTC(2026, 11, 4, 3, 30) / 1000 },
      { session: 'regular', start: Date.UTC(2026, 11, 4, 3, 30) / 1000, end: Date.UTC(2026, 11, 4, 6, 30) / 1000 },
    ],
  };
  const inBreak = Date.UTC(2026, 11, 4, 3, 0) / 1000;
  const breakRes = resolveSessionWindows(tokyoSchedule, inBreak, { extended: false, includeOvernight: false });
  assert.equal(breakRes?.current?.session, 'break');
  assert.equal(breakRes?.next?.session, 'regular');
  assert.equal(breakRes?.next?.start, Date.UTC(2026, 11, 4, 3, 30) / 1000);

  // Fallback bounds & expired schedule
  const fbNow = Date.UTC(2026, 11, 4, 10, 0) / 1000;
  assert.equal(resolveSessionWindows(undefined, fbNow, {
    extended: false, includeOvernight: false, fallbackBounds: { start: fbNow - 600, end: fbNow + 600 },
  })?.current?.session, 'regular');
  assert.equal(resolveSessionWindows(undefined, fbNow, {
    extended: false, includeOvernight: false, fallbackBounds: { start: fbNow + 600, end: fbNow + 1200 },
  })?.next?.start, fbNow + 600);
  assert.equal(resolveSessionWindows(usSchedule, Date.UTC(2026, 11, 10, 0, 0) / 1000, { extended: true, includeOvernight: true }), null);

  // Formatting checks with explicit timeZone
  assert.equal(formatSessionClock(Date.UTC(2026, 11, 4, 21, 0) / 1000, 'Europe/Istanbul'), '00:00');
  assert.equal(formatSessionDayTag(Date.UTC(2026, 11, 4, 20, 0) / 1000, Date.UTC(2026, 11, 4, 10, 0) / 1000, 'UTC'), null);
  assert.equal(formatSessionDayTag(Date.UTC(2026, 11, 5, 10, 0) / 1000, Date.UTC(2026, 11, 4, 10, 0) / 1000, 'UTC'), 'Yarın');
  assert.equal(formatSessionDayTag(Date.UTC(2027, 0, 1, 10, 0) / 1000, Date.UTC(2026, 11, 31, 10, 0) / 1000, 'UTC'), 'Yarın');
  assert.match(formatSessionDayTag(Date.UTC(2026, 11, 7, 10, 0) / 1000, Date.UTC(2026, 11, 4, 10, 0) / 1000, 'UTC') ?? '', /7 Ara/);

  assert.equal(formatSessionCountdown(0), '0 sn');
  assert.equal(formatSessionCountdown(45), '45 sn');
  assert.equal(formatSessionCountdown(25 * 60), '25 dk');
  assert.equal(formatSessionCountdown(3600), '1 sa');
  assert.equal(formatSessionCountdown(3900), '1 sa 5 dk');
  assert.equal(formatSessionCountdown(48 * 3600), '2 gün');
  assert.equal(formatSessionCountdown(51 * 3600), '2 gün 3 sa');
});

test('chart appearance, ui prefs, presets, chart types, inferSymbolMode, and formatMeasureParts', () => {
  assert.equal(inferSymbolMode('binance:BTCUSDT'), 'live');
  assert.equal(inferSymbolMode('NVDA'), 'stock');
  assert.equal(inferSymbolMode('THYAO@XIST'), 'stock');

  assert.equal(validateStored('chart-type', 'renko', 'candles'), 'renko');
  assert.equal(validateStored('chart-type', 'rangeBars', 'candles'), 'rangeBars');
  assert.equal(validateStored('chart-type', 'unknown-type', 'candles'), 'candles');

  const app = validateStored('chart-appearance', { background: '#112233', upColor: 'invalid' }, DEFAULT_CHART_APPEARANCE);
  assert.equal(app.background, '#112233');
  assert.equal(app.upColor, DEFAULT_CHART_APPEARANCE.upColor);

  const prefs = validateStored('ui-prefs', { panePriceBorder: false, detailedStatus: true }, DEFAULT_UI_PREFERENCES);
  assert.equal(prefs.panePriceBorder, false);
  assert.equal(prefs.detailedStatus, true);
  assert.equal(prefs.showUnreportedVolumeWicks, false);
  assert.equal(validateStored('ui-prefs', { showUnreportedVolumeWicks: true }, DEFAULT_UI_PREFERENCES).showUnreportedVolumeWicks, true);

  const mixedPreset = validateStored<TestPreset[]>('presets', [{
    name: 'Karışık 2',
    mode: 'stock',
    layout: 2,
    slots: [
      { symbol: 'NVDA', interval: '1d', mode: 'stock' },
      { symbol: 'binance:BTCUSDT', interval: '1h', mode: 'live' },
    ],
  }], []);
  assert.equal(mixedPreset.length, 1);
  assert.equal(mixedPreset[0].slots[0].mode, 'stock');
  assert.equal(mixedPreset[0].slots[1].mode, 'live');

  // Unparenthesized percentage in ruler & directional polarity
  const up = formatMeasureParts({ time: 100, price: 100 }, { time: 200, price: 125 });
  assert.equal(up.isUp, true);
  assert.ok(!up.percentText.includes('(') && !up.percentText.includes(')'));
  assert.ok(up.percentText.includes('%'));

  const down = formatMeasureParts({ time: 100, price: 100 }, { time: 200, price: 80 });
  assert.equal(down.isUp, false);
  assert.ok(!down.percentText.includes('(') && !down.percentText.includes(')'));
  assert.ok(down.percentText.includes('-20'));

  // All 18 chart types transform sample OHLCV bars cleanly
  const sampleBars: Bar[] = Array.from({ length: 24 }, (_, idx) => ({
    time: 1700000000 + idx * 3600,
    open: 100 + idx * 1.2,
    high: 104 + idx * 1.3,
    low: 98 + idx * 1.1,
    close: 102 + idx * 1.25 + (idx % 3 === 0 ? -2.5 : 1.5),
    volume: 1000 + idx * 120,
  }));
  const allTypes = Object.keys(chartTypes) as ChartType[];
  assert.equal(allTypes.length, 18);
  assert.equal(chartTypeGroups.reduce((acc, g) => acc + g.items.length, 0), 18);
  for (const kind of allTypes) {
    const transformed = transformSeriesData(sampleBars, kind, CHART_APPEARANCE_PRESETS.midnight.values);
    assert.ok(transformed.length > 0, `expected non-empty series for ${kind}`);
  }
  assert.equal(isTransformedChartType('heikin'), true);
  assert.equal(isTransformedChartType('candles'), false);
});

test('only Yahoo pre/post candles without reported volume use the body for the plotted price range', () => {
  const origin: Bar = Object.freeze({
    time: 1779397200, open: 219.52, high: 306.18, low: 219.37, close: 219.4969, volume: null, session: 'post',
    feed: { id: 'yahoo_chart:extended', provider: 'yahoo_chart', scope: 'extended', transport: 'poll', session: 'extended', adjustment: 'raw' },
  } satisfies Bar);
  const body = { time: origin.time as UTCTimestamp, open: origin.open, high: origin.open, low: origin.close, close: origin.close };
  const raw = { ...body, high: origin.high, low: origin.low };
  const { volume, ...slim } = origin; // A compact API or cache entry may omit null fields.
  for (const bar of [origin, { ...origin, session: 'pre', volume: 0 } as Bar, slim as Bar]) {
    assert.deepEqual(singlePointForType(bar, 'candles'), body);
    assert.deepEqual(singlePointForType(bar, 'candles', true), raw);
    for (const style of ['candles', 'hollow', 'volumeCandles'] as const) {
      const plotted = transformSeriesData([bar], style, DEFAULT_CHART_APPEARANCE);
      assert.deepEqual(plotted, [{ ...plotted[0], ...body }]);
      const expanded = transformSeriesData([bar], style, DEFAULT_CHART_APPEARANCE, true);
      assert.deepEqual(expanded, [{ ...expanded[0], ...raw }]);
    }
  }
  for (const bar of [
    { ...origin, volume: 1 }, { ...origin, session: 'regular' }, { ...origin, session: 'overnight' },
    { ...origin, feed: undefined }, { ...origin, feed: { ...origin.feed!, provider: 'alpaca' } },
  ] satisfies Bar[]) {
    assert.deepEqual(singlePointForType(bar, 'candles'), raw);
  }
  for (const style of Object.keys(chartTypes) as ChartType[]) {
    if (style === 'candles' || style === 'hollow' || style === 'volumeCandles') continue;
    assert.deepEqual(transformSeriesData([origin], style, DEFAULT_CHART_APPEARANCE), transformSeriesData([origin], style, DEFAULT_CHART_APPEARANCE, true));
  }
  assert.deepEqual(singlePointForType({ ...origin, open: origin.close, close: origin.open }, 'candles'),
    { ...body, open: origin.close, close: origin.open });
  assert.equal(origin.high, 306.18);
});
