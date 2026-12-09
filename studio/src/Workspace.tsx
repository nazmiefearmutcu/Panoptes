import { Suspense, lazy, memo, useEffect, useMemo, useRef, useState } from 'react';
import { Activity, ArrowDownUp, BellPlus, CandlestickChart, ChevronLeft, Clock, Download, Ellipsis, History, Pause, Play, RotateCcw, SkipForward, Star, Waves } from 'lucide-react';
import { Chart } from './Chart';
import { chartTypeGroups, chartTypes } from './chart-series';
import type { ChartAppearance, UiPreferences } from './chart-theme';
import { formatLiveClock, projectedTimeLabel } from './chart-time';
import { DEFAULT_STUDIES, INDICATOR_MAP, normalizeStudies } from './indicators/catalog';
import { createStudyInstance, type IndicatorSpec, type StudyInstance } from './indicators/types';
import { LiveCandles, StockLiveCandles, liveBarTime, millisecondTime, useMarketFeed, useStockStream } from './live-feed';
import { LiveStudyProjection } from './live-studies';
import { TraceBuffer } from './trace-buffer';
import { useStockQuote } from './stock-quote';
import type { DrawingMode } from './SharedDrawingBar';
import {
  formatSessionClock, formatSessionCountdown, formatSessionDayTag, formatSessionExchangeRange,
  resolveSessionWindows, sessionLabels, sessionPhaseLabels,
} from './stock-sessions';
import { binanceSpot, feedLabel, sameFeed } from './feed-identity';
import { TickerIcon } from './TickerIcon';
import type { AlertIntent } from './QuickAlert';
import {
  amount, barsUrl, cancelChartWarmup, exportBars, intervals, intervalLabel, livePrice, percent, price, scheduleChartWarmup, shortSymbol,
  seconds, stockIntervals, timestamp, tone, useChartData, useRequest, useStored, wantsFullHistory, warmChart,
  type Bar, type BarPage, type ChartType, type Depth, type Drawing, type Interval, type MarketRow, type Mode, type SessionSchedule,
} from './data';

const IndicatorPicker = lazy(() => import('./IndicatorPicker').then(module => ({ default: module.IndicatorPicker })));
const IndicatorSettings = lazy(() => import('./IndicatorSettings').then(module => ({ default: module.IndicatorSettings })));
const OrderFlow = lazy(() => import('./OrderFlow').then(module => ({ default: module.OrderFlow })));
const RealtimeTrace = lazy(() => import('./RealtimeTrace').then(module => ({ default: module.RealtimeTrace })));

export type Slot = { symbol: string; interval: Interval; mode: Mode };
type Replay = { bars: Bar[]; index: number };
type StockDelta = {
  symbol: string;
  interval: Interval;
  method: 'native_directional_volume';
  source: string | null;
  bars: { time: number; delta: number }[];
};
const noDrawings: Drawing[] = [];
const noBars: Bar[] = [];
const legacyDrawingIntervals = new Set<string>([...intervals, ...stockIntervals]);

export function isLegacyDrawingKey(entryKey: string, drawingKey: string) {
  return entryKey.startsWith(`${drawingKey}:`) && legacyDrawingIntervals.has(entryKey.slice(drawingKey.length + 1));
}

export function LiveClock({ label }: { label?: string }) {
  const [text, setText] = useState(() => formatLiveClock());
  useEffect(() => {
    const tick = () => setText(formatLiveClock());
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, []);
  return <span className="pane-clock" title="Yerel sistem saati"><Clock size={12} /> {label ? `${label} ` : ''}{text}</span>;
}

export type SessionStripProps = {
  schedule?: SessionSchedule;
  extended: boolean;
  includeOvernight: boolean;
  fallbackBounds?: { start: number; end: number };
  nowSec?: number;
};

export const SessionStrip = memo(function SessionStrip({
  schedule, extended, includeOvernight, fallbackBounds, nowSec,
}: SessionStripProps) {
  const [tickSec, setTickSec] = useState(() => nowSec ?? Math.floor(Date.now() / 1000));
  useEffect(() => {
    if (nowSec !== undefined) return;
    const sync = () => {
      if (!document.hidden) setTickSec(Math.floor(Date.now() / 1000));
    };
    sync();
    const id = window.setInterval(sync, 1000);
    document.addEventListener('visibilitychange', sync);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', sync);
    };
  }, [nowSec]);

  const effectiveNow = nowSec ?? tickSec;
  const resolved = resolveSessionWindows(schedule, effectiveNow, { extended, includeOvernight, fallbackBounds });
  if (!resolved) return null;

  const { current, next, nextRegular } = resolved;
  let currentPill;
  if (current) {
    const curOpen = formatSessionClock(current.start);
    const curClose = formatSessionClock(current.end);
    const curRemain = formatSessionCountdown(current.end - effectiveNow);
    const curExch = formatSessionExchangeRange(current, schedule?.timeZone);
    const closeVerb = current.session === 'break' ? 'Bitiş' : 'Kapanış';
    const curTitle = [
      `${sessionPhaseLabels[current.session]}: ${curOpen} – ${curClose}`,
      `${closeVerb}a ${curRemain}`,
      curExch ? `Borsa saati: ${curExch}` : undefined,
    ].filter(Boolean).join(' · ');
    currentPill = <span className={`session-pill session-pill-current chart-session-${current.session}`} title={curTitle}>
      <i className="session-dot" aria-hidden="true" />
      <span className="session-name">{sessionPhaseLabels[current.session]}</span>
      <span className="session-sep" aria-hidden="true">·</span>
      <span>{closeVerb} <b>{curClose}</b></span>
      <em className="session-countdown">{curRemain}</em>
    </span>;
  } else {
    const nextOpenRemain = next ? formatSessionCountdown(next.start - effectiveNow) : undefined;
    const closedTitle = nextOpenRemain ? `Piyasa kapalı · Sonraki seans açılışına ${nextOpenRemain}` : 'Piyasa kapalı';
    currentPill = <span className="session-pill session-pill-current session-pill-closed" title={closedTitle}>
      <i className="session-dot" aria-hidden="true" />
      <span className="session-name">Piyasa kapalı</span>
      {nextOpenRemain && <>
        <span className="session-sep" aria-hidden="true">·</span>
        <em className="session-countdown">Açılışa {nextOpenRemain}</em>
      </>}
    </span>;
  }

  let nextPill;
  if (next) {
    const dayTag = formatSessionDayTag(next.start, effectiveNow);
    const openClock = formatSessionClock(next.start);
    const closeClock = formatSessionClock(next.end);
    const openRemain = formatSessionCountdown(next.start - effectiveNow);
    const nextExch = formatSessionExchangeRange(next, schedule?.timeZone);
    const regNote = next.session !== 'regular' && nextRegular
      ? (() => {
        const regDay = formatSessionDayTag(nextRegular.start, effectiveNow);
        return `Sonraki normal seans: ${regDay ? `${regDay} ` : ''}${formatSessionClock(nextRegular.start)} – ${formatSessionClock(nextRegular.end)}`;
      })()
      : undefined;
    const nextTitle = [
      `Sonraki ${sessionPhaseLabels[next.session]}: ${dayTag ? `${dayTag} ` : ''}${openClock} – ${closeClock}`,
      `Açılışa ${openRemain}`,
      nextExch ? `Borsa saati: ${nextExch}` : undefined,
      regNote,
    ].filter(Boolean).join(' · ');
    nextPill = <span className={`session-pill session-pill-next chart-session-${next.session}`} title={nextTitle}>
      <span className="session-kicker">Sonraki</span>
      <span className="session-name">{sessionPhaseLabels[next.session]}</span>
      {dayTag && <><span className="session-sep" aria-hidden="true">·</span><b>{dayTag}</b></>}
      <span className="session-sep" aria-hidden="true">·</span>
      <span>Açılış <b>{openClock}</b></span>
      <span className="session-sep" aria-hidden="true">·</span>
      <span>Kapanış <b>{closeClock}</b></span>
    </span>;
  }

  return <div className="session-strip" aria-label="Seans bilgisi">
    {currentPill}
    {nextPill}
  </div>;
});

