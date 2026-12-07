import { StrictMode, Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Activity, ArrowDownRight, ArrowDownUp, ArrowUpRight, Bell, ChartNoAxesCombined, Database, FolderOpen, Grid2X2,
  LayoutGrid, Radio, Search, Settings2, Star, X,
} from 'lucide-react';
import { categories, type Category } from './categories';
import {
  CHART_APPEARANCE_PRESETS, DEFAULT_CHART_APPEARANCE, DEFAULT_UI_PREFERENCES,
  type ChartAppearance, type UiPreferences,
} from './chart-theme';
import {
  cancelChartWarmup, inferSymbolMode, intervals, intervalLabel, percent, price, scheduleChartWarmup, shortSymbol, stockIntervals,
  tone, useRequest, useStored, writeRequest,
  type AlertRule, type AlertState, type Drawing, type Health, type Interval, type Mode, type Overview, type SymbolInfo,
} from './data';
import { SharedDrawingBar, type DrawingMode } from './SharedDrawingBar';
import { validateStored } from './storage-validators';
import { TickerIcon } from './TickerIcon';
import { WorkspacePane, isLegacyDrawingKey, LiveClock, type Slot } from './Workspace';
import { defaultFlowOptions } from './flow-options';
import type { SourcePreference } from './Settings';
import type { AlertIntent } from './QuickAlert';
import { ErrorBoundary } from './ErrorBoundary';
import './studio.css';

const SymbolDialog = lazy(() => import('./SymbolDialog').then(module => ({ default: module.SymbolDialog })));
const Market = lazy(() => import('./Market').then(module => ({ default: module.Market })));
const Assets = lazy(() => import('./Assets').then(module => ({ default: module.Assets })));
const Archive = lazy(() => import('./Archive').then(module => ({ default: module.Archive })));
const Settings = lazy(() => import('./Settings').then(module => ({ default: module.Settings })));
const QuickAlert = lazy(() => import('./QuickAlert').then(module => ({ default: module.QuickAlert })));
const FlowLab = lazy(() => import('./FlowLab').then(module => ({ default: module.FlowLab })));
const TechnicalAlerts = lazy(() => import('./TechnicalAlerts').then(module => ({ default: module.TechnicalAlerts })));
const Strategy = lazy(() => import('./Strategy').then(module => ({ default: module.Strategy })));

type Page = 'chart' | 'market' | 'flow' | 'alerts' | 'strategy';
type Preset = { name: string; mode?: Mode; layout: number; slots: Slot[] };
const tabs = [
  { id: 'chart', label: 'Grafik', icon: ChartNoAxesCombined },
  { id: 'market', label: 'Piyasa', icon: LayoutGrid },
  { id: 'flow', label: 'Emir akışı', icon: ArrowDownUp },
  { id: 'alerts', label: 'Alarmlar', icon: Bell },
  { id: 'strategy', label: 'Strateji testi', icon: Activity },
] as const;
const baseSymbols = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT', 'DOGEUSDT', 'ADAUSDT', 'AVAXUSDT',
  'LINKUSDT', 'SUIUSDT', 'TRXUSDT', 'BCHUSDT', 'LTCUSDT', 'UNIUSDT', 'DOTUSDT', 'ATOMUSDT'].map(value => `binance:${value}`);
const defaultSlots: Slot[] = [
  { symbol: 'binance:BTCUSDT', interval: '1h', mode: 'live' },
  { symbol: 'NVDA', interval: '1d', mode: 'stock' },
  { symbol: 'THYAO@XIST', interval: '1d', mode: 'stock' },
  { symbol: 'binance:ETHUSDT', interval: '1h', mode: 'live' },
  ...baseSymbols.slice(2).map(symbol => ({ symbol, interval: '1h' as const, mode: 'live' as const })),
];
const defaultWatch: string[] = [
  'binance:BTCUSDT', 'binance:ETHUSDT', 'binance:SOLUSDT', 'binance:BNBUSDT', 'binance:XRPUSDT',
  'NVDA', 'AAPL', 'MSFT', 'TSLA', 'THYAO@XIST', 'ASELS@XIST', 'AKBNK@XIST', 'SPY',
];

