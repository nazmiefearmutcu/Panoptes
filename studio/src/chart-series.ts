import {
  AreaSeries, BarSeries, BaselineSeries, CandlestickSeries, HistogramSeries,
  LineSeries, LineType, type IChartApi, type ISeriesApi, type SeriesType, type UTCTimestamp,
} from 'lightweight-charts';
import { livePrice, type Bar, type ChartType } from './data';
import type { ChartAppearance } from './chart-theme';

export const chartTypes: Record<ChartType, string> = {
  candles: 'Mum',
  hollow: 'İçi boş mum',
  volumeCandles: 'Hacimli mum',
  bars: 'OHLC çubuk',
  hlcBars: 'HLC çubuk',
  highLow: 'En yüksek / düşük',
  line: 'Çizgi',
  lineMarkers: 'Noktalı çizgi',
  stepLine: 'Basamaklı çizgi',
  area: 'Alan',
  hlcArea: 'HLC alan',
  baseline: 'Temel çizgi',
  columns: 'Sütunlar',
  heikin: 'Heikin Ashi',
  renko: 'Renko',
  kagi: 'Kagi',
  lineBreak: 'Çizgi kırılımı (3)',
  rangeBars: 'Aralık barları',
};

export const chartTypeGroups: Array<{ label: string; items: ChartType[] }> = [
  { label: 'Mumlar', items: ['candles', 'hollow', 'volumeCandles', 'heikin'] },
  { label: 'Çubuklar', items: ['bars', 'hlcBars', 'highLow', 'columns'] },
  { label: 'Çizgi ve Alan', items: ['line', 'lineMarkers', 'stepLine', 'area', 'hlcArea', 'baseline'] },
  { label: 'Fiyat Bazlı', items: ['renko', 'kagi', 'lineBreak', 'rangeBars'] },
];

export type ChartSeriesPoint =
  | { time: UTCTimestamp; open: number; high: number; low: number; close: number; color?: string; borderColor?: string; wickColor?: string }
  | { time: UTCTimestamp; value: number; color?: string };

const TRANSFORMED_TYPES = new Set<ChartType>([
  'hollow', 'volumeCandles', 'highLow', 'hlcArea', 'baseline', 'columns',
  'heikin', 'renko', 'kagi', 'lineBreak', 'rangeBars',
]);

export function isTransformedChartType(type: ChartType): boolean {
  return TRANSFORMED_TYPES.has(type);
}

const t = (value: number) => value as UTCTimestamp;

function hexAlpha(hex: string, alpha: number): string {
  const clean = hex.startsWith('#') ? hex.slice(1, 7) : hex;
  const r = Number.parseInt(clean.slice(0, 2) || '4e', 16);
  const g = Number.parseInt(clean.slice(2, 4) || 'c7', 16);
  const b = Number.parseInt(clean.slice(4, 6) || 'ae', 16);
  return `rgba(${r}, ${g}, ${b}, ${Math.max(0.05, Math.min(1, alpha)).toFixed(2)})`;
}

function estimateAtr14(bars: readonly Bar[]): number[] {
  const atr: number[] = [];
  let prevClose = bars[0]?.close ?? 0;
  let running = 0;
  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i];
    const tr = Math.max(bar.high - bar.low, Math.abs(bar.high - prevClose), Math.abs(bar.low - prevClose));
    running = i === 0 ? tr : i < 14 ? (running * i + tr) / (i + 1) : (running * 13 + tr) / 14;
    atr.push(Math.max(running, bar.close * 0.002, 1e-8));
    prevClose = bar.close;
  }
  return atr;
}

function heikinAshi(bars: readonly Bar[]) {
  let prevOpen = 0;
  let prevClose = 0;
  return bars.map((bar, index) => {
    const close = (bar.open + bar.high + bar.low + bar.close) / 4;
    const open = index ? (prevOpen + prevClose) / 2 : (bar.open + bar.close) / 2;
    prevOpen = open;
    prevClose = close;
    return {
      time: t(bar.time),
      open,
      close,
      high: Math.max(bar.high, open, close),
      low: Math.min(bar.low, open, close),
    };
  });
}

