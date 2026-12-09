import { defaultFlowOptions, type FlowOptions } from './flow-options';
import { normalizeStudies } from './indicators/catalog';
import { inferSymbolMode, type ChartType, type Drawing, type Interval, type Mode } from './data';
import {
  DEFAULT_CHART_APPEARANCE, DEFAULT_UI_PREFERENCES,
  type ChartAppearance, type UiPreferences,
} from './chart-theme';

const VALID_MODES = new Set<Mode>(['live', 'stock', 'lake']);
const VALID_PREFS = new Set<string>(['live', 'stock', 'lake', 'auto']);
const VALID_LAYOUTS = new Set<number>([1, 2, 4, 8, 16]);
const VALID_CHART_TYPES = new Set<ChartType>([
  'candles', 'hollow', 'volumeCandles', 'bars', 'hlcBars', 'highLow',
  'line', 'lineMarkers', 'stepLine', 'area', 'hlcArea', 'baseline',
  'columns', 'heikin', 'renko', 'kagi', 'lineBreak', 'rangeBars',
]);
const HEX_COLOR = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/;
const VALID_INTERVALS = new Set<Interval>(['1s', '1m', '5m', '15m', '30m', '1h', '4h', '1d', '1w']);
const VALID_TOOLS = new Set<string>([
  'price', 'trend', 'fib', 'ray', 'extended', 'priceRay', 'vertical', 'rect', 'label', 'measure', 'risk', 'channel',
  'arrow', 'ellipse', 'fibExtension', 'fork', 'fibTime', 'crossLine', 'doubleArrow', 'triangle', 'priceRange', 'dateRange',
  'longPosition', 'shortPosition', 'fibChannel', 'fibFan', 'gannBox', 'abcd', 'xabcd', 'cycleLines', 'callout',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidSymbol(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 120 && !/[\x00-\x1f\x7f]/.test(value);
}

function isPoint(value: unknown): value is { time: number; price: number } {
  return isRecord(value)
    && typeof value.time === 'number' && Number.isFinite(value.time)
    && typeof value.price === 'number' && Number.isFinite(value.price);
}

function sanitizeSlots(raw: unknown, fallback: unknown, defaultMode?: Mode): unknown {
  const fb = Array.isArray(fallback) ? fallback : [];
  if (!Array.isArray(raw)) return fallback;
  const out = raw
    .filter(isRecord)
    .filter(item => isValidSymbol(item.symbol) && typeof item.interval === 'string' && VALID_INTERVALS.has(item.interval as Interval))
    .slice(0, 16)
    .map(item => {
      const symbol = item.symbol as string;
      const mode = typeof item.mode === 'string' && VALID_MODES.has(item.mode as Mode)
        ? (item.mode as Mode)
        : (defaultMode ?? inferSymbolMode(symbol));
      return {
        symbol,
        interval: item.interval as Interval,
        mode,
      };
    });
  return out.length > 0 ? out : fb;
}

function sanitizeWatchlist(raw: unknown, fallback: unknown): unknown {
  if (!Array.isArray(raw)) return fallback;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    if (isValidSymbol(entry) && !seen.has(entry)) {
      seen.add(entry);
      out.push(entry);
      if (out.length >= 120) break;
    }
  }
  return out;
}

function sanitizePresets(raw: unknown, fallback: unknown): unknown {
  if (!Array.isArray(raw)) return fallback;
  const out: unknown[] = [];
  for (const entry of raw) {
    if (!isRecord(entry) || typeof entry.name !== 'string' || !entry.name.trim()) continue;
    const legacyMode = typeof entry.mode === 'string' && VALID_MODES.has(entry.mode as Mode)
      ? (entry.mode as Mode)
      : undefined;
    if (typeof entry.layout !== 'number' || !VALID_LAYOUTS.has(entry.layout)) continue;
    const slots = sanitizeSlots(entry.slots, [], legacyMode) as Array<{ symbol: string; interval: Interval; mode: Mode }>;
    if (!Array.isArray(slots) || !slots.length) continue;
    out.push({
      name: entry.name.trim().slice(0, 60),
      mode: legacyMode ?? slots[0].mode,
      layout: entry.layout,
      slots,
    });
    if (out.length >= 40) break;
  }
  return out;
}

function sanitizeChartAppearance(raw: unknown): ChartAppearance {
  if (!isRecord(raw)) return DEFAULT_CHART_APPEARANCE;
  const result = { ...DEFAULT_CHART_APPEARANCE };
  for (const key of Object.keys(DEFAULT_CHART_APPEARANCE) as Array<keyof ChartAppearance>) {
    const val = raw[key];
    if (typeof val === 'string' && HEX_COLOR.test(val)) result[key] = val.slice(0, 7);
  }
  return result;
}

function sanitizeUiPreferences(raw: unknown): UiPreferences {
  if (!isRecord(raw)) return DEFAULT_UI_PREFERENCES;
  return {
    panePriceBorder: typeof raw.panePriceBorder === 'boolean' ? raw.panePriceBorder : DEFAULT_UI_PREFERENCES.panePriceBorder,
    showSessionBar: typeof raw.showSessionBar === 'boolean' ? raw.showSessionBar : DEFAULT_UI_PREFERENCES.showSessionBar,
    showUnreportedVolumeWicks: raw.showUnreportedVolumeWicks === true,
    detailedStatus: typeof raw.detailedStatus === 'boolean' ? raw.detailedStatus : DEFAULT_UI_PREFERENCES.detailedStatus,
  };
}

function sanitizeDrawings(raw: unknown, fallback: unknown): unknown {
  if (!isRecord(raw)) return fallback;
  const result: Record<string, Drawing[]> = {};
  for (const [key, list] of Object.entries(raw)) {
    if (!isValidSymbol(key) || !Array.isArray(list)) continue;
    const clean: Drawing[] = [];
    for (const item of list) {
      if (!isRecord(item) || typeof item.tool !== 'string' || !VALID_TOOLS.has(item.tool)) continue;
      if (!isPoint(item.a)) continue;
      if (item.b !== undefined && !isPoint(item.b)) continue;
      if (item.c !== undefined && !isPoint(item.c)) continue;
      if (item.d !== undefined && !isPoint(item.d)) continue;
      if (item.e !== undefined && !isPoint(item.e)) continue;
      clean.push({
        tool: item.tool as Drawing['tool'],
        a: item.a,
        ...(item.b ? { b: item.b } : {}),
        ...(item.c ? { c: item.c } : {}),
        ...(item.d ? { d: item.d } : {}),
        ...(item.e ? { e: item.e } : {}),
        ...(typeof item.color === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(item.color) ? { color: item.color } : {}),
        ...(item.width === 1 || item.width === 2 || item.width === 3 ? { width: item.width } : {}),
        ...(typeof item.dash === 'boolean' ? { dash: item.dash } : {}),
        ...(typeof item.text === 'string' ? { text: item.text.slice(0, 240) } : {}),
      });
      if (clean.length >= 200) break;
    }
    if (clean.length > 0) result[key] = clean;
  }
  return result;
}

function sanitizeRules(raw: unknown, fallback: unknown): unknown {
  if (!Array.isArray(raw)) return fallback;
  const out: unknown[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    if (typeof item.id !== 'string' || !item.id) continue;
    if (!isValidSymbol(item.symbol)) continue;
    if (typeof item.price !== 'number' || !Number.isFinite(item.price) || item.price <= 0) continue;
    if (item.direction !== 'up' && item.direction !== 'down') continue;
    out.push({
      id: item.id,
      symbol: item.symbol,
      price: item.price,
      direction: item.direction,
      ...(typeof item.firedAt === 'number' && Number.isFinite(item.firedAt) ? { firedAt: item.firedAt } : {}),
      ...(typeof item.triggeredPrice === 'number' && Number.isFinite(item.triggeredPrice)
        ? { triggeredPrice: item.triggeredPrice }
        : {}),
    });
  }
  return out;
}

function sanitizeFlowSettings(raw: unknown): FlowOptions {
  if (!isRecord(raw)) return defaultFlowOptions;
  const levels = raw.levels === 12 || raw.levels === 16 || raw.levels === 24 || raw.levels === 48
    ? raw.levels
    : defaultFlowOptions.levels;
  const periodMinutes = typeof raw.periodMinutes === 'number' && Number.isFinite(raw.periodMinutes) && raw.periodMinutes > 0 && raw.periodMinutes <= 10080
    ? Math.trunc(raw.periodMinutes)
    : defaultFlowOptions.periodMinutes;
  const archiveSource = typeof raw.archiveSource === 'string'
    ? raw.archiveSource.slice(0, 64)
    : defaultFlowOptions.archiveSource;
  return { levels, periodMinutes, archiveSource };
}

function sanitizeStringArray(raw: unknown, fallback: unknown): unknown {
  if (!Array.isArray(raw)) return fallback;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.length > 0 && item.length <= 64 && !seen.has(item)) {
      seen.add(item);
      out.push(item);
      if (out.length >= 100) break;
    }
  }
  return out;
}