function readLegacyJson(key: string): unknown {
  try {
    const raw = localStorage.getItem(`crocodile.studio.v1.${key}`);
    return raw ? JSON.parse(raw) : undefined;
  } catch {
    return undefined;
  }
}

function resolveInitialSlots(): Slot[] {
  const saved = readLegacyJson('slots');
  if (saved !== undefined) return validateStored('slots', saved, defaultSlots);
  const legacyMode = validateStored<Mode>('mode', readLegacyJson('mode'), 'live');
  const legacyKey = legacyMode === 'stock' ? 'stock-slots' : legacyMode === 'lake' ? 'lake-slots' : 'live-slots';
  const legacyRaw = readLegacyJson(legacyKey);
  if (legacyRaw !== undefined) {
    return validateStored(legacyKey, legacyRaw, defaultSlots);
  }
  return defaultSlots;
}

function resolveInitialWatch(): string[] {
  const saved = readLegacyJson('watch');
  if (saved !== undefined) return validateStored('watch', saved, defaultWatch);
  const live = validateStored<string[]>('watch-live', readLegacyJson('watch-live'), []);
  const eq = validateStored<string[]>('watch-stock', readLegacyJson('watch-stock'), []);
  const lake = validateStored<string[]>('watch-lake', readLegacyJson('watch-lake'), []);
  const merged = [...new Set([...live, ...eq, ...lake])];
  return merged.length > 0 ? merged : defaultWatch;
}

function preferredInterval(mode: Mode, symbol: string, preferred?: Interval): Interval {
  if (mode === 'stock') {
    if (symbol.startsWith('yahoo_chart:') && !symbol.includes('XU100') && !symbol.includes('^GSPC')) {
      return preferred && stockIntervals.includes(preferred) ? preferred : '1d';
    }
    if (preferred === '1s') return '1m';
    if (preferred === '4h') return '1h';
    if (preferred && stockIntervals.includes(preferred)) return preferred;
    return '1d';
  }
  return preferred ?? (mode === 'lake' ? '1d' : '1h');
}