function renkoBars(bars: readonly Bar[]) {
  if (!bars.length) return [];
  const atr = estimateAtr14(bars);
  const out: Array<{ time: UTCTimestamp; open: number; high: number; low: number; close: number }> = [];
  let top = bars[0].close;
  let bottom = bars[0].close;
  for (let i = 0; i < bars.length; i++) {
    const brick = Math.max(atr[i] * 0.85, bars[i].close * 0.003, 1e-8);
    const close = bars[i].close;
    if (close >= top + brick) {
      const steps = Math.min(20, Math.floor((close - top) / brick));
      const openVal = top;
      top += steps * brick;
      bottom = top - brick;
      out.push({ time: t(bars[i].time), open: openVal, high: top, low: openVal, close: top });
    } else if (close <= bottom - brick) {
      const steps = Math.min(20, Math.floor((bottom - close) / brick));
      const openVal = bottom;
      bottom -= steps * brick;
      top = bottom + brick;
      out.push({ time: t(bars[i].time), open: openVal, high: openVal, low: bottom, close: bottom });
    }
  }
  if (!out.length) {
    const last = bars[bars.length - 1];
    out.push({ time: t(last.time), open: last.open, high: last.high, low: last.low, close: last.close });
  }
  return out;
}

function kagiPoints(bars: readonly Bar[], app: ChartAppearance) {
  if (!bars.length) return [];
  const atr = estimateAtr14(bars);
  const out: Array<{ time: UTCTimestamp; value: number; color: string }> = [];
  let dir: 1 | -1 = bars[bars.length - 1].close >= bars[0].close ? 1 : -1;
  let extreme = bars[0].close;
  let shoulder = extreme;
  let waist = extreme;
  let yang = dir > 0;
  for (let i = 0; i < bars.length; i++) {
    const rev = Math.max(atr[i] * 1.1, bars[i].close * 0.004, 1e-8);
    const close = bars[i].close;
    let changed = false;
    if (dir === 1) {
      if (close > extreme) {
        extreme = close;
        if (extreme > shoulder) yang = true;
        changed = true;
      } else if (close <= extreme - rev) {
        shoulder = extreme;
        dir = -1;
        extreme = close;
        if (extreme < waist) yang = false;
        changed = true;
      }
    } else {
      if (close < extreme) {
        extreme = close;
        if (extreme < waist) yang = false;
        changed = true;
      } else if (close >= extreme + rev) {
        waist = extreme;
        dir = 1;
        extreme = close;
        if (extreme > shoulder) yang = true;
        changed = true;
      }
    }
    if (changed || i === 0 || i === bars.length - 1) {
      out.push({ time: t(bars[i].time), value: close, color: yang ? app.upColor : app.downColor });
    }
  }
  return out;
}

function threeLineBreak(bars: readonly Bar[]) {
  if (!bars.length) return [];
  const lines: Array<{ open: number; close: number }> = [];
  const out: Array<{ time: UTCTimestamp; open: number; high: number; low: number; close: number }> = [];
  for (const bar of bars) {
    if (!lines.length) {
      const open = bar.open;
      const close = bar.close;
      lines.push({ open, close });
      out.push({ time: t(bar.time), open, high: Math.max(open, close), low: Math.min(open, close), close });
      continue;
    }
    const prev = lines[lines.length - 1];
    const last3 = lines.slice(-3);
    const highest = Math.max(...last3.map(l => Math.max(l.open, l.close)));
    const lowest = Math.min(...last3.map(l => Math.min(l.open, l.close)));
    const prevUp = prev.close >= prev.open;
    if (bar.close > (prevUp ? prev.close : highest)) {
      const open = prev.close;
      const close = bar.close;
      lines.push({ open, close });
      out.push({ time: t(bar.time), open, high: close, low: open, close });
    } else if (bar.close < (prevUp ? lowest : prev.close)) {
      const open = prev.close;
      const close = bar.close;
      lines.push({ open, close });
      out.push({ time: t(bar.time), open, high: open, low: close, close });
    }
  }
  return out;
}

function rangeSeriesBars(bars: readonly Bar[]) {
  if (!bars.length) return [];
  const atr = estimateAtr14(bars);
  const out: Array<{ time: UTCTimestamp; open: number; high: number; low: number; close: number }> = [];
  let open = bars[0].open;
  let high = bars[0].high;
  let low = bars[0].low;
  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i];
    const target = Math.max(atr[i] * 0.9, bar.close * 0.003, 1e-8);
    high = Math.max(high, bar.high);
    low = Math.min(low, bar.low);
    if (high - low >= target || i === bars.length - 1) {
      out.push({ time: t(bar.time), open, high, low, close: bar.close });
      open = bar.close;
      high = bar.close;
      low = bar.close;
    }
  }
  return out;
}