function metric(value: number | undefined, label: string, formatter = price) {
  return <div><span>{label}</span><strong>{formatter(value)}</strong></div>;
}

function DepthPanel({ depth, error, retry }: { depth?: Depth; error?: string; retry: () => void }) {
  const bids = depth?.bids ?? [];
  const asks = depth?.asks ?? [];
  const max = Math.max(1e-12, ...bids.map(row => row[1]), ...asks.map(row => row[1]));
  const hasBook = bids.length > 0 || asks.length > 0;
  const sourceBadge = depth?.sourceLabel ?? (depth?.source === 'binance' ? 'Binance Spot' : depth?.source);
  const shownPrice = depth?.lastKnown ?? depth?.last;
  function levels(rows: [number, number][], side: 'ask' | 'bid') {
    if (!rows.length) return <p className="muted">—</p>;
    return rows.slice(0, 8).map(([value, size]) => <div className={`depth-row ${side}`} key={value}>
      <i style={{ width: `${size / max * 100}%` }} /><span>{price(value)}</span><span>{amount(size)}</span>
    </div>);
  }
  return <div className="depth-panel">
    <div className="depth-heading">
      <Waves size={17} /> <strong>Emir defteri</strong>
      {sourceBadge && <span>{sourceBadge}</span>}
      {depth?.delaySeconds ? <span>· {Math.ceil(depth.delaySeconds / 60)} dk gecikmeli</span> : null}
      <span>{depth ? `· ${timestamp(depth.observedAt, true)}` : 'Anlık görüntü'}</span>
    </div>
    {error && <p role="alert" className="muted">{error} <button className="text-button" onClick={retry}>Tekrar dene</button></p>}
    {!depth && !error && <p className="muted">Emir seviyeleri alınıyor…</p>}
    {depth && !hasBook && <div className="depth-summary">
      <p className="muted">{depth.note ?? 'Seans dışı veya bu kaynakta aktif emir defteri yok.'}</p>
      <div className="depth-summary-metrics">
        {shownPrice != null && <span>Son fiyat: <strong>{price(shownPrice)}{depth.currency ? ` ${depth.currency}` : ''}</strong></span>}
        {depth.volume != null && <span>Hacim: <strong>{amount(depth.volume)}</strong></span>}
      </div>
    </div>}
    {depth && hasBook && <div className="depth-columns">
      <div><h3>Alış fiyatı <small>Miktar</small></h3>{levels(bids, 'bid')}</div>
      <div><h3>Satış fiyatı <small>Miktar</small></h3>{levels(asks, 'ask')}</div>
    </div>}
  </div>;
}

type PaneProps = {
  index: number;
  dropTarget: boolean;
  equityLive?: 'iex' | 'sip' | null;
  stockStream?: 'yahoo' | null;
  slot: Slot;
  active: boolean;
  layout: number;
  market?: MarketRow;
  watch: string[];
  appearance: ChartAppearance;
  uiPrefs: UiPreferences;
  drawingMode: DrawingMode;
  onDrawingModeChange: (mode: DrawingMode) => void;
  drawingMagnet: boolean;
  bulkTraceValue?: boolean;
  bulkTraceRevision?: number;
  setInterval: (interval: Interval) => void;
  activate: () => void;
  pin: () => void;
  openBistArchive: () => void;
  onOpenAppearance: () => void;
  alert: (intent: AlertIntent) => void;
  alertPrices?: number[];
  drawingMap: Record<string, Drawing[]>;
  setDrawings: (key: string, drawings: Drawing[]) => void;
};