function App() {
  const [page, setPage] = useState<Page>(() => {
    const view = new URLSearchParams(location.search).get('view');
    return tabs.find(tab => tab.id === view)?.id ?? 'chart';
  });
  const [preference, setPreference] = useStored<SourcePreference>('source-preference', 'auto');
  const [extendedHours, setExtendedHours] = useStored('extended-hours-v2', true);
  const [flowSettings, setFlowSettings] = useStored('flow-settings', defaultFlowOptions);
  const [appearance, setAppearance] = useStored<ChartAppearance>('chart-appearance', DEFAULT_CHART_APPEARANCE);
  const [uiPrefs, setUiPrefs] = useStored<UiPreferences>('ui-prefs', DEFAULT_UI_PREFERENCES);
  const [layout, setLayout] = useStored('layout', 1);
  const initialSlots = useMemo(() => resolveInitialSlots(), []);
  const initialWatch = useMemo(() => resolveInitialWatch(), []);
  const [slots, setSlots] = useStored<Slot[]>('slots', initialSlots);
  const [watch, setWatch] = useStored<string[]>('watch', initialWatch);
  const [presets, setPresets] = useStored<Preset[]>('presets', []);
  const [drawingMap, setDrawingMap] = useStored<Record<string, Drawing[]>>('drawings', {});
  const [legacyRules, setLegacyRules] = useStored<AlertRule[]>('rules', []);
  const [active, setActive] = useState(0);
  const [drawingMode, setDrawingMode] = useState<DrawingMode>('cursor');
  const [drawingMagnet, setDrawingMagnet] = useState(false);
  const [bulkTraceState, setBulkTraceState] = useState<{ value: boolean; rev: number }>({ value: false, rev: 0 });
  const [dragged, setDragged] = useState<string>();
  const [dropIndex, setDropIndex] = useState<number>();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<'appearance' | 'chart' | 'data' | 'about'>('appearance');
  const [quickAlert, setQuickAlert] = useState<AlertIntent>();
  const [category, setCategory] = useState<Category>('crypto');
  const [presetName, setPresetName] = useState('');
  const [notice, setNotice] = useState('');
  const latestEvent = useRef<number | undefined>(undefined);
  const migrating = useRef(false);
  const openBistArchive = useCallback(() => { setCategory('archive'); setPage('market'); }, []);
  const updatePaneDrawings = useCallback((key: string, drawings: Drawing[]) => {
    setDrawingMap(values => {
      const next: Record<string, Drawing[]> = {};
      for (const [entryKey, list] of Object.entries(values)) {
        if (!isLegacyDrawingKey(entryKey, key)) next[entryKey] = list;
      }
      next[key] = drawings;
      return next;
    });
  }, [setDrawingMap]);

  const current = slots[active] ?? slots[0] ?? defaultSlots[0];
  const currentMode: Mode = current?.mode ?? 'live';
  const needsOverview = page === 'market' || page === 'alerts' || dialogOpen
    || slots.slice(0, layout).some(s => s.mode === 'live') || watch.some(s => s.startsWith('binance:'));
  const health = useRequest<Health>('/api/health', 45000);
  const market = useRequest<Overview>(needsOverview ? '/api/overview' : null, 26000);
  const alerts = useRequest<AlertState>('/api/alerts', 5000);
  const localSymbols = useRequest<{ symbols: SymbolInfo[] }>(currentMode === 'lake' && !slots.length ? '/api/symbols?mode=lake' : null);
  const quotes = useMemo(() => new Map(market.data?.rows.map(row => [row.id, row])), [market.data]);

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        if (document.querySelector('dialog[open]') && !dialogOpen) return;
        event.preventDefault();
        setDialogOpen(value => !value);
      }
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [dialogOpen]);
  useEffect(() => {
    const selector = 'details.chart-menu[open], details.preset-menu[open], details.strategy-download[open]';
    function outside(event: PointerEvent) {
      const target = event.target as Node | null;
      for (const detail of document.querySelectorAll<HTMLDetailsElement>(selector)) {
        if (!target || !detail.contains(target)) detail.open = false;
      }
    }
    function insideAction(event: MouseEvent) {
      const target = event.target as HTMLElement | null;
      const btn = target?.closest('button, a');
      const detail = target?.closest<HTMLDetailsElement>(selector);
      if (btn && detail && !btn.closest('summary')) detail.open = false;
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if ((event.target as HTMLElement | null)?.closest('dialog[open]')) return;
      for (const detail of document.querySelectorAll<HTMLDetailsElement>(selector)) detail.open = false;
    }
    document.addEventListener('pointerdown', outside);
    document.addEventListener('click', insideAction);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('click', insideAction);
      document.removeEventListener('keydown', escape);
    };
  }, []);
  useEffect(() => {
    const url = new URL(location.href);
    if ((url.searchParams.get('view') ?? 'chart') !== page) {
      if (page === 'chart') url.searchParams.delete('view');
      else url.searchParams.set('view', page);
      history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
    }
  }, [page]);
  useEffect(() => {
    function onPop() {
      const view = new URLSearchParams(location.search).get('view');
      setPage(tabs.find(tab => tab.id === view)?.id ?? 'chart');
    }
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(''), 1800);
    return () => window.clearTimeout(timer);
  }, [notice]);
  useEffect(() => {
    if (!alerts.data) return;
    const after = alerts.data.events[0];
    if (latestEvent.current !== undefined && after && after.id > latestEvent.current) {
      const count = alerts.data.events.filter(event => event.id > latestEvent.current!).length;
      setNotice(count === 1 ? `${after.name} tetiklendi · ${shortSymbol(after.symbol)}` : `${count} teknik alarm tetiklendi.`);
    }
    latestEvent.current = after?.id ?? 0;
  }, [alerts.data]);
  useEffect(() => {
    if (!legacyRules.length || migrating.current) return;
    migrating.current = true;
    void writeRequest('/api/alerts/import', 'POST', { rules: legacyRules }).then(() => {
      migrating.current = false;
      setLegacyRules([]);
      alerts.retry();
    }, () => {
      migrating.current = false;
      setNotice('Eski tarayıcı alarmları taşınamadı.');
    });
  }, [legacyRules, setLegacyRules]);

  function pin(symbol: string) {
    setWatch(values => values.includes(symbol) ? values.filter(value => value !== symbol) : [...values, symbol]);
  }
  function openSymbol(symbol: string, targetMode = inferSymbolMode(symbol), leaveView = false, requestedInterval?: Interval) {
    setSlots(values => {
      const next = [...values];
      const safeIndex = Math.min(active, next.length);
      const preferred = requestedInterval ?? next[safeIndex]?.interval;
      next[safeIndex] = { symbol, interval: preferredInterval(targetMode, symbol, preferred), mode: targetMode };
      return next;
    });
    if (leaveView || (page !== 'flow' && page !== 'strategy')) setPage('chart');
    setDialogOpen(false);
  }
  function padSlots(values: Slot[], count: number): Slot[] {
    if (values.length >= count) return values;
    const pool = [...values, ...defaultSlots];
    const next = [...values];
    while (next.length < count) {
      next.push({ ...pool[next.length % pool.length] });
    }
    return next;
  }
  function changeInterval(index: number, interval: Interval) {
    setSlots(values => values.map((slot, offset) => offset === index ? { ...slot, interval } : slot));
  }
  function applyBulkInterval(targetInterval: Interval) {
    setSlots(values => values.map((slot, offset) => offset >= layout ? slot : {
      ...slot,
      interval: preferredInterval(slot.mode, slot.symbol, targetInterval),
    }));
  }
  function toggleBulkTrace() {
    setBulkTraceState(prev => ({ value: !prev.value, rev: prev.rev + 1 }));
  }
  function changeLayout(next: number) {
    if (slots.length < next) {
      setSlots(values => padSlots(values, next));
    }
    setActive(index => Math.min(index, next - 1));
    setLayout(next);
  }
  function placeSymbol(symbol: string, index: number) {
    const targetMode = inferSymbolMode(symbol);
    const nextLayout = layout === 1 && index >= 1 ? 2 : layout;
    setSlots(values => {
      const next = padSlots([...values], Math.max(nextLayout, index + 1));
      const baseInterval = (layout === 1 ? next[0] : next[index])?.interval ?? current?.interval;
      next[index] = { symbol, interval: preferredInterval(targetMode, symbol, baseInterval), mode: targetMode };
      return next;
    });
    if (layout === 1 && index >= 1) setLayout(2);
    setActive(index);
  }
  function clearDrag() {
    setDragged(undefined);
    setDropIndex(undefined);
  }
  function chartDropIndex(event: DragEvent<HTMLDivElement>) {
    if (layout === 1) {
      const rect = event.currentTarget.getBoundingClientRect();
      return (event.clientX - rect.left) >= rect.width * 0.55 ? 1 : 0;
    }
    const pane = (event.target as Element).closest('[data-chart-index]');
    return pane ? Number(pane.getAttribute('data-chart-index')) : active;
  }
  function savePreset() {
    const name = presetName.trim();
    if (!name || !current) return;
    setPresets(values => [...values.filter(preset => preset.name !== name), { name, layout, slots: slots.slice(0, layout) }]);
    setPresetName('');
    setNotice(`“${name}” düzeni kaydedildi.`);
  }
  function restorePreset(preset: Preset) {
    const hydrated: Slot[] = preset.slots.map(s => ({ ...s, mode: s.mode ?? preset.mode ?? inferSymbolMode(s.symbol) }));
    const padded = padSlots(hydrated, preset.layout);
    setLayout(preset.layout);
    setSlots(padded);
    setActive(0);
    setPage('chart');
  }

  return <div className="app-shell">
    <header className="masthead">
      <button className="brand" onClick={() => setPage('chart')} aria-label="Panoptes grafik çalışma alanı">
        <img src="/favicon.svg" alt="" width="36" height="36" /><span>Panoptes</span>
      </button>
      <nav aria-label="Çalışma alanları" className="tabs">
        {tabs.map(({ id, label, icon: Icon }) => <button key={id} className={page === id ? 'current' : ''} onClick={() => setPage(id)}
          aria-current={page === id ? 'page' : undefined}><Icon size={17} /> {label}</button>)}
      </nav>
      <div className="head-actions">
        <div className="head-status"><i className={health.data ? 'status-dot online' : 'status-dot'} />
          <span>{health.error ? 'Bağlantı yok' : 'Karma piyasa'}</span></div>
        <button className="tool" aria-label="Ayarlar" title="Ayarlar" onClick={() => { setSettingsTab('appearance'); setSettingsOpen(true); }}><Settings2 size={19} /></button>
      </div>
    </header>
    <div className={page === 'chart' ? 'terminal chart-terminal' : 'terminal'}>
      <aside className="rail" aria-label="Sembol seçimi ve izleme listesi">
        <button className="rail-search" onClick={() => setDialogOpen(true)}><Search size={16} /><span>Sembol ara</span><kbd>Ctrl K</kbd></button>
        <div className="watch-heading"><div><Star size={16} /> <h2>İzleme listesi</h2></div><span>{watch.length}</span></div>
        <div className="watch-columns"><span>Sembol</span><span>Fiyat / 24 sa</span></div>
        <div className="watchlist">
          {watch.length === 0 && <p className="empty-watch">Aramadan yıldızlayarak sembol ekle.</p>}
          {watch.map(symbol => {
            const symMode = inferSymbolMode(symbol);
            const quote = symMode === 'live' ? quotes.get(symbol) : undefined;
            const name = shortSymbol(symbol);
            return <button key={symbol} className={current?.symbol === symbol ? 'watch-row current' : 'watch-row'} onClick={() => openSymbol(symbol, symMode)}
              onPointerEnter={() => { if (page === 'chart' && current && symbol !== current.symbol) scheduleChartWarmup(symMode, symbol, preferredInterval(symMode, symbol, current.interval), symMode === 'stock' && extendedHours); }}
              onPointerLeave={cancelChartWarmup}
              draggable={page === 'chart' && !!current} title={page === 'chart' ? 'Grafiğe sürükle veya Shift + Enter ile yan grafikte aç' : undefined}
              onDragStart={event => {
                event.dataTransfer.setData('application/x-crocodile-symbol', symbol);
                event.dataTransfer.effectAllowed = 'copy';
                setDragged(symbol);
              }}
              onDragEnd={clearDrag}
              onKeyDown={event => {
                if (event.key === 'Enter' && event.shiftKey && page === 'chart' && current) {
                  event.preventDefault();
                  placeSymbol(symbol, layout === 1 ? 1 : active);
                }
              }}>
              <TickerIcon symbol={symbol} size={20} />
              <span className="watch-asset"><b>{name.split('/')[0]}</b><small>{name.includes('/') ? name.split('/')[1] : symbol.includes('@XIST') ? 'BIST' : 'Hisse'}</small></span>
              {quote ? <span className="watch-quote"><b>{price(quote.price)}</b><small className={tone(quote.change)}>
                {quote.change !== 0 && (quote.change > 0 ? <ArrowUpRight size={12} /> : <ArrowDownRight size={12} />)}{percent(quote.change)}</small></span>
                : <span className="watch-quote"><small className="muted">{symMode === 'stock' ? 'Hisse' : '—'}</small></span>}
            </button>;
          })}
        </div>
        <div className="rail-foot"><span className="rail-foot-label"><Database size={14} /> Crocodile {health.data?.version ?? ''}</span>
          <LiveClock label="Saat" /></div>
      </aside>
      <main className={page === 'chart' ? 'main chart-main' : 'main'}>
        {notice && <div className="notice" role="status">{notice}<button className="tool" aria-label="Bildirimi kapat" onClick={() => setNotice('')}><X size={17} /></button></div>}
        {page === 'chart' && <>
          <div className="workspace-heading">
            <div>{layout === 1 && current ? <h2>Grafik çalışma alanı</h2> : <h1>Grafik çalışma alanı</h1>}<span>{layout === 1 ? 'Tek grafik' : `${layout} grafik`}</span></div>
            {layout > 1 && <div className="bulk-controls" role="group" aria-label="Tüm grafiklere uygula">
              <div className="intervals bulk-intervals" title="Tüm grafiklerin zaman aralığını değiştir">
                {intervals.map(iv => <button key={iv} type="button" onClick={() => applyBulkInterval(iv)}>{intervalLabel[iv]}</button>)}
              </div>
              <button type="button" className={`quiet-button bulk-trace-btn${bulkTraceState.value ? ' selected' : ''}`}
                aria-pressed={bulkTraceState.value} title="Tüm uygun grafikleri canlı akış görünümüne al"
                onClick={toggleBulkTrace}><Activity size={14} /><span>Toplu akış</span></button>
            </div>}
            <div className="workspace-actions">
              <details className="preset-menu"><summary className="quiet-button"><FolderOpen size={16} /> <span>Düzenler</span></summary>
                <div className="preset-options">
                  <form onSubmit={event => { event.preventDefault(); savePreset(); }}>
                    <input aria-label="Düzen adı" placeholder="Düzen adı" maxLength={50} value={presetName} onChange={event => setPresetName(event.target.value)} />
                    <button type="submit" className="quiet-button" disabled={!presetName.trim() || !current}>Kaydet</button>
                  </form>
                  {presets.map(preset => <div className="preset-row" key={preset.name}>
                    <button className="text-button" onClick={() => restorePreset(preset)}>{preset.name}</button>
                    <button className="tool" aria-label={`${preset.name} düzenini sil`} onClick={() => setPresets(values => values.filter(value => value.name !== preset.name))}><X size={15} /></button>
                  </div>)}
                </div>
              </details>
              <label className="toolbar-select layout-select"><Grid2X2 size={16} /><select aria-label="Grafik sayısı" value={layout} onChange={event => changeLayout(Number(event.target.value))}>
                {[1, 2, 4, 8, 16].map(count => <option key={count} value={count}>{count} grafik</option>)}
              </select></label>
            </div>
          </div>
          {current ? <div className="workspace-stage">
            <SharedDrawingBar mode={drawingMode} onChange={setDrawingMode} magnet={drawingMagnet} onToggleMagnet={() => setDrawingMagnet(m => !m)} />
            <div className={`pane-grid layout-${layout}${dragged ? ' drag-active' : ''}`}
              onDragOver={event => {
                if (!dragged || !event.dataTransfer.types.includes('application/x-crocodile-symbol')) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = 'copy';
                setDropIndex(chartDropIndex(event));
              }}
              onDragLeave={event => {
                if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDropIndex(undefined);
              }}
              onDrop={event => {
                if (!dragged || event.dataTransfer.getData('application/x-crocodile-symbol') !== dragged) return;
                event.preventDefault();
                placeSymbol(dragged, chartDropIndex(event));
                clearDrag();
              }}>
              {slots.slice(0, layout).map((slot, index) => <ErrorBoundary key={`${slot.mode}:${index}:${slot.symbol}`} label={shortSymbol(slot.symbol)} compact>
                <WorkspacePane
                  index={index} dropTarget={(layout > 1 || dropIndex === 0) && dropIndex === index} slot={slot}
                  equityLive={health.data?.equityLive} stockStream={health.data?.stockStream}
                  active={active === index} layout={layout} market={slot.mode === 'live' ? quotes.get(slot.symbol) : undefined}
                  watch={watch} appearance={appearance} uiPrefs={uiPrefs}
                  drawingMode={drawingMode} onDrawingModeChange={setDrawingMode} drawingMagnet={drawingMagnet}
                  bulkTraceValue={bulkTraceState.value} bulkTraceRevision={bulkTraceState.rev}
                  setInterval={interval => changeInterval(index, interval)} activate={() => setActive(index)}
                  pin={() => pin(slot.symbol)} alert={intent => { setActive(index); setQuickAlert(intent); }}
                  openBistArchive={openBistArchive}
                  onOpenAppearance={() => { setSettingsTab('appearance'); setSettingsOpen(true); }}
                  alertPrices={alerts.data?.rules.filter(rule => rule.enabled && rule.mode === slot.mode && rule.symbol === slot.symbol &&
                    rule.conditions.length === 1 && rule.conditions[0].field === 'close' && typeof rule.conditions[0].target === 'number')
                    .map(rule => rule.conditions[0].target as number)}
                  drawingMap={drawingMap} setDrawings={updatePaneDrawings} />
              </ErrorBoundary>)}
              {dragged && layout === 1 && <div className={`new-pane-target${dropIndex === 1 ? ' over' : ''}`}>
                <Grid2X2 size={23} /> <span>{shortSymbol(dragged)} için ikinci grafik</span>
              </div>}
            </div>
          </div> : <div className="empty no-lake"><Database size={27} /><strong>{localSymbols.loading ? 'Arşiv okunuyor…' : 'Arşivde OHLCV kaydı yok'}</strong>
            <span>{localSymbols.error ?? 'Crocodile arşivine bar topladıktan sonra kayıtlı semboller burada görünür.'}</span>
            <button className="quiet-button" onClick={() => setDialogOpen(true)}><Radio size={16} /> Sembol seç</button></div>}
        </>}
        {page === 'market' && <>
          <div className="market-categories" aria-label="Varlık sınıfları">{categories.map(([value, label]) =>
            <button className={category === value ? 'quiet-button selected' : 'quiet-button'} key={value}
              onClick={() => setCategory(value)} aria-pressed={category === value}>{label}</button>)}</div>
          <Suspense fallback={<div role="status" className="empty"><span className="spinner" /> Açılıyor…</div>}>
            {category === 'crypto' ? <Market overview={market.data} error={market.error} retry={market.retry} onOpen={symbol => openSymbol(symbol, 'live', true)} onPin={pin} watch={watch} />
              : category === 'archive' ? <Archive bistSymbol={current?.mode === 'stock' && current?.symbol.endsWith('@XIST') ? current.symbol : undefined}
                onOpenBist={symbol => openSymbol(symbol, 'stock', true, '1d')} />
                : <Assets key={category} category={category} watch={watch} onPin={pin} onOpen={symbol => openSymbol(symbol, 'stock', true)} />}
          </Suspense>
        </>}
        <Suspense fallback={<div role="status" className="empty"><span className="spinner" /> Açılıyor…</div>}>
        {page === 'flow' && <FlowLab key={`${currentMode}:${current?.symbol}`} mode={currentMode} symbol={current?.symbol ?? ''} settings={flowSettings}
          changePeriod={periodMinutes => setFlowSettings(value => ({ ...value, periodMinutes }))} chooseSymbol={() => setDialogOpen(true)} />}
        {page === 'alerts' && <TechnicalAlerts key={`${currentMode}:${current?.symbol}:${current?.interval}`} state={alerts.data} error={alerts.error} overview={market.data}
          selection={{ mode: currentMode, symbol: current?.symbol ?? baseSymbols[0], interval: current?.interval ?? '1h' }}
          quick={current ? () => {
            const last = quotes.get(current.symbol)?.price;
            setQuickAlert({ ...current, mode: currentMode, price: last, marketPrice: last, currency: quotes.get(current.symbol)?.currency });
          } : undefined}
          refresh={alerts.retry} />}
        {page === 'strategy' && (current ? <Strategy key={`${current.mode}:${current.symbol}`} mode={current.mode} symbol={current.symbol} interval={current.interval} /> : <div className="empty no-lake">Strateji testi için bir sembol seç.</div>)}
        </Suspense>
        <footer className="terminal-footer">
          <span>Yerel çalışma alanı</span><a href="https://www.tradingview.com/" rel="noreferrer" target="_blank">TradingView Lightweight Charts™ · © 2025 TradingView, Inc.</a>
        </footer>
      </main>
    </div>
    {dialogOpen && <Suspense fallback={null}><SymbolDialog preference={preference} overview={market.data} hasLake={Boolean(health.data?.lake)} watch={watch} onSelect={openSymbol} onPin={symbol => pin(symbol)} close={() => setDialogOpen(false)} /></Suspense>}
    {settingsOpen && <Suspense fallback={null}><Settings equityLive={health.data?.equityLive} preference={preference}
      setPreference={next => { setPreference(next); }}
      flow={flowSettings} setFlow={setFlowSettings}
      appearance={appearance} setAppearance={setAppearance} onResetAppearance={() => setAppearance(CHART_APPEARANCE_PRESETS.ocean.values)}
      uiPrefs={uiPrefs} setUiPrefs={setUiPrefs}
      extendedHours={extendedHours} setExtendedHours={setExtendedHours}
      initialTab={settingsTab} close={() => setSettingsOpen(false)} /></Suspense>}
    {quickAlert && <Suspense fallback={null}><QuickAlert target={quickAlert} close={() => setQuickAlert(undefined)}
      saved={() => { setQuickAlert(undefined); alerts.retry(); setNotice('Fiyat alarmı kuruldu.'); }} /></Suspense>}
  </div>;
}

createRoot(document.getElementById('root')!).render(<StrictMode><ErrorBoundary><App /></ErrorBoundary></StrictMode>);