export function bodyOnlyCandle(bar: Bar, type: ChartType, showUnreportedVolumeWicks: boolean): boolean {
  return !showUnreportedVolumeWicks && (type === 'candles' || type === 'hollow' || type === 'volumeCandles') &&
    bar.feed?.provider === 'yahoo_chart' && (bar.session === 'pre' || bar.session === 'post') &&
    (bar.volume == null || bar.volume === 0);
}

function candlePoint(bar: Bar, type: ChartType, showUnreportedVolumeWicks: boolean) {
  const bodyOnly = bodyOnlyCandle(bar, type, showUnreportedVolumeWicks);
  return {
    time: t(bar.time), open: bar.open, close: bar.close,
    high: bodyOnly ? Math.max(bar.open, bar.close) : bar.high,
    low: bodyOnly ? Math.min(bar.open, bar.close) : bar.low,
  };
}

export function singlePointForType(bar: Bar, type: ChartType, showUnreportedVolumeWicks = false): ChartSeriesPoint {
  const time = t(bar.time);
  switch (type) {
    case 'candles':
    case 'bars':
    case 'hlcBars':
      return candlePoint(bar, type, showUnreportedVolumeWicks);
    case 'hlcArea':
      return { time, value: (bar.high + bar.low + bar.close) / 3 };
    default:
      return { time, value: bar.close };
  }
}

export function transformSeriesData(bars: readonly Bar[], type: ChartType, app: ChartAppearance, showUnreportedVolumeWicks = false): ChartSeriesPoint[] {
  switch (type) {
    case 'candles':
    case 'bars':
    case 'hlcBars':
      return bars.map(bar => candlePoint(bar, type, showUnreportedVolumeWicks));
    case 'hollow':
      return bars.map((bar, index) => {
        const prevClose = index > 0 ? bars[index - 1].close : bar.open;
        const upMove = bar.close >= prevClose;
        const c = upMove ? app.upColor : app.downColor;
        return {
          ...candlePoint(bar, type, showUnreportedVolumeWicks),
          color: bar.close >= bar.open ? 'transparent' : c,
          borderColor: c,
          wickColor: upMove ? app.wickUpColor : app.wickDownColor,
        };
      });
    case 'volumeCandles':
      return bars.map((bar, index) => {
        let sum = 0;
        let count = 0;
        for (let k = Math.max(0, index - 19); k <= index; k++) {
          const v = bars[k].volume;
          if (v != null && Number.isFinite(v) && v > 0) { sum += v; count++; }
        }
        const avg = count ? sum / count : 0;
        const ratio = avg && bar.volume != null ? bar.volume / avg : 1;
        const alpha = Math.max(0.22, Math.min(1, ratio * 0.6));
        const base = bar.close >= bar.open ? app.upColor : app.downColor;
        return {
          ...candlePoint(bar, type, showUnreportedVolumeWicks),
          color: hexAlpha(base, alpha),
          borderColor: hexAlpha(bar.close >= bar.open ? app.borderUpColor : app.borderDownColor, Math.max(0.45, alpha)),
          wickColor: bar.close >= bar.open ? app.wickUpColor : app.wickDownColor,
        };
      });
    case 'highLow':
      return bars.map(bar => {
        const up = bar.close >= bar.open;
        const col = up ? app.upColor : app.downColor;
        return {
          time: t(bar.time), open: bar.low, high: bar.high, low: bar.low, close: bar.high,
          color: col, borderColor: col, wickColor: col,
        };
      });
    case 'line':
    case 'lineMarkers':
    case 'stepLine':
    case 'area':
    case 'baseline':
      return bars.map(bar => ({ time: t(bar.time), value: bar.close }));
    case 'hlcArea':
      return bars.map(bar => ({ time: t(bar.time), value: (bar.high + bar.low + bar.close) / 3 }));
    case 'columns':
      return bars.map(bar => ({
        time: t(bar.time),
        value: bar.close,
        color: bar.close >= bar.open ? hexAlpha(app.upColor, 0.85) : hexAlpha(app.downColor, 0.85),
      }));
    case 'heikin':
      return heikinAshi(bars);
    case 'renko':
      return renkoBars(bars);
    case 'kagi':
      return kagiPoints(bars, app);
    case 'lineBreak':
      return threeLineBreak(bars);
    case 'rangeBars':
      return rangeSeriesBars(bars);
  }
}

