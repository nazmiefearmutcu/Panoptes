import { lazy, Suspense, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import {
  LineSeries, LineStyle, PriceScaleMode, createChart,
  type IChartApi, type IPaneApi, type IPriceLine, type ISeriesApi, type MouseEventParams, type SeriesType, type Time, type UTCTimestamp,
  HistogramSeries,
} from 'lightweight-charts';
import { BellPlus, ChevronsRight, ImageDown, Maximize, Palette, RotateCcw, Scan, SlidersHorizontal, Trash2 } from 'lucide-react';
import { findBarIndex } from './binary-search';
import { applySeriesAppearance, bodyOnlyCandle, buildMainSeries, chartTypes, isTransformedChartType, singlePointForType, transformSeriesData } from './chart-series';
import { baseChartOptions, DEFAULT_CHART_APPEARANCE, type ChartAppearance } from './chart-theme';
import { livePrice, price, type Bar, type ChartType, type Drawing, type Interval } from './data';
import { localChartTick, projectedChartTime, projectedTimeLabel } from './chart-time';
import type { DrawingMode } from './SharedDrawingBar';
import { sessionLabels, StockSessionShading } from './stock-sessions';
import { ChartIndicators, IndicatorLegends, OverlayIndicatorValues, type DeltaPane } from './chart-indicators';
import { StudyComputeCache } from './indicators/compute';
import { hexToRgba, type StudyInstance } from './indicators/types';

export { chartTypes };
const Drawings = lazy(() => import('./Drawings').then(module => ({ default: module.Drawings })));

const up = '#4ec7ae';
const down = '#ef7987';
const seriesOptions = { priceLineVisible: false, lastValueVisible: false };
const time = (value: number) => value as UTCTimestamp;

function volumePoint(bar: Bar, upColor: string, downColor: string) {
  return bar.volume == null ? { time: time(bar.time) } : {
    time: time(bar.time), value: bar.volume, color: bar.close >= bar.open ? upColor : downColor,
  };
}

function deltaPoint(bar: Bar, upColor: string, downColor: string) {
  if (bar.buyVolume == null || bar.sellVolume == null) return { time: time(bar.time) };
  return signedVolumePoint(bar.time, bar.buyVolume - bar.sellVolume, upColor, downColor);
}

function signedVolumePoint(stamp: number, value: number, upColor = up, downColor = down) {
  return { time: time(stamp), value, color: value >= 0 ? upColor : downColor };
}

type Props = {
  bars: Bar[];
  interval: Interval;
  stock: boolean;
  vwapTimeZone?: string;
  futureSessions?: number[];
  type: ChartType;
  appearance?: ChartAppearance;
  showUnreportedVolumeWicks: boolean;
  studies: StudyInstance[];
  drawings: Drawing[];
  setDrawings: (drawings: Drawing[]) => void;
  drawingMode: DrawingMode;
  onDrawingModeChange: (mode: DrawingMode) => void;
  drawingMagnet: boolean;
  compareBars: Bar[];
  comparison?: string;
  replay: boolean;
  log: boolean;
  onToggleLog?: () => void;
  onOpenAppearance?: () => void;
  onOpenIndicators?: () => void;
  section: RefObject<HTMLElement | null>;
  compact: boolean;
  loadOlder?: () => void;
  liveBars?: Bar[];
  liveRevision?: number;
  quoteAxis?: boolean;
  latestPrice?: number;
  archiveDelta?: ReadonlyMap<number, number>;
  deltaCaption?: string;
  alertAt?: (price: number) => void;
  alertPrices?: number[];
  onToggleStudyVisible?: (id: string) => void;
  onConfigureStudy?: (id: string) => void;
  onRemoveStudy?: (id: string) => void;
};

type FutureCursor = { time: number; interval: Interval; x: number; paneLeft: number; bottom: number; width: number };
type ContextMenuState = { x: number; y: number; price?: number };

export function Chart({
  bars, interval, stock, vwapTimeZone, futureSessions, type, appearance = DEFAULT_CHART_APPEARANCE, showUnreportedVolumeWicks,
  studies, drawings, setDrawings, drawingMode, onDrawingModeChange, drawingMagnet,
  compareBars, comparison, replay, log, onToggleLog, onOpenAppearance, onOpenIndicators,
  section, compact, loadOlder, liveBars, liveRevision,
  quoteAxis, latestPrice, archiveDelta, deltaCaption = 'Hacim deltası', alertAt, alertPrices,
  onToggleStudyVisible, onConfigureStudy, onRemoveStudy,
}: Props) {
  const showSeconds = interval === '1s';
  const host = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const api = useRef<IChartApi | null>(null);
  const main = useRef<ISeriesApi<SeriesType> | null>(null);
  const indicators = useRef<ChartIndicators | null>(null);
  const studyCache = useRef<StudyComputeCache | null>(null);
  studyCache.current ??= new StudyComputeCache();
  const volume = useRef<ISeriesApi<'Histogram'> | null>(null);
  const volumeMa = useRef<ISeriesApi<'Line'> | null>(null);
  const delta = useRef<ISeriesApi<'Histogram'> | null>(null);
  const deltaZero = useRef<IPriceLine | null>(null);
  const compare = useRef<ISeriesApi<'Line'> | null>(null);
  const firstTime = useRef<number | undefined>(undefined);
  const renderedBars = useRef<Bar[]>([]);
  const renderedWicks = useRef(showUnreportedVolumeWicks);
  const renderedLiveRevision = useRef<number | undefined>(undefined);
  const wasReplay = useRef(false);
  const renderedLive = useRef(new Map<number, Bar>());
  const lastComputedRef = useRef<unknown>(null);
  const lastMergedBarsRef = useRef<readonly Bar[] | null>(null);
  const lastAuxSyncRef = useRef({ len: 0, lastTime: 0, prevBar: undefined as Bar | undefined, structureKey: '', volSig: '', deltaSig: '' });
  const quoteLine = useRef<IPriceLine | null>(null);
  const stockSessions = useRef<StockSessionShading | null>(null);
  const [hover, setHover] = useState<number>();
  const [futureCursor, setFutureCursor] = useState<FutureCursor>();
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState>();
  const alarmBtnRef = useRef<HTMLButtonElement>(null);
  const alarmPriceRef = useRef<number | null>(null);
  const [scrolledBack, setScrolledBack] = useState(false);

  function hideAlarm() {
    alarmPriceRef.current = null;
    if (alarmBtnRef.current) alarmBtnRef.current.style.display = 'none';
  }
  const [drawingContext, setDrawingContext] = useState<{
    chart: IChartApi; series: ISeriesApi<SeriesType>; host: HTMLDivElement; indicators: ChartIndicators; deltaPane?: IPaneApi<Time>;
  }>();
  const loadOlderRef = useRef(loadOlder);
  loadOlderRef.current = loadOlder;
  const checkLeftEdgeRef = useRef<(() => void) | undefined>(undefined);
  const studiesRef = useRef(studies);
  studiesRef.current = studies;
  const appearanceRef = useRef(appearance);
  appearanceRef.current = appearance;
  const lastPriceTime = Math.max(bars.at(-1)?.time ?? 0, liveBars?.at(-1)?.time ?? 0);
  const projection = useRef({ lastPriceTime, interval, stock, futureSessions });
  projection.current = { lastPriceTime, interval, stock, futureSessions };
  const timeFormatRef = useRef({ interval, stock });
  timeFormatRef.current = { interval, stock };

  const structureKey = studies.map(s => `${s.id}:${s.type}`).join('|');
  const compareOn = Boolean(comparison);
  const hasArchiveDelta = archiveDelta !== undefined;
  const baselineBase = bars[0]?.close ?? 0;

  const mergedBars = useMemo(() => {
    if (replay || !liveBars?.length) return bars;
    if (!bars.length) return liveBars;
    const firstLive = liveBars[0].time;
    const cut = bars.findIndex(bar => bar.time >= firstLive);
    return cut === -1 ? [...bars, ...liveBars] : [...bars.slice(0, cut), ...liveBars];
  }, [bars, liveBars, replay]);

  const computed = useMemo(
    () => studyCache.current!.computeAll(mergedBars, studies, { vwapTimeZone, interval, stock, futureSessions }),
    [mergedBars, studies, vwapTimeZone, interval, stock, futureSessions],
  );

  const volumeStudy = studies.find(s => s.type === 'volume');
  const deltaStudy = studies.find(s => s.type === 'delta');

  useEffect(() => {
    if (!host.current) return;
    setHover(undefined);
    setFutureCursor(undefined);
    setCtxMenu(undefined);
    hideAlarm();
    setScrolledBack(false);
    const activeStudies = studiesRef.current;
    const initAppearance = appearanceRef.current;
    const chart = createChart(host.current, baseChartOptions({
      fontFamily: 'Segoe UI, sans-serif',
      appearance: initAppearance,
      localization: {
        timeFormatter: (value: Time) => projectedTimeLabel(Number(value), timeFormatRef.current.interval, timeFormatRef.current.stock),
      },
      timeScale: { secondsVisible: showSeconds, rightOffset: 6, barSpacing: 8, minBarSpacing: 0.04, fixLeftEdge: true, tickMarkFormatter: localChartTick },
      rightPriceScale: { scaleMargins: { top: .10, bottom: .16 } },
      leftPriceScale: { visible: compareOn, borderColor: '#26394f' },
    }));
    api.current = chart;
    main.current = buildMainSeries(chart, type, initAppearance, baselineBase);
    stockSessions.current = new StockSessionShading();
    main.current.attachPrimitive(stockSessions.current);
    quoteLine.current = null;
    const studyRenderer = new ChartIndicators(chart, activeStudies);
    indicators.current = studyRenderer;
    volume.current = null;
    volumeMa.current = null;
    delta.current = null;
    deltaZero.current = null;
    compare.current = null;
    firstTime.current = undefined;
    renderedBars.current = [];
    wasReplay.current = false;
    renderedLive.current.clear();
    lastComputedRef.current = null;
    lastMergedBarsRef.current = null;

    if (activeStudies.some(s => s.type === 'volume')) {
      volume.current = chart.addSeries(HistogramSeries, { ...seriesOptions, priceScaleId: '', priceFormat: { type: 'volume' } });
      volume.current.priceScale().applyOptions({ scaleMargins: { top: .82, bottom: 0 } });
      volumeMa.current = chart.addSeries(LineSeries, {
        ...seriesOptions, priceScaleId: '', color: '#ff9800', lineWidth: 1, visible: false, priceFormat: { type: 'volume' },
      });
    }
    let deltaPane: IPaneApi<Time> | undefined;
    if (activeStudies.some(s => s.type === 'delta')) {
      delta.current = chart.addSeries(HistogramSeries, {
        ...seriesOptions, lastValueVisible: true, priceFormat: { type: 'volume' },
      }, studyRenderer.paneCount + 1);
      deltaZero.current = delta.current.createPriceLine({
        price: 0, color: '#74859d80', lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: false,
      });
      deltaPane = delta.current.getPane();
    }
    setDrawingContext({ chart, series: main.current, host: host.current, indicators: studyRenderer, deltaPane });

    const panes = chart.panes();
    for (const pane of panes) pane.setStretchFactor(pane.paneIndex() === 0 ? Math.max(4, panes.length * .65) : 1);
    if (compareOn) {
      compare.current = chart.addSeries(LineSeries, {
        ...seriesOptions, color: '#e9a9ca', priceScaleId: 'left', lineWidth: 2,
        priceFormat: { type: 'custom', formatter: (value: number) => `${value.toFixed(2)}%`, minMove: .01 },
      });
    }
    const scale = chart.timeScale();
    function hoverAt(event: MouseEventParams) {
      const hoverTime = typeof event.time === 'number' ? event.time : undefined;
      setHover(hoverTime);
      indicators.current?.setHoverTime(hoverTime);
      if (event.time !== undefined || !event.point) {
        setFutureCursor(undefined);
        return;
      }
      const current = projection.current;
      const lastIndex = scale.timeToIndex(time(current.lastPriceTime));
      const logical = event.logical ?? scale.coordinateToLogical(event.point.x);
      const x = logical === null ? null : scale.logicalToCoordinate(logical);
      const width = scale.width();
      const axisHeight = scale.height();
      if (lastIndex === null || logical === null || logical <= lastIndex || x === null ||
        event.point.x < 0 || event.point.x >= width || !axisHeight) {
        setFutureCursor(undefined);
        return;
      }
      const date = projectedChartTime(current.lastPriceTime, Math.round(logical - lastIndex), current.interval, current.stock, current.futureSessions);
      const paneLeft = chart.priceScale('left', event.paneIndex).width();
      const bottom = Math.max(0, (axisHeight - 19) / 2);
      setFutureCursor(previous => previous?.time === date && previous.x === x && previous.paneLeft === paneLeft &&
        previous.bottom === bottom && previous.width === width && previous.interval === current.interval
        ? previous : { time: date, x, paneLeft, bottom, width, interval: current.interval });
    }
    chart.subscribeCrosshairMove(hoverAt);
    let frame: number | undefined;
    function checkLeftEdge() {
      if (frame !== undefined) return;
      frame = window.requestAnimationFrame(() => {
        frame = undefined;
        const range = scale.getVisibleLogicalRange();
        const history = range && main.current?.barsInLogicalRange(range);
        if (history) {
          setScrolledBack(history.barsAfter > 1);
          if (history.barsBefore <= 120) loadOlderRef.current?.();
        }
      });
    }
    checkLeftEdgeRef.current = checkLeftEdge;
    scale.subscribeVisibleLogicalRangeChange(checkLeftEdge);

    // Enable smooth vertical price scale zooming via mouse wheel over the right price axis column
    const el = host.current;
    function onAxisWheel(event: WheelEvent) {
      const primary = main.current;
      if (!primary) return;
      const rightW = chart.priceScale('right').width();
      if (!rightW) return;
      const rect = el.getBoundingClientRect();
      if (event.clientX < rect.right - rightW) return;
      event.preventDefault();
      event.stopPropagation();
      const priceScale = primary.priceScale();
      const visible = priceScale.getVisibleRange();
      let from = visible?.from;
      let to = visible?.to;
      if (from === undefined || to === undefined || !Number.isFinite(from) || !Number.isFinite(to) || to <= from) {
        const paneHeight = chart.paneSize(0).height;
        const topPrice = primary.coordinateToPrice(0);
        const botPrice = primary.coordinateToPrice(Math.max(1, paneHeight));
        if (topPrice == null || botPrice == null || !Number.isFinite(topPrice) || !Number.isFinite(botPrice)) return;
        from = Math.min(topPrice, botPrice);
        to = Math.max(topPrice, botPrice);
      }
      if (to <= from) return;
      const center = (from + to) / 2;
      const factor = event.deltaY < 0 ? 0.86 : 1.16;
      const half = Math.max(1e-8, ((to - from) / 2) * factor);
      priceScale.applyOptions({ autoScale: false });
      priceScale.setVisibleRange({ from: center - half, to: center + half });
    }
    function onAxisDblClick(event: MouseEvent) {
      const rightW = chart.priceScale('right').width();
      if (!rightW || !main.current) return;
      const rect = el.getBoundingClientRect();
      if (event.clientX >= rect.right - rightW) {
        main.current.priceScale().applyOptions({ autoScale: true });
      }
    }
    el.addEventListener('wheel', onAxisWheel, { capture: true, passive: false });
    el.addEventListener('dblclick', onAxisDblClick, true);

    return () => {
      el.removeEventListener('wheel', onAxisWheel, true);
      el.removeEventListener('dblclick', onAxisDblClick, true);
      checkLeftEdgeRef.current = undefined;
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      scale.unsubscribeVisibleLogicalRangeChange(checkLeftEdge);
      chart.unsubscribeCrosshairMove(hoverAt);
      chart.remove();
      api.current = null;
      main.current = null;
      stockSessions.current = null;
      indicators.current = null;
    };
  }, [type, structureKey, compareOn]);

  useEffect(() => {
    const chart = api.current;
    const primary = main.current;
    if (!chart || !primary) return;
    chart.applyOptions(baseChartOptions({
      fontFamily: 'Segoe UI, sans-serif',
      appearance,
      localization: {
        timeFormatter: (value: Time) => projectedTimeLabel(Number(value), timeFormatRef.current.interval, timeFormatRef.current.stock),
      },
      timeScale: { secondsVisible: showSeconds, tickMarkFormatter: localChartTick },
    }));
    applySeriesAppearance(primary, type, appearance, baselineBase);
    if (isTransformedChartType(type) && mergedBars.length) {
      primary.setData(transformSeriesData(mergedBars, type, appearance, showUnreportedVolumeWicks));
    }
  }, [appearance, type, showSeconds, baselineBase]);

  useEffect(() => {
    main.current?.priceScale().applyOptions({ mode: log ? PriceScaleMode.Logarithmic : PriceScaleMode.Normal });
  }, [log, type, structureKey, compareOn]);

  useEffect(() => {
    main.current?.applyOptions({ priceLineVisible: !quoteAxis, lastValueVisible: !quoteAxis });
  }, [quoteAxis, type, structureKey, compareOn]);

  useEffect(() => {
    api.current?.timeScale().applyOptions({ secondsVisible: showSeconds });
  }, [showSeconds]);

  useEffect(() => {
    const primary = main.current;
    if (!primary) return;
    if (!quoteAxis || latestPrice === undefined) {
      if (quoteLine.current) primary.removePriceLine(quoteLine.current);
      quoteLine.current = null;
    } else if (quoteLine.current) {
      quoteLine.current.applyOptions({ price: latestPrice });
    } else {
      quoteLine.current = primary.createPriceLine({
        price: latestPrice, color: '#85f0d4', lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: true,
        axisLabelTextColor: '#101c2d', title: '',
      });
    }
  }, [quoteAxis, latestPrice, type, structureKey, compareOn]);

  useEffect(() => {
    const chart = api.current;
    const primary = main.current;
    if (!primary || replay || !alertPrices?.length) return;
    const levels = alertPrices.map(level => primary.createPriceLine({
      price: level, color: '#c9aaf8', lineWidth: 1, lineStyle: LineStyle.Dotted, title: 'Alarm',
    }));
    return () => { if (api.current === chart) for (const level of levels) primary.removePriceLine(level); };
  }, [alertPrices, replay, type, structureKey, compareOn]);

  // Dismiss context menu on outside click or Escape
  useEffect(() => {
    if (!ctxMenu) return;
    const close = () => setCtxMenu(undefined);
    function onKey(event: KeyboardEvent) { if (event.key === 'Escape') setCtxMenu(undefined); }
    window.addEventListener('pointerdown', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [ctxMenu]);

  // Update main price series
  useEffect(() => {
    const chart = api.current;
    if (!chart || !main.current) return;
    stockSessions.current?.setBars(bars);
    const scale = chart.timeScale();
    const previous = firstTime.current;
    const first = bars[0]?.time;
    const priorBars = renderedBars.current;
    const reset = renderedLiveRevision.current !== liveRevision || renderedWicks.current !== showUnreportedVolumeWicks;
    renderedWicks.current = showUnreportedVolumeWicks;
    renderedLiveRevision.current = liveRevision;
    renderedBars.current = bars;
    const changed = bars.findIndex((bar, index) => bar !== priorBars[index]);
    if (!reset && !replay && !wasReplay.current && !isTransformedChartType(type) && priorBars.length && bars.length >= priorBars.length &&
      changed >= Math.max(0, bars.length - 24) &&
      (renderedLive.current.size === 0 || (bars.length === priorBars.length && bars.at(-1)!.time < Math.min(...renderedLive.current.keys()))) &&
      priorBars.slice(changed).every((bar, offset) => bar.time === bars[changed + offset].time)) {
      for (let index = changed; index < bars.length; index++) {
        const bar = bars[index];
        const historical = index < priorBars.length - 1 || renderedLive.current.size > 0;
        const prior = priorBars[index];
        if (prior === bar) continue;
        main.current.update(singlePointForType(bar, type, showUnreportedVolumeWicks), historical);
      }
      return;
    }
    const prepended = previous !== undefined && first !== undefined && first < previous && !replay && !wasReplay.current;
    const range = prepended ? scale.getVisibleLogicalRange() : null;
    const index = range && previous !== undefined ? scale.timeToIndex(time(previous)) : null;
    if (type === 'baseline' && bars[0]) main.current.applyOptions({ baseValue: { type: 'price', price: bars[0].close } });
    main.current.setData(transformSeriesData(bars, type, appearanceRef.current, showUnreportedVolumeWicks));
    if (bars.length && (previous === undefined || replay || wasReplay.current)) {
      const count = Math.max(40, Math.min(130, Math.floor(scale.width() / 7)));
      scale.setVisibleLogicalRange({ from: Math.max(0, bars.length - count), to: bars.length + 5 });
    } else if (range && index !== null && previous !== undefined) {
      const next = scale.timeToIndex(time(previous));
      if (next !== null) {
        const shift = next - index;
        scale.setVisibleLogicalRange({ from: range.from + shift, to: range.to + shift });
      }
    }
    firstTime.current = first;
    wasReplay.current = replay;
    renderedLive.current.clear();
    if (!replay && bars.length) checkLeftEdgeRef.current?.();
  }, [bars, type, structureKey, compareOn, replay, liveRevision, showUnreportedVolumeWicks]);

  // Apply live ticks to main price series
  useEffect(() => {
    if (!main.current || !liveBars?.length || replay) return;
    if (isTransformedChartType(type)) {
      main.current.setData(transformSeriesData(mergedBars, type, appearanceRef.current, showUnreportedVolumeWicks));
      return;
    }
    const applied = renderedLive.current;
    const latest = bars.at(-1);
    const floor = latest?.time ?? 0;
    for (const [value] of applied) if (value < Math.max(floor, liveBars[0].time)) applied.delete(value);
    let newest = Math.max(floor, ...applied.keys());
    for (let index = 0; index < liveBars.length; index++) {
      const bar = liveBars[index];
      const already = applied.get(bar.time);
      if (already === bar || (bar.time < newest && !already)) continue;
      const updateHistory = bar.time < newest;
      main.current.update(singlePointForType(bar, type, showUnreportedVolumeWicks), updateHistory);
      applied.set(bar.time, bar);
      newest = Math.max(newest, bar.time);
    }
  }, [bars, liveBars, mergedBars, type, structureKey, compareOn, replay, liveRevision, showUnreportedVolumeWicks]);

  // Sync computed indicator series, styles, volume, and delta
  useEffect(() => {
    if (!api.current) return;
    const prevBars = lastMergedBarsRef.current;
    const prevAux = lastAuxSyncRef.current;
    const tailIdx = mergedBars.length - 1;
    const isTailUpdate = prevBars !== null && mergedBars.length > 0
      && mergedBars.length === prevAux.len
      && mergedBars[tailIdx].time >= prevAux.lastTime
      && (mergedBars.length < 2 || mergedBars[mergedBars.length - 2] === prevAux.prevBar)
      && prevAux.structureKey === structureKey;

    const dataChanged = lastComputedRef.current !== computed || prevBars !== mergedBars;
    if (dataChanged) {
      indicators.current?.syncData(studies, mergedBars, computed);
      lastComputedRef.current = computed;
      lastMergedBarsRef.current = mergedBars;
    } else {
      indicators.current?.applyStyles(studies, mergedBars, computed);
    }

    let volSig = prevAux.volSig;
    if (volume.current && volumeStudy) {
      const vStyle = volumeStudy.plots.volume;
      const alpha = volumeStudy.fill?.visible === false ? 0 : (volumeStudy.fill?.opacity ?? 0.32);
      const upCol = hexToRgba(vStyle?.color ?? '#26a69a', alpha);
      const downCol = hexToRgba(vStyle?.color2 ?? '#ef5350', alpha);
      const maStyle = volumeStudy.plots.ma;
      const maData = computed.get(volumeStudy.id)?.plots.ma;
      volSig = JSON.stringify([volumeStudy.visible, vStyle, alpha, volumeStudy.inputs.showMa, maStyle]);
      const volStyleChanged = volSig !== prevAux.volSig;
      if (volStyleChanged) {
        volume.current.applyOptions({ visible: volumeStudy.visible && (vStyle?.visible ?? true) });
      }
      if (isTailUpdate && !volStyleChanged) {
        volume.current.update(volumePoint(mergedBars[tailIdx], upCol, downCol));
      } else if (dataChanged || volStyleChanged) {
        volume.current.setData(mergedBars.map(bar => volumePoint(bar, upCol, downCol)));
      }
      if (volumeMa.current) {
        if (volStyleChanged) {
          volumeMa.current.applyOptions({
            visible: volumeStudy.visible && Boolean(volumeStudy.inputs.showMa) && (maStyle?.visible ?? true),
            color: maStyle?.color ?? '#ff9800',
            lineWidth: maStyle?.width ?? 1,
          });
        }
        if (maData) {
          if (isTailUpdate && !volStyleChanged) {
            const v = maData[tailIdx];
            volumeMa.current.update(v == null ? { time: time(mergedBars[tailIdx].time) } : { time: time(mergedBars[tailIdx].time), value: v });
          } else if (dataChanged || volStyleChanged) {
            volumeMa.current.setData(mergedBars.map((bar, i) =>
              maData[i] == null ? { time: time(bar.time) } : { time: time(bar.time), value: maData[i]! }));
          }
        }
      }
    }

    let deltaSig = prevAux.deltaSig;
    if (delta.current && deltaStudy) {
      const dStyle = deltaStudy.plots.delta;
      const zeroLvl = deltaStudy.levels?.zero;
      deltaSig = JSON.stringify([deltaStudy.visible, dStyle, zeroLvl, hasArchiveDelta, stock]);
      const deltaStyleChanged = deltaSig !== prevAux.deltaSig;
      if (deltaStyleChanged) {
        deltaZero.current?.applyOptions({
          color: zeroLvl?.color ?? '#74859d80',
          lineVisible: deltaStudy.visible && (zeroLvl?.visible ?? true),
        });
      }
      if (!hasArchiveDelta) {
        const upCol = dStyle?.color ?? up;
        const downCol = dStyle?.color2 ?? down;
        if (deltaStyleChanged) {
          delta.current.applyOptions({ visible: deltaStudy.visible && (dStyle?.visible ?? true) });
        }
        if (isTailUpdate && !deltaStyleChanged && !stock) {
          delta.current.update(deltaPoint(mergedBars[tailIdx], upCol, downCol));
        } else if (dataChanged || deltaStyleChanged) {
          delta.current.setData(stock ? [] : mergedBars.map(bar => deltaPoint(bar, upCol, downCol)));
        }
      }
    }
    lastAuxSyncRef.current = {
      len: mergedBars.length,
      lastTime: tailIdx >= 0 ? mergedBars[tailIdx].time : 0,
      prevBar: mergedBars.length >= 2 ? mergedBars[mergedBars.length - 2] : undefined,
      structureKey,
      volSig,
      deltaSig,
    };
  }, [mergedBars, studies, computed, structureKey, type, compareOn, stock, hasArchiveDelta, volumeStudy, deltaStudy]);

  useEffect(() => {
    if (!compare.current) return;
    const start = bars[0]?.time;
    const end = bars.at(-1)?.time;
    const visible = compareBars.filter(bar => start !== undefined && end !== undefined && bar.time >= start && bar.time <= end);
    const base = visible[0]?.close;
    compare.current.setData(base ? visible.map(bar => ({ time: time(bar.time), value: (bar.close / base - 1) * 100 })) : []);
  }, [bars, compareBars, compareOn, type, structureKey]);

  useEffect(() => {
    if (!archiveDelta || !delta.current) return;
    const dStyle = deltaStudy?.plots.delta;
    const upCol = dStyle?.color ?? up;
    const downCol = dStyle?.color2 ?? down;
    delta.current.applyOptions({ visible: (deltaStudy?.visible ?? true) && (dStyle?.visible ?? true) });
    delta.current.setData(Array.from(archiveDelta, ([stamp, value]) => signedVolumePoint(stamp, value, upCol, downCol)));
  }, [archiveDelta, type, structureKey, compareOn, deltaStudy]);

  function saveImage() {
    if (!api.current) return;
    const link = document.createElement('a');
    link.download = 'panoptes-grafik.png';
    link.href = api.current.takeScreenshot().toDataURL();
    link.click();
  }
  function fullscreen() {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    else void section.current?.requestFullscreen().catch(() => undefined);
  }

  function priceAt(clientY: number) {
    if (replay || !host.current || !api.current) return;
    const y = clientY - host.current.getBoundingClientRect().top;
    if (y < 14 || y > api.current.paneSize(0).height - 13) return;
    const value = main.current?.coordinateToPrice(y);
    if (value != null && Number.isFinite(value) && value > 0) return { y, price: value };
  }

  const futureTime = futureCursor?.interval === interval && futureCursor.time > lastPriceTime ? futureCursor : undefined;
  const hoverLive = findBarIndex(liveBars, hover);
  const hoverHistory = findBarIndex(bars, hover);
  const useLive = hoverLive !== undefined || (hoverHistory === undefined && Boolean(liveBars?.length));
  const activeIndex = useLive ? hoverLive ?? (liveBars?.length ?? 0) - 1 : hoverHistory ?? bars.length - 1;
  const activeBar = futureTime ? undefined : (useLive ? liveBars : bars)?.[activeIndex];
  const mergedIndex = activeBar ? (findBarIndex(mergedBars, activeBar.time) ?? mergedBars.length - 1) : -1;
  const activeDelta = activeBar && (stock ? archiveDelta?.get(activeBar.time)
    : activeBar.buyVolume != null && activeBar.sellVolume != null ? activeBar.buyVolume - activeBar.sellVolume : undefined);
  const deltaLegend: DeltaPane | undefined = drawingContext?.deltaPane && deltaStudy
    ? { instance: deltaStudy, pane: drawingContext.deltaPane, caption: deltaCaption, value: activeDelta }
    : undefined;

  return <div className={`chart-body ${compact ? 'compact-chart' : ''}`}>
    <div className="chart-stage" ref={stage} onPointerMove={event => {
      if ((event.target as Element).tagName === 'CANVAS' && event.buttons === 0 && event.pointerType === 'mouse' && !compact && alertAt) {
        const pt = priceAt(event.clientY);
        const btn = alarmBtnRef.current;
        if (!pt || !btn) {
          hideAlarm();
          return;
        }
        alarmPriceRef.current = pt.price;
        btn.style.display = '';
        btn.style.transform = `translate3d(0, ${pt.y}px, 0)`;
        btn.title = `${price(pt.price)} seviyesine alarm kur`;
      }
    }} onPointerLeave={() => { hideAlarm(); setFutureCursor(undefined); }} onContextMenu={event => {
      event.preventDefault();
      const stageRect = stage.current?.getBoundingClientRect();
      if (!stageRect) return;
      const point = priceAt(event.clientY);
      const x = Math.min(Math.max(8, event.clientX - stageRect.left), Math.max(8, stageRect.width - 230));
      const y = Math.min(Math.max(8, event.clientY - stageRect.top), Math.max(8, stageRect.height - 220));
      setCtxMenu({ x, y, price: point?.price });
    }}>
      {activeBar && <div className="chart-legend">
        {hover !== undefined && <time dateTime={new Date(activeBar.time * 1000).toISOString()}>{projectedTimeLabel(activeBar.time, interval, stock)}</time>}
        {activeBar.session && <span className={`chart-session-${activeBar.session}`}>{sessionLabels[activeBar.session]}</span>}
        <span><i>A</i> {livePrice(activeBar.open)}</span><span><i>Y</i> {livePrice(activeBar.high)}</span>
        <span><i>D</i> {livePrice(activeBar.low)}</span><span><i>K</i> {livePrice(activeBar.close)}</span>
        {bodyOnlyCandle(activeBar, type, showUnreportedVolumeWicks) && <span title="Yüksek ve düşük değerler, Yahoo Chart tarafından bildirilen ham fiyatlardır.">Yalnızca gövde · Ham OHLC</span>}
        {!compact && drawingContext?.indicators.overlays.map(overlay => {
          const liveInstance = studies.find(s => s.id === overlay.id) ?? overlay;
          return <OverlayIndicatorValues key={overlay.id} instance={liveInstance} bar={activeBar}
            computed={computed.get(overlay.id)} barIndex={mergedIndex}
            onToggleVisible={onToggleStudyVisible} onConfigure={onConfigureStudy} onRemove={onRemoveStudy} />;
        })}
        {comparison && <span style={{ color: '#e9a9ca' }}>{comparison} %</span>}
      </div>}
      <div className="chart-host" aria-label="Etkileşimli fiyat grafiği" ref={host}>
        {/* The time scale is measured from the chart host, independent of surrounding toolbars. */}
        {futureTime && <time className="chart-future-time" dateTime={new Date(futureTime.time * 1000).toISOString()}
          style={{ left: futureTime.paneLeft + futureTime.x, bottom: futureTime.bottom, maxWidth: futureTime.width,
            transform: `translateX(clamp(${-futureTime.x}px, -50%, calc(${futureTime.width - futureTime.x}px - 100%)))` }}>
          {projectedTimeLabel(futureTime.time, interval, stock)}
        </time>}
      </div>
      <div className="chart-corner-tools">
        <button className="tool" type="button" onClick={() => api.current?.timeScale().fitContent()} disabled={!bars.length} aria-label="Tüm geçmişi sığdır" title="Tüm geçmişi sığdır"><Scan size={15} /></button>
        {!compact && <>
          <button className="tool" type="button" onClick={saveImage} disabled={!bars.length} aria-label="Grafiği PNG indir" title="Grafiği PNG indir"><ImageDown size={15} /></button>
          <button className="tool" type="button" onClick={fullscreen} aria-label="Tam ekran" title="Tam ekran"><Maximize size={15} /></button>
        </>}
      </div>
      {drawingContext && <IndicatorLegends chart={drawingContext.chart} indicators={drawingContext.indicators}
        studies={studies} host={drawingContext.host} computedMap={computed} barIndex={mergedIndex}
        deltaPane={deltaLegend} onToggleVisible={onToggleStudyVisible} onConfigure={onConfigureStudy} onRemove={onRemoveStudy} />}
      {alertAt && !replay && !compact && <button ref={alarmBtnRef} className="axis-alarm" type="button"
        style={{ top: 0, display: 'none' }} aria-label="Bu fiyata alarm kur"
        onClick={() => { if (alarmPriceRef.current != null) alertAt(alarmPriceRef.current); }}><BellPlus size={14} /></button>}
      {scrolledBack && !replay && <button className="chart-latest quiet-button" type="button"
        onClick={() => api.current?.timeScale().scrollToRealTime()}><ChevronsRight size={16} /> Son bara dön</button>}
      {drawingContext && <Suspense fallback={null}><Drawings chart={drawingContext.chart} series={drawingContext.series}
        host={drawingContext.host} drawings={drawings} onChange={setDrawings}
        mode={drawingMode} onModeChange={onDrawingModeChange} magnet={drawingMagnet}
        bars={mergedBars} interval={interval} stock={stock} futureSessions={futureSessions} readOnly={replay} /></Suspense>}
      {ctxMenu && (
        <div className="chart-context-menu" role="menu" aria-label="Grafik menüsü"
          style={{ left: ctxMenu.x, top: ctxMenu.y }}
          onPointerDown={event => event.stopPropagation()}
          onContextMenu={event => event.preventDefault()}>
          {alertAt && ctxMenu.price != null && !replay && (
            <button type="button" role="menuitem" onClick={() => { alertAt(ctxMenu.price!); setCtxMenu(undefined); }}>
              <BellPlus size={14} /><span>Bu fiyata alarm kur ({livePrice(ctxMenu.price)})</span>
            </button>
          )}
          {onOpenAppearance && (
            <button type="button" role="menuitem" onClick={() => { onOpenAppearance(); setCtxMenu(undefined); }}>
              <Palette size={14} /><span>Grafik ve mum renkleri…</span>
            </button>
          )}
          {onOpenIndicators && (
            <button type="button" role="menuitem" onClick={() => { onOpenIndicators(); setCtxMenu(undefined); }}>
              <SlidersHorizontal size={14} /><span>Göstergeler…</span>
            </button>
          )}
          {onToggleLog && (
            <button type="button" role="menuitem" onClick={() => { onToggleLog(); setCtxMenu(undefined); }}>
              <RotateCcw size={14} /><span>{log ? '✓ Logaritmik ölçek' : 'Logaritmik ölçek'}</span>
            </button>
          )}
          <button type="button" role="menuitem" onClick={() => { main.current?.priceScale().applyOptions({ autoScale: true }); setCtxMenu(undefined); }}>
            <RotateCcw size={14} /><span>Fiyat eksenini sıfırla</span>
          </button>
          <button type="button" role="menuitem" disabled={!bars.length} onClick={() => { api.current?.timeScale().fitContent(); setCtxMenu(undefined); }}>
            <Scan size={14} /><span>Tüm geçmişi sığdır</span>
          </button>
          {drawings.length > 0 && !replay && (
            <button type="button" role="menuitem" className="negative" onClick={() => { setDrawings([]); setCtxMenu(undefined); }}>
              <Trash2 size={14} /><span>Çizimleri temizle ({drawings.length})</span>
            </button>
          )}
          <button type="button" role="menuitem" disabled={!bars.length} onClick={() => { saveImage(); setCtxMenu(undefined); }}>
            <ImageDown size={14} /><span>Grafiği PNG indir</span>
          </button>
        </div>
      )}
    </div>
  </div>;
}