export const WorkspacePane = memo(function WorkspacePane(props: PaneProps) {
  const { slot: { symbol, interval, mode }, active, layout, market, watch, appearance, uiPrefs } = props;
  const stockQuote = useStockQuote(mode === 'stock' ? symbol : null, active ? (layout <= 2 ? 3000 : 6000) : 60000);
  const sessionStart = stockQuote?.sessionStart;
  const sessionEnd = stockQuote?.sessionEnd;
  const quoteTime = stockQuote?.time;
  const regularQuote = sessionStart !== undefined && sessionEnd !== undefined && quoteTime !== undefined &&
    quoteTime >= sessionStart && quoteTime < sessionEnd;
  const [extendedHours, setExtendedHours] = useStored('extended-hours-v2', true);
  const useExtended = mode === 'stock' && extendedHours;
  const stockPeriod = regularQuote && active
    ? sessionStart + (interval === '1d' || interval === '1w' ? 0 : Math.floor((quoteTime - sessionStart) / seconds[interval]) * seconds[interval]) : undefined;
  const chart = useChartData(mode, symbol, interval, active, stockPeriod, useExtended);
  const section = useRef<HTMLElement>(null);
  const [type, setType] = useStored<ChartType>('chart-type', 'candles');
  const [rawStudies, setRawStudies] = useStored<unknown>('studies', DEFAULT_STUDIES);
  const studies = useMemo(() => normalizeStudies(rawStudies), [rawStudies]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [editingStudyId, setEditingStudyId] = useState<string>();
  const [previewDraft, setPreviewDraft] = useState<StudyInstance>();
  const [log, setLog] = useState(false);
  const [depthOpen, setDepthOpen] = useState(false);
  const [flowOpen, setFlowOpen] = useState(false);
  const [traceOpen, setTraceOpen] = useState(false);
  const [comparison, setComparison] = useState('');
  const [replay, setReplay] = useState<Replay>();
  const [speed, setSpeed] = useState(1);
  const [playing, setPlaying] = useState(false);
  const [tickDir, setTickDir] = useState<'up' | 'down' | null>(null);
  const prevTickPrice = useRef<{ symbol: string; price?: number }>({ symbol });
  const candles = useRef<LiveCandles>(null);
  const stockCandles = useRef<StockLiveCandles>(null);
  const projection = useRef<LiveStudyProjection>(null);
  const trace = useRef<TraceBuffer>(null);
  candles.current ??= new LiveCandles();
  stockCandles.current ??= new StockLiveCandles();
  trace.current ??= new TraceBuffer();
  const equity = mode === 'stock' && !!props.equityLive && /^[A-Z][A-Z0-9]{0,5}(?:\.[A-Z])?(?:@(XNAS|XNYS|ARCX|XASE|BATS|IEXG))?$/.test(symbol);
  const traceAvailable = mode === 'live' || equity;
  useEffect(() => {
    if (props.bulkTraceRevision) setTraceOpen(Boolean(props.bulkTraceValue));
  }, [props.bulkTraceRevision, props.bulkTraceValue]);
  const showTrace = traceOpen && traceAvailable && !replay;
  const chartFeed = chart.data?.feed;
  const sessionCoverage = chart.data?.sessionCoverage;
  const live = useMarketFeed(traceAvailable && !replay ? symbol : null, equity ? undefined : interval, events => {
    if (mode !== 'live' || (chartFeed && !sameFeed(chartFeed, binanceSpot))) return;
    candles.current?.apply(events, interval, chartFeed ? chart.bars.at(-1) : undefined);
  }, { quotes: mode === 'live' && (active || showTrace), equity, equityScope: equity ? props.equityLive ?? undefined : undefined,
    onMessage: event => trace.current?.append(event), onDiscontinuity: () => {
      trace.current?.clear();
      if (mode === 'live') {
        candles.current?.reset();
        chart.reconcile();
      }
    } });
  const liveBars = useMemo(() => {
    if (replay || mode !== 'live') return undefined;
    const tail = candles.current!.tail(chart.bars.at(-1));
    if (!tail.length) return undefined;
    projection.current ??= new LiveStudyProjection();
    return projection.current.project(chart.bars, tail);
  }, [chart.bars, live.candleRevision, replay, mode]);
  const compare = useRequest<BarPage>(comparison && comparison !== symbol && layout === 1 ? barsUrl(mode, comparison, interval, undefined, 650, false, false, wantsFullHistory(mode, interval)) : null, mode === 'live' ? 18000 : 0);
  const canDepth = ((mode === 'live' && symbol.startsWith('binance:')) || mode === 'stock') && layout === 1 && !replay;
  const depth = useRequest<Depth>(
    depthOpen && canDepth ? `/api/depth?mode=${mode}&symbol=${encodeURIComponent(symbol)}` : null,
    mode === 'stock' ? 15000 : 10000,
  );
  const drawingKey = `${mode}:${symbol}`;
  const drawings = useMemo(() => {
    const shared = props.drawingMap[drawingKey];
    if (shared !== undefined) return shared;
    const migrated: Drawing[] = [];
    for (const [entryKey, list] of Object.entries(props.drawingMap)) {
      if (isLegacyDrawingKey(entryKey, drawingKey) && list.length) migrated.push(...list);
    }
    return migrated.length ? migrated : noDrawings;
  }, [props.drawingMap, drawingKey]);
  const stockStreamEnabled = mode === 'stock' && !replay && !!props.stockStream;
  const openBar = !replay && mode === 'stock' ? chart.data?.openBar : undefined;
  const forming = openBar && openBar.time > (chart.bars.at(-1)?.time ?? -Infinity) ? openBar : undefined;
  const quoteMatchesSymbol = !chart.data || chart.data.symbol === stockQuote?.symbol;
  const stockPrice = quoteMatchesSymbol ? stockQuote?.price : undefined;
  const stockTime = stockQuote?.time;
  const alignedStockPrice = forming && quoteMatchesSymbol && sameFeed(forming.feed, stockQuote?.feed) && stockTime !== undefined &&
    stockTime >= Math.max(forming.sampledAt, forming.startTime ?? forming.time) &&
    stockTime < forming.endTime ? stockPrice : undefined;
  const baseBands = useMemo(() => {
    if (replay) return replay.bars.slice(0, replay.index + 1);
    if (!forming) return chart.bars;
    const candle = alignedStockPrice === undefined ? forming : {
      ...forming, close: alignedStockPrice, high: Math.max(forming.high, alignedStockPrice), low: Math.min(forming.low, alignedStockPrice),
    };
    return [...chart.bars, ...(projection.current ??= new LiveStudyProjection()).project(chart.bars, [candle])];
  }, [replay, chart.bars, forming, alignedStockPrice]);
  const stockBaseRef = useRef({ baseBands, interval, useExtended, sessionStart });
  stockBaseRef.current = { baseBands, interval, useExtended, sessionStart };
  useEffect(() => {
    candles.current?.reset();
    stockCandles.current?.reset();
    trace.current?.clear();
    setReplay(undefined);
    setPlaying(false);
    setTickDir(null);
    prevTickPrice.current = { symbol };
  }, [mode, symbol, interval, useExtended]);
  const latestClosedTime = chart.bars.at(-1)?.time;
  useEffect(() => {
    if (latestClosedTime !== undefined) {
      stockCandles.current?.pruneBefore(latestClosedTime);
    }
  }, [latestClosedTime]);
  const stockStream = useStockStream(
    stockStreamEnabled ? symbol : null,
    ticks => {
      const ref = stockBaseRef.current;
      stockCandles.current?.apply(ticks, ref.interval, ref.baseBands, ref.useExtended, ref.sessionStart);
    },
    () => {
      trace.current?.clear();
      stockCandles.current?.reset();
      chart.reconcile();
    },
  );
  const bands = useMemo(() => {
    if (replay || mode !== 'stock' || !stockStreamEnabled || !stockCandles.current) return baseBands;
    const { history, tail } = stockCandles.current.merge(baseBands);
    if (!tail.length) return baseBands;
    return [...history, ...(projection.current ??= new LiveStudyProjection()).project(history, tail)];
  }, [replay, mode, stockStreamEnabled, baseBands, stockStream.revision]);
  const current = liveBars?.at(-1) ?? bands.at(-1);
  const previous = bands.at(-2);
  const change = current && previous?.close ? 100 * (current.close / previous.close - 1) : undefined;
  const intervalsForMode = mode === 'stock' ? chart.data?.supportedIntervals ?? stockIntervals : intervals;
  const symbolLabel = shortSymbol(symbol, chart.data?.label);
  const deltaSelected = layout <= 2 && studies.some(s => s.type === 'delta');
  const deltaStart = chart.bars[0]?.time;
  const deltaEnd = chart.bars.at(-1)?.time;
  const deltaUrl = mode === 'stock' && deltaSelected && deltaStart !== undefined && deltaEnd !== undefined
    ? `/api/volume-delta?${new URLSearchParams({ symbol, interval, start: String(deltaStart), end: String(deltaEnd) })}` : null;
  const stockDelta = useRequest<StockDelta>(deltaUrl, 120000, true);
  const archiveDelta = useMemo(() => {
    const response = stockDelta.data;
    if (!deltaUrl || response?.method !== 'native_directional_volume' || !response.source ||
      response.symbol !== chart.data?.symbol || response.interval !== interval || !response.bars.length) return undefined;
    const byTime = new Map(response.bars.filter(point => Number.isFinite(point.delta)).map(point => [point.time, point.delta]));
    const values = new Map<number, number>();
    for (const bar of bands) {
      const value = byTime.get(bar.time);
      if (bar.closed !== false && value !== undefined) values.set(bar.time, value);
    }
    return values.size ? values : undefined;
  }, [deltaUrl, stockDelta.data, chart.data?.symbol, interval, bands]);
  const vwapTimeZone = seconds[interval] < 86400
    ? mode === 'live' && symbol.startsWith('binance:') ? 'UTC' : sessionCoverage?.timeZone
    : undefined;
  const renderedStudies = useMemo(() => {
    const base = layout > 2
      ? studies.filter(s => s.type === 'volume')
      : vwapTimeZone ? studies : studies.filter(s => s.type !== 'vwap');
    if (!previewDraft) return base;
    return base.map(s => (s.id === previewDraft.id ? previewDraft : s));
  }, [layout, studies, vwapTimeZone, previewDraft]);
  const editingStudy = editingStudyId ? studies.find(s => s.id === editingStudyId) : undefined;
  const bistDelta = archiveDelta && stockDelta.data?.source === 'bist_datastore_tradebook';
  let deltaStatus: string | undefined;
  if (deltaSelected && mode === 'stock') {
    if (archiveDelta) deltaStatus = `Hacim deltası · ${archiveDelta.size}/${bands.length} mum`;
    else if (stockDelta.error) deltaStatus = 'Yönlü işlem verisi alınamadı';
    else if (stockDelta.loading) deltaStatus = 'Yönlü işlem verisi aranıyor…';
    else if (current) deltaStatus = 'Hacim deltası için yönlü işlem verisi yok';
  } else if (deltaSelected && mode === 'lake' && !bands.some(bar => bar.buyVolume != null && bar.sellVolume != null)) {
    deltaStatus = 'Bu veri kaynağında yönlü hacim yok';
  }
  const traceExecution = showTrace && equity ? live.execution : undefined;
  const spotTrade = sameFeed(live.last?.feed, chartFeed ?? binanceSpot) ? live.last : undefined;
  const marketPrice = sameFeed(market?.feed, chartFeed ?? binanceSpot) ? market?.price : undefined;
  const liveStockTick = !replay && mode === 'stock' && stockStreamEnabled && stockStream.tick?.symbol === symbol ? stockStream.tick : undefined;
  const liveRegularTick = liveStockTick?.session === 'regular' && liveStockTick.time >= (stockTime ?? 0) * 1000 ? liveStockTick : undefined;
  const latestExtendedBar = mode === 'stock' && current?.session && current.session !== 'regular' &&
    current.time >= (stockTime ?? 0) ? current : undefined;
  const stockPriceBar = mode === 'stock' && stockPrice === undefined ? current : undefined;
  const latestPrice = mode === 'stock' ? liveRegularTick?.price ?? stockPrice ?? current?.close : mode === 'live' ? spotTrade?.price ?? marketPrice : current?.close;
  const displayedPrice = replay ? current?.close : traceExecution?.price ?? (showTrace && equity ? undefined : latestPrice);
  const displayedAt = !replay && (spotTrade?.time ?? traceExecution?.time ?? (liveStockTick && (liveStockTick.session === 'regular' || useExtended) ? liveStockTick.receivedAt : undefined));
  const stockQuotedAt = !replay && !showTrace ? (liveStockTick ? Math.floor(liveStockTick.time / 1000) : stockPriceBar?.sampledAt ?? stockPriceBar?.time ?? stockQuote?.time) : undefined;
  const stockSessionClosed = sessionStart !== undefined && sessionEnd !== undefined &&
    (Date.now() / 1000 < sessionStart || Date.now() / 1000 >= sessionEnd);
  const quoteFeed = showTrace && equity ? traceExecution?.feed : mode === 'stock'
    ? liveRegularTick?.feed ?? (stockPriceBar ? stockPriceBar.feed ?? chartFeed : stockQuote?.feed) : spotTrade?.feed ?? market?.feed;
  const priceSource = feedLabel(quoteFeed);
  const spotAxis = mode === 'live' && live.state === 'live' && !!spotTrade && current?.time === liveBarTime(spotTrade.time, interval) &&
    current.close === spotTrade.price;
  const barUpdatedAt = !replay && mode === 'live' && live.barUpdatedAt;
  const displayedChange = replay || mode === 'lake' ? change : mode === 'live' ? market?.change : showTrace ? undefined : liveRegularTick?.changePercent ?? stockQuote?.change;

  useEffect(() => {
    if (latestPrice == null || !Number.isFinite(latestPrice)) return;
    if (prevTickPrice.current.symbol !== symbol) {
      prevTickPrice.current = { symbol, price: latestPrice };
      return;
    }
    const prev = prevTickPrice.current.price;
    if (prev !== undefined && latestPrice !== prev) {
      setTickDir(latestPrice > prev ? 'up' : 'down');
    }
    prevTickPrice.current.price = latestPrice;
  }, [symbol, latestPrice]);

  const changeDir = displayedChange != null && displayedChange !== 0 ? (displayedChange > 0 ? 'up' : 'down') : null;
  const priceDirection = tickDir ?? changeDir;
  const borderClass = layout > 1 && uiPrefs.panePriceBorder && priceDirection
    ? (priceDirection === 'up' ? ' pane-price-up' : ' pane-price-down')
    : '';

  const liveExtendedTick = liveStockTick && liveStockTick.session !== 'regular' ? liveStockTick : undefined;
  const extendedQuote = !replay && !showTrace ? (liveExtendedTick ? {
    session: liveExtendedTick.session,
    price: liveExtendedTick.price,
    change: stockPrice ? 100 * (liveExtendedTick.price / stockPrice - 1) : liveExtendedTick.changePercent ?? undefined,
    time: Math.floor(liveExtendedTick.time / 1000),
  } : latestExtendedBar ? {
    session: latestExtendedBar.session!,
    price: latestExtendedBar.close,
    change: stockPrice ? 100 * (latestExtendedBar.close / stockPrice - 1) : undefined,
    time: latestExtendedBar.sampledAt ?? latestExtendedBar.time,
  } : undefined) : undefined;
  const overnightDelay = sessionCoverage?.overnightDelaySeconds;
  const matchingQuote = stockQuote?.symbol === symbol ? stockQuote : undefined;
  const sessionSchedule = matchingQuote?.sessionSchedule ?? (chart.data?.symbol === symbol ? chart.data.sessionSchedule : undefined);
  const fallbackSessionBounds = useMemo(
    () => matchingQuote?.sessionStart !== undefined && matchingQuote?.sessionEnd !== undefined
      ? { start: matchingQuote.sessionStart, end: matchingQuote.sessionEnd } : undefined,
    [matchingQuote?.sessionStart, matchingQuote?.sessionEnd],
  );
  const includeOvernight = sessionCoverage?.overnight === 'available';
  const visibleDrawings = !replay ? drawings : drawings.filter(({ a, b, c, d, e }) =>
    Math.max(a.time, b?.time ?? 0, c?.time ?? 0, d?.time ?? 0, e?.time ?? 0) <= (current?.time ?? 0));
  const ready = !!chart.data?.bars.length;

  useEffect(() => {
    if (!active || layout !== 1 || !ready || mode === 'lake') return;
    const other = mode === 'stock' ? (interval === '1m' ? '5m' : '1m') : (interval === '1m' ? '1h' : '1m');
    if (!intervalsForMode.includes(other)) return;
    const timer = window.setTimeout(() => warmChart(mode, symbol, other, mode === 'stock' && extendedHours), 750);
    return () => window.clearTimeout(timer);
  }, [active, layout, ready, mode, interval, intervalsForMode, symbol, extendedHours]);

  useEffect(() => {
    if (!playing) return;
    const timer = window.setInterval(() => {
      setReplay(value => value && value.index < value.bars.length - 1 ? { ...value, index: value.index + 1 } : value);
    }, 1000 / speed);
    return () => window.clearInterval(timer);
  }, [playing, speed]);
  const replayEnded = replay !== undefined && replay.index >= replay.bars.length - 1;
  useEffect(() => { if (replayEnded) setPlaying(false); }, [replayEnded]);

  function toggleReplay() {
    setPlaying(false);
    if (replay) {
      setReplay(undefined);
      return;
    }
    const closed = mode === 'lake' ? chart.bars : chart.bars.filter(bar => bar.closed !== false);
    if (closed.length > 1) setReplay({ bars: closed, index: Math.max(0, closed.length - 121) });
  }
  function moveReplay(offset: number) {
    setPlaying(false);
    setReplay(value => value && { ...value, index: Math.min(value.bars.length - 1, Math.max(0, value.index + offset)) });
  }
  useEffect(() => {
    if (!active || layout !== 1) return;
    function openStudiesShortcut(event: KeyboardEvent) {
      if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, [contenteditable], dialog[open]')) return;
      event.preventDefault();
      setPickerOpen(true);
    }
    window.addEventListener('keydown', openStudiesShortcut);
    return () => window.removeEventListener('keydown', openStudiesShortcut);
  }, [active, layout]);

  function addStudy(spec: IndicatorSpec) {
    setRawStudies((prev: unknown) => {
      const list = normalizeStudies(prev);
      if (spec.singleton && list.some(s => s.type === spec.id)) return list;
      return [...list, createStudyInstance(spec)];
    });
  }
  function removeStudy(id: string) {
    if (editingStudyId === id) { setEditingStudyId(undefined); setPreviewDraft(undefined); }
    setRawStudies((prev: unknown) => normalizeStudies(prev).filter(s => s.id !== id));
  }
  function toggleStudyVisible(id: string) {
    setRawStudies((prev: unknown) => normalizeStudies(prev).map(s => (s.id === id ? { ...s, visible: !s.visible } : s)));
  }
  function commitStudy(draft: StudyInstance) {
    setRawStudies((prev: unknown) => normalizeStudies(prev).map(s => (s.id === draft.id ? draft : s)));
    setEditingStudyId(undefined);
    setPreviewDraft(undefined);
  }
  function resetDefaultStudies() {
    setRawStudies([
      createStudyInstance(INDICATOR_MAP.volume, { id: 'volume' }),
      createStudyInstance(INDICATOR_MAP.ema, { id: 'ema-20', inputs: { length: 20 } }),
      createStudyInstance(INDICATOR_MAP.rsi, { id: 'rsi-14' }),
    ]);
  }
  function createAlert(value?: number) {
    const alertReference = mode === 'stock' ? stockPrice : latestPrice;
    props.alert({ mode, symbol, interval, price: value ?? alertReference ?? undefined, marketPrice: alertReference ?? undefined,
      currency: chart.data?.currency ?? stockQuote?.currency });
  }

  return <section className={`workspace-pane ${layout > 1 ? 'small-pane' : ''} ${active && layout > 1 ? 'focused-pane' : ''}${borderClass}${props.dropTarget ? ' pane-drop-target' : ''}`}
    ref={section} data-chart-index={props.index} data-mode={mode} data-feed={chartFeed?.id} onPointerDown={props.activate} onFocusCapture={props.activate} aria-label={`${shortSymbol(symbol)} grafiği`}>
    <div className="instrument-head">
      <div className="instrument-name">
        <TickerIcon symbol={symbol} size={layout === 1 ? 22 : 17} />
        {layout === 1 ? <h1 title={symbolLabel}>{symbolLabel}</h1> : <h2 title={symbolLabel}>{symbolLabel}</h2>}
      </div>
      {layout === 1 && <div className="intervals pane-intervals" aria-label="Zaman aralığı">
        {intervalsForMode.map(value => <button key={value} type="button" className={interval === value ? 'selected' : ''} aria-pressed={interval === value}
          onPointerEnter={() => { if (value !== interval && ready) scheduleChartWarmup(mode, symbol, value, mode === 'stock' && extendedHours); }} onPointerLeave={cancelChartWarmup}
          onClick={() => props.setInterval(value)}>{intervalLabel[value]}</button>)}
      </div>}
      <select className="pane-interval-select" aria-label="Zaman aralığı" value={interval} onChange={event => props.setInterval(event.target.value as Interval)}>
        {intervalsForMode.map(value => <option value={value} key={value}>{intervalLabel[value]}</option>)}
      </select>
      <span className="toolbar-spacer" />
      <div className="instrument-value" title={replay ? 'Oynatılan mumun kapanışı' : mode === 'lake' ? 'Son mumun kapanışı'
        : [stockPriceBar ? (stockPriceBar.session ? `${sessionLabels[stockPriceBar.session]} mumu` : 'Son mum') : 'Son fiyat', priceSource,
          stockQuotedAt ? timestamp(stockQuotedAt) : undefined].filter(Boolean).join(' · ')}>
        <strong>{livePrice(displayedPrice)}</strong>
        {displayedChange != null && <span className={tone(displayedChange)}>{percent(displayedChange)}</span>}
        {extendedQuote && <span className={`extended-quote chart-session-${extendedQuote.session}`}
          title={`${sessionLabels[extendedQuote.session]} · Son normal seans fiyatına göre · ${timestamp(extendedQuote.time)}`}>
          {sessionLabels[extendedQuote.session]} <b>{livePrice(extendedQuote.price)}</b>
          {extendedQuote.change != null && <em className={tone(extendedQuote.change)}>{percent(extendedQuote.change)}</em>}
        </span>}
      </div>
      {layout === 1 && mode === 'stock' && <button type="button"
        className={extendedHours ? 'quiet-button extended-toggle selected' : 'quiet-button extended-toggle'}
        aria-pressed={extendedHours} title="Açılış öncesi ve kapanış sonrası seansları göster"
        onClick={() => setExtendedHours(value => !value)}>Seans dışı</button>}
      {traceAvailable && <button type="button" className={`quiet-button trace-toggle${showTrace ? ' selected' : ''}`}
        aria-label="Canlı fiyat çizgisi" aria-pressed={showTrace} disabled={!!replay} title="İşlem fiyatını ve anlık alış-satış kotasyonlarını göster"
        onClick={() => setTraceOpen(open => !open)}><Activity size={14} /><span>Akış</span></button>}
      {layout === 1 && <>
        <label className="toolbar-select chart-type-select" title="Grafik türü"><CandlestickChart size={15} /><select aria-label="Grafik türü" value={type} onChange={event => setType(event.target.value as ChartType)}>
          {chartTypeGroups.map(group => (
            <optgroup label={group.label} key={group.label}>
              {group.items.map(value => <option value={value} key={value}>{chartTypes[value]}</option>)}
            </optgroup>
          ))}
        </select></label>
        <button type="button" className="quiet-button study-trigger" title="Göstergeler (/)" aria-label="Göstergeler"
          onClick={() => setPickerOpen(true)}>
          <Activity size={16} /> <span>Göstergeler</span>
          {studies.length > 0 && <span className="study-count">{studies.length}</span>}
        </button>
        <details className="chart-menu"><summary className="tool" aria-label="Grafik seçenekleri" title="Grafik seçenekleri"><Ellipsis size={18} /></summary>
          <div className="chart-menu-content">
            <div className="instrument-metrics" aria-label="Piyasa özeti">
              {metric(replay ? current?.open : market?.high ?? current?.high, replay ? 'Mum açılışı' : market ? '24 sa en yüksek' : 'Mumun en yükseği')}
              {metric(replay ? current?.high : market?.low ?? current?.low, replay ? 'Mumun en yükseği' : market ? '24 sa en düşük' : 'Mumun en düşüğü')}
              {metric(replay ? current?.low : market?.quoteVolume ?? current?.volume ?? undefined,
                replay ? 'Mumun en düşüğü' : market ? '24 sa hacim (USDT)' : 'Mum hacmi', replay ? price : amount)}
              {metric(current?.rsi14 ?? undefined, 'RSI 14')}
            </div>
            <button className={replay ? 'quiet-button selected' : 'quiet-button'} aria-pressed={!!replay} disabled={chart.bars.length < 2} onClick={toggleReplay}><History size={16} /> Geçmişi oynat</button>
            <button className="quiet-button" disabled={!chart.bars.length} onClick={() => exportBars(symbol, interval, chart.data?.source ?? 'crocodile', replay ? bands : chart.bars)}><Download size={16} /> Mumları CSV olarak indir</button>
            <button className={log ? 'quiet-button selected' : 'quiet-button'} onClick={() => setLog(value => !value)} aria-pressed={log} disabled={!current}>Logaritmik ölçek</button>
            {mode === 'stock' && <button className={extendedHours ? 'quiet-button selected' : 'quiet-button'} onClick={() => setExtendedHours(value => !value)} aria-pressed={extendedHours}>Seans dışı saatler</button>}
            {canDepth && <button className={depthOpen ? 'quiet-button selected' : 'quiet-button'} aria-pressed={depthOpen} onClick={() => setDepthOpen(value => !value)}><Waves size={16} /> Emir defteri</button>}
            {canDepth && <button className={flowOpen ? 'quiet-button selected' : 'quiet-button'} aria-pressed={flowOpen} onClick={() => setFlowOpen(value => !value)}><ArrowDownUp size={16} /> Emir akışı</button>}
            <label className="toolbar-select compare-select"><select aria-label="Karşılaştırma sembolü" value={comparison} onChange={event => setComparison(event.target.value)}>
              <option value="">Sembolle karşılaştır</option>
              {watch.filter(value => value !== symbol).map(value => <option key={value} value={value}>{shortSymbol(value)}</option>)}
            </select></label>
          </div>
        </details>
        <button className={watch.includes(symbol) ? 'tool starred' : 'tool'} title="Favori" aria-label="Favori" aria-pressed={watch.includes(symbol)} onClick={props.pin}><Star size={16} /></button>
      </>}
      <button className="tool chart-alert" title="Fiyat alarmı kur" aria-label="Fiyat alarmı kur" onClick={() => createAlert()}><BellPlus size={17} /></button>
    </div>
    {mode === 'stock' && !replay && !showTrace && layout <= 2 && uiPrefs.showSessionBar && <SessionStrip
      schedule={sessionSchedule} extended={extendedHours} includeOvernight={includeOvernight} fallbackBounds={fallbackSessionBounds} />}
    {chart.error && <div className="inline-error" role="alert">{chart.error} <button className="text-button" onClick={chart.retry}>Tekrar dene</button></div>}
    {chart.loading && !current && !showTrace && <div className="empty chart-empty"><span className="spinner" /> Mumlar yükleniyor…</div>}
    {!chart.loading && !current && !chart.error && !showTrace && <div className="empty chart-empty">
      <CandlestickChart size={26} /><strong>Bu aralıkta bar yok</strong><span>{mode === 'lake' ? 'Arşivde kayıtlı başka bir sembol veya aralık seç.' : 'Farklı bir zaman aralığı seç.'}</span>
    </div>}
    {showTrace ? <Suspense fallback={<div className="empty chart-empty"><span className="spinner" /> Akış hazırlanıyor…</div>}>
      <RealtimeTrace buffer={trace.current} state={live.state} phase={mode === 'live' ? 'Binance Spot' : `Alpaca ${props.equityLive?.toUpperCase()}`} />
    </Suspense>
      : current && <Chart bars={bands} liveBars={liveBars} interval={interval} stock={mode === 'stock'} vwapTimeZone={vwapTimeZone}
      futureSessions={chart.data?.futureSessions} type={layout <= 2 ? type : 'candles'} appearance={appearance} studies={renderedStudies}
      showUnreportedVolumeWicks={uiPrefs.showUnreportedVolumeWicks}
      drawings={visibleDrawings} setDrawings={next => props.setDrawings(drawingKey, next)}
      drawingMode={props.drawingMode} onDrawingModeChange={props.onDrawingModeChange} drawingMagnet={props.drawingMagnet}
      compareBars={compare.data?.bars ?? noBars} comparison={comparison ? shortSymbol(comparison) : undefined}
      replay={!!replay} log={log} onToggleLog={() => setLog(value => !value)}
      onOpenAppearance={props.onOpenAppearance} onOpenIndicators={() => setPickerOpen(true)}
      section={section} compact={layout > 1}
      quoteAxis={!replay && (spotAxis || alignedStockPrice !== undefined || liveRegularTick !== undefined)} latestPrice={latestPrice ?? undefined}
      liveRevision={live.resyncRevision}
      archiveDelta={archiveDelta}
      deltaCaption={bistDelta ? 'Hacim deltası · BIST DataStore · Sürekli işlem' : undefined}
      loadOlder={!replay && !chart.done ? chart.loadMore : undefined} alertAt={createAlert} alertPrices={props.alertPrices}
      onToggleStudyVisible={toggleStudyVisible}
      onConfigureStudy={id => { setEditingStudyId(id); setPreviewDraft(undefined); }}
      onRemoveStudy={removeStudy} />}
    {pickerOpen && <Suspense fallback={null}><IndicatorPicker studies={studies} vwapAvailable={!!vwapTimeZone}
      onAdd={addStudy} onRemove={removeStudy}
      onConfigure={id => { setEditingStudyId(id); setPreviewDraft(undefined); }}
      onResetDefault={resetDefaultStudies} onClear={() => setRawStudies([])}
      close={() => setPickerOpen(false)} /></Suspense>}
    {editingStudy && <Suspense fallback={null}><IndicatorSettings key={editingStudy.id} instance={editingStudy}
      onPreview={setPreviewDraft} onCommit={commitStudy}
      onCancel={() => { setEditingStudyId(undefined); setPreviewDraft(undefined); }} /></Suspense>}
    {replay && <div className="replay-bar" aria-label="Geçmiş oynatma">
      <button className="tool" onClick={() => moveReplay(-1)} aria-label="Önceki bar"><ChevronLeft size={19} /></button>
      <button className="tool" disabled={replayEnded} onClick={() => setPlaying(value => !value)} aria-label={playing ? 'Duraklat' : 'Oynat'}>{playing ? <Pause size={18} /> : <Play size={18} />}</button>
      <button className="tool" onClick={() => moveReplay(1)} disabled={replayEnded} aria-label="Sonraki bar"><SkipForward size={17} /></button>
      <label className="replay-slider"><span>{timestamp(current?.time)}</span><input type="range" aria-label="Replay barı" min={0} max={replay.bars.length - 1} value={replay.index}
        onChange={event => { const index = Number(event.target.value); setPlaying(false); setReplay(value => value && { ...value, index }); }} /></label>
      <select aria-label="Oynatma hızı" value={speed} onChange={event => setSpeed(Number(event.target.value))}><option value="1">1×</option><option value="2">2×</option><option value="4">4×</option><option value="8">8×</option></select>
      <button onClick={toggleReplay} className="quiet-button"><RotateCcw size={15} /> Çık</button>
    </div>}
    {(chart.pageError || compare.error) && <div className="inline-error" role="alert">{[chart.pageError, compare.error].filter(Boolean).join(' · ')}</div>}
    {depthOpen && canDepth && <DepthPanel depth={depth.data} error={depth.error} retry={depth.retry} />}
    {flowOpen && canDepth && <Suspense fallback={<div className="empty"><span className="spinner" /> Emir akışı yükleniyor…</div>}><OrderFlow mode={mode} symbol={symbol} /></Suspense>}
    {layout === 1 && !showTrace && <div className="pane-status"><span>{amount(bands.length)} bar</span>
      {chart.saved && !replay && <span>Önbellekten</span>}
      {replay && <span>Replay</span>}
      {!replay && mode === 'live' && <span className={live.state === 'live' ? 'positive' : undefined}>
        {live.state === 'live' ? 'Binance Spot · Canlı akış' : 'Anlık görüntü · Akış bekleniyor'}
      </span>}
      {!replay && mode === 'stock' && (chart.data?.delaySeconds
        ? <span>{Math.ceil(chart.data.delaySeconds / 60)} dk gecikmeli</span>
        : uiPrefs.detailedStatus ? <span>Sorgulanan mum verisi</span> : null)}
      {!replay && mode === 'lake' && <span>Yerel arşiv</span>}
      {mode === 'live' && !replay && live.coverage === 'gap' && <span role="status" className="muted">Akışta boşluk algılandı</span>}
      {mode === 'stock' && !replay && stockSessionClosed && !sessionCoverage?.extended && uiPrefs.detailedStatus && <span>Piyasa kapalı</span>}
      {sessionCoverage?.extended && !replay && uiPrefs.detailedStatus && <>
        <span className="chart-session-pre">Açılış öncesi</span><span className="chart-session-post">Kapanış sonrası</span>
        {sessionCoverage.overnight === 'available' ? <span className="chart-session-overnight">
          Gece seansı{overnightDelay ? ` · ${Math.ceil(overnightDelay / 60)} dk gecikmeli` : ''}
        </span> : <span>{sessionCoverage.overnight === 'not-configured' ? 'Gece verisi bağlı değil' : 'Gece verisi alınamadı'}</span>}
      </>}
      {mode === 'stock' && !equity && (stockStream.state === 'live' && liveStockTick
        ? <span className="positive market-pulse"><i /> Canlı akış</span>
        : uiPrefs.detailedStatus ? <span>{stockStreamEnabled && stockStream.state === 'connecting' ? 'Canlı akış bağlanıyor…' : 'Canlı işlem akışı bağlı değil'}</span> : null)}
      {!replay && mode === 'stock' && liveStockTick && liveStockTick.bid != null && liveStockTick.ask != null ? (
        <span className="quote-status">Alış {livePrice(liveStockTick.bid)} · Satış {livePrice(liveStockTick.ask)}</span>
      ) : null}
      {!replay && mode === 'live' && live.state === 'live' && live.quote && <span className="quote-status" data-received-at={live.quote.receivedAt}>
        Alış {livePrice(live.quote.bid)} · Satış {livePrice(live.quote.ask)}</span>}
      {displayedAt && <span className="market-pulse"><i /> Son işlem {millisecondTime(displayedAt)}</span>}
      {stockQuotedAt && <span title={timestamp(stockQuotedAt)}>{stockPriceBar ? 'Son mum' : 'Son fiyat'} {timestamp(stockQuotedAt, true)}</span>}
      {forming && <span>Seans mumu açık</span>}
      {deltaStatus && <span role="status" title={archiveDelta ? stockDelta.data?.source ?? undefined : undefined}>{deltaStatus}</span>}
      {deltaSelected && mode === 'stock' && symbol.endsWith('@XIST') && !archiveDelta && !replay &&
        <button className="delta-import-link" type="button" onClick={props.openBistArchive}>BIST arşivini içe aktar</button>}
      {barUpdatedAt && <span className="bar-update">Mum {millisecondTime(barUpdatedAt)}</span>}
      {bands.length > 0 && <span>İlk bar {projectedTimeLabel(bands[0].time, interval, mode === 'stock')}</span>}
      {!replay && (chart.paging || chart.done) && <span role="status">{chart.paging ? 'Geçmiş yükleniyor…' : chart.data?.historyLimitDays ? `Kaynak sınırı (${chart.data.historyLimitDays} gün)` : 'Kaynağın ilk barına ulaşıldı'}</span>}
      {mode !== 'live' && uiPrefs.detailedStatus && chart.data?.observedAt && <span>Gözlem {timestamp(chart.data.observedAt, true)}</span>}
      <LiveClock /></div>}
  </section>;
});