export function buildMainSeries(chart: IChartApi, type: ChartType, app: ChartAppearance, basePrice = 0): ISeriesApi<SeriesType> {
  const priceFormat = { type: 'custom' as const, formatter: livePrice, minMove: .00000001 };
  switch (type) {
    case 'line':
      return chart.addSeries(LineSeries, { color: app.lineColor, lineWidth: 2, priceFormat });
    case 'lineMarkers':
      return chart.addSeries(LineSeries, { color: app.lineColor, lineWidth: 2, pointMarkersVisible: true, pointMarkersRadius: 3, priceFormat });
    case 'stepLine':
    case 'kagi':
      return chart.addSeries(LineSeries, { color: app.lineColor, lineWidth: 2, lineType: LineType.WithSteps, priceFormat });
    case 'area':
    case 'hlcArea':
      return chart.addSeries(AreaSeries, {
        lineColor: app.lineColor, topColor: hexAlpha(app.lineColor, 0.4), bottomColor: hexAlpha(app.lineColor, 0.02),
        lineWidth: 2, priceFormat,
      });
    case 'baseline':
      return chart.addSeries(BaselineSeries, {
        baseValue: { type: 'price', price: basePrice },
        topLineColor: app.upColor,
        topFillColor1: hexAlpha(app.upColor, 0.32),
        topFillColor2: hexAlpha(app.upColor, 0.03),
        bottomLineColor: app.downColor,
        bottomFillColor1: hexAlpha(app.downColor, 0.03),
        bottomFillColor2: hexAlpha(app.downColor, 0.32),
        lineWidth: 2,
        priceFormat,
      });
    case 'columns':
      return chart.addSeries(HistogramSeries, { color: app.upColor, priceFormat });
    case 'bars':
      return chart.addSeries(BarSeries, { upColor: app.upColor, downColor: app.downColor, openVisible: true, priceFormat });
    case 'hlcBars':
      return chart.addSeries(BarSeries, { upColor: app.upColor, downColor: app.downColor, openVisible: false, priceFormat });
    default:
      return chart.addSeries(CandlestickSeries, {
        upColor: app.upColor,
        downColor: app.downColor,
        borderVisible: type === 'hollow' || type === 'volumeCandles' || app.borderUpColor !== app.upColor || app.borderDownColor !== app.downColor,
        borderUpColor: app.borderUpColor,
        borderDownColor: app.borderDownColor,
        wickUpColor: app.wickUpColor,
        wickDownColor: app.wickDownColor,
        priceFormat,
      });
  }
}

export function applySeriesAppearance(series: ISeriesApi<SeriesType>, type: ChartType, app: ChartAppearance, basePrice?: number): void {
  switch (type) {
    case 'line':
    case 'lineMarkers':
    case 'stepLine':
    case 'kagi':
      series.applyOptions({ color: app.lineColor });
      break;
    case 'area':
    case 'hlcArea':
      series.applyOptions({
        lineColor: app.lineColor,
        topColor: hexAlpha(app.lineColor, 0.4),
        bottomColor: hexAlpha(app.lineColor, 0.02),
      });
      break;
    case 'baseline':
      series.applyOptions({
        ...(basePrice !== undefined ? { baseValue: { type: 'price', price: basePrice } } : {}),
        topLineColor: app.upColor,
        topFillColor1: hexAlpha(app.upColor, 0.32),
        topFillColor2: hexAlpha(app.upColor, 0.03),
        bottomLineColor: app.downColor,
        bottomFillColor1: hexAlpha(app.downColor, 0.03),
        bottomFillColor2: hexAlpha(app.downColor, 0.32),
      });
      break;
    case 'columns':
      series.applyOptions({ color: app.upColor });
      break;
    case 'bars':
    case 'hlcBars':
      series.applyOptions({ upColor: app.upColor, downColor: app.downColor });
      break;
    default:
      series.applyOptions({
        upColor: app.upColor,
        downColor: app.downColor,
        borderVisible: type === 'hollow' || type === 'volumeCandles' || app.borderUpColor !== app.upColor || app.borderDownColor !== app.downColor,
        borderUpColor: app.borderUpColor,
        borderDownColor: app.borderDownColor,
        wickUpColor: app.wickUpColor,
        wickDownColor: app.wickDownColor,
      });
  }
}