/** Validate and sanitize persisted values for any known `crocodile.studio.v1.*` key. */
export function validateStored<T>(key: string, parsed: unknown, fallback: T): T {
  switch (key) {
    case 'mode':
      return (typeof parsed === 'string' && VALID_MODES.has(parsed as Mode) ? parsed : fallback) as T;
    case 'preference':
    case 'source-preference':
      return (typeof parsed === 'string' && VALID_PREFS.has(parsed) ? parsed : fallback) as T;
    case 'layout':
      return (typeof parsed === 'number' && VALID_LAYOUTS.has(parsed) ? parsed : fallback) as T;
    case 'slots':
      return sanitizeSlots(parsed, fallback) as T;
    case 'live-slots':
    case 'stock-slots':
    case 'lake-slots':
      return sanitizeSlots(parsed, fallback, key === 'live-slots' ? 'live' : key === 'stock-slots' ? 'stock' : 'lake') as T;
    case 'watch':
    case 'watch-live':
    case 'watch-stock':
    case 'watch-lake':
      return sanitizeWatchlist(parsed, fallback) as T;
    case 'presets':
      return sanitizePresets(parsed, fallback) as T;
    case 'drawings':
      return sanitizeDrawings(parsed, fallback) as T;
    case 'rules':
      return sanitizeRules(parsed, fallback) as T;
    case 'flow-settings':
      return sanitizeFlowSettings(parsed) as T;
    case 'chart-type':
      return (typeof parsed === 'string' && VALID_CHART_TYPES.has(parsed as ChartType) ? parsed : fallback) as T;
    case 'extended-hours-v2':
      return (typeof parsed === 'boolean' ? parsed : fallback) as T;
    case 'studies':
      return normalizeStudies(parsed) as T;
    case 'favorite-studies':
      return sanitizeStringArray(parsed, fallback) as T;
    case 'chart-appearance':
      return sanitizeChartAppearance(parsed) as T;
    case 'ui-prefs':
      return sanitizeUiPreferences(parsed) as T;
    default:
      return fallback;
  }
}

export const SHARED_STORAGE_KEYS = new Set<string>([
  'extended-hours-v2', 'chart-type', 'studies', 'chart-appearance', 'ui-prefs',
]);

export function resetStudioStorage(): void {
  try {
    const removeKeys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith('crocodile.studio.')) removeKeys.push(k);
    }
    for (const k of removeKeys) localStorage.removeItem(k);
  } catch {
    // Ignore storage denial
  }
}
