import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { ErrorBoundary } from '../../src/ErrorBoundary';
import { IndicatorSettings } from '../../src/IndicatorSettings';
import { INDICATOR_MAP } from '../../src/indicators/catalog';
import { createStudyInstance } from '../../src/indicators/types';
import { Market } from '../../src/Market';
import { MarketHeatmap } from '../../src/MarketHeatmap';
import { ModalDialog } from '../../src/ModalDialog';
import { Settings } from '../../src/Settings';
import { SharedDrawingBar } from '../../src/SharedDrawingBar';
import { SymbolDialog } from '../../src/SymbolDialog';
import { TechnicalAlerts } from '../../src/TechnicalAlerts';
import { TickerIcon } from '../../src/TickerIcon';
import { SessionStrip } from '../../src/Workspace';
import { defaultFlowOptions } from '../../src/flow-options';
import type { SessionSchedule } from '../../src/data';

test('ErrorBoundary renders children normally and exposes reset button in fallback state', () => {
  const okHtml = renderToStaticMarkup(<ErrorBoundary><span>Sağlam İçerik</span></ErrorBoundary>);
  assert.ok(okHtml.includes('Sağlam İçerik'));

  const derived = ErrorBoundary.getDerivedStateFromError(new Error('Bozuk depo verisi'));
  assert.equal(derived.error?.message, 'Bozuk depo verisi');

  const broken = new ErrorBoundary({ children: <span>X</span> });
  broken.state = derived;
  const fallbackHtml = renderToStaticMarkup(broken.render());
  assert.ok(fallbackHtml.includes('role="alert"'));
  assert.ok(fallbackHtml.includes('Çalışma Alanını Sıfırla'));
});

test('ModalDialog renders dialog landmark with accessible label', () => {
  const html = renderToStaticMarkup(
    <ModalDialog className="dialog" ariaLabel="Test Penceresi" onClose={() => undefined}>
      <p>İçerik</p>
    </ModalDialog>,
  );
  assert.ok(html.includes('<dialog'));
  assert.ok(html.includes('aria-label="Test Penceresi"'));
  assert.ok(html.includes('İçerik'));
});

test('IndicatorSettings renders accessible tablist, tabpanel, and pressed swatch states', () => {
  const rsi = createStudyInstance(INDICATOR_MAP.rsi, { id: 'rsi-ssr' });
  const html = renderToStaticMarkup(
    <IndicatorSettings instance={rsi} onPreview={() => undefined} onCommit={() => undefined} onCancel={() => undefined} />,
  );
  assert.ok(html.includes('role="tablist"'));
  assert.ok(html.includes('role="tab"'));
  assert.ok(html.includes('role="tabpanel"'));
  assert.ok(html.includes('aria-controls='));
  assert.ok(html.includes('aria-labelledby='));

  const volume = createStudyInstance(INDICATOR_MAP.volume, { id: 'vol-ssr' });
  const volHtml = renderToStaticMarkup(
    <IndicatorSettings instance={volume} onPreview={() => undefined} onCommit={() => undefined} onCancel={() => undefined} />,
  );
  assert.ok(volHtml.includes('role="tabpanel"'));
});

test('Market and MarketHeatmap render overview rows, sort attributes, error retry, and empty safety', () => {
  const html = renderToStaticMarkup(
    <Market
      overview={{
        observedAt: 1_700_000_000,
        rows: [
          {
            id: 'binance:BTCUSDT', label: 'BTC/USDT', exchange: 'binance', kind: 'spot', currency: 'USDT',
            price: 65000, change: 2.5, high: 66000, low: 63000, quoteVolume: 1_000_000, volume: 15,
          },
          {
            id: 'binance:ETHUSDT', label: 'ETH/USDT', exchange: 'binance', kind: 'spot', currency: 'USDT',
            price: 3200, change: -1.1, high: 3300, low: 3100, quoteVolume: 500_000, volume: 150,
          },
        ],
      }}
      onOpen={() => undefined}
      onPin={() => undefined}
      watch={['binance:BTCUSDT']}
    />,
  );
  assert.ok(html.includes('Piyasa tarayıcısı'));
  assert.ok(html.includes('aria-sort="descending"'));
  assert.ok(html.includes('BTC/USDT'));

  const errHtml = renderToStaticMarkup(
    <Market error="Sunucu hatası" retry={() => undefined} onOpen={() => undefined} onPin={() => undefined} watch={[]} />,
  );
  assert.ok(errHtml.includes('role="alert"'));
  assert.ok(errHtml.includes('Tekrar dene'));

  const emptyHeat = renderToStaticMarkup(<MarketHeatmap rows={[]} onOpen={() => undefined} />);
  assert.equal(emptyHeat, '');
});

test('TechnicalAlerts and Settings render accessible status, metrics, and preferences', () => {
  const alertsHtml = renderToStaticMarkup(
    <TechnicalAlerts
      error="Alarm servisi yanıt vermedi"
      selection={{ mode: 'live', symbol: 'binance:BTCUSDT', interval: '1h' }}
      refresh={() => undefined}
    />,
  );
  assert.ok(alertsHtml.includes('Alarmlar'));
  assert.ok(alertsHtml.includes('Tekrar dene'));
  assert.ok(!alertsHtml.includes('Alarmlar izleniyor'));
  assert.ok(!alertsHtml.includes('tarayıcı kapalıyken'));

  const appearanceSettingsHtml = renderToStaticMarkup(
    <Settings
      equityLive="iex"
      preference="auto"
      setPreference={() => undefined}
      flow={defaultFlowOptions}
      setFlow={() => undefined}
      close={() => undefined}
    />,
  );
  assert.ok(appearanceSettingsHtml.includes('Ayarlar'));
  assert.ok(appearanceSettingsHtml.includes('Görünüm'));
  assert.ok(appearanceSettingsHtml.includes('Grafik'));
  assert.ok(appearanceSettingsHtml.includes('Veri &amp; Akış'));
  assert.ok(appearanceSettingsHtml.includes('Tema şablonları'));
  assert.ok(appearanceSettingsHtml.includes('Grafik renkleri'));

  const chartSettingsHtml = renderToStaticMarkup(
    <Settings
      equityLive="iex"
      preference="auto"
      setPreference={() => undefined}
      flow={defaultFlowOptions}
      setFlow={() => undefined}
      close={() => undefined}
      initialTab="chart"
    />,
  );
  assert.ok(chartSettingsHtml.includes('Çoklu grafikte fiyat yönüne göre yeşil / kırmızı çerçeve yak'));

  const aboutSettingsHtml = renderToStaticMarkup(
    <Settings
      equityLive="iex"
      preference="auto"
      setPreference={() => undefined}
      flow={defaultFlowOptions}
      setFlow={() => undefined}
      close={() => undefined}
      initialTab="about"
    />,
  );
  assert.ok(aboutSettingsHtml.includes('Panoptes'));
  assert.ok(aboutSettingsHtml.includes('Üçüncü parti lisanslar ve bildirimler (NOTICE)'));
  assert.ok(aboutSettingsHtml.includes('TradingView Lightweight Charts'));

  for (const html of [appearanceSettingsHtml, chartSettingsHtml, aboutSettingsHtml]) {
    assert.ok(html.includes('Panoptes’i beğendiysen GitHub’da bir yıldız vermen beni çok mutlu eder.'));
    assert.ok(html.includes('href="https://github.com/nazmiefearmutcu/Panoptes" target="_blank" rel="noopener noreferrer"'));
    assert.ok(html.includes('GitHub’da aç'));
  }
});

test('TickerIcon, SharedDrawingBar, and categorized SymbolDialog render expected UI elements', () => {
  const btcSvg = renderToStaticMarkup(<TickerIcon symbol="binance:BTCUSDT" size={20} />);
  const nvdaSvg = renderToStaticMarkup(<TickerIcon symbol="NVDA" kind="equity" size={20} />);
  assert.ok(btcSvg.includes('<circle'));
  assert.ok(btcSvg.includes('<path'));
  assert.ok(nvdaSvg.includes('<rect'));
  assert.ok(nvdaSvg.includes('NVD'));

  const barHtml = renderToStaticMarkup(
    <SharedDrawingBar
      mode="longPosition"
      onChange={() => undefined}
      magnet={false}
      onToggleMagnet={() => undefined}
    />,
  );
  assert.ok(barHtml.includes('Uzun pozisyon'));
  assert.ok(barHtml.includes('Kısa pozisyon'));
  assert.ok(barHtml.includes('Cetvel'));

  const dialogHtml = renderToStaticMarkup(
    <SymbolDialog
      preference="auto"
      watch={['NVDA']}
      onSelect={() => undefined}
      onPin={() => undefined}
      close={() => undefined}
    />,
  );
  assert.ok(dialogHtml.includes('Sembol seç'));
  assert.ok(dialogHtml.includes('Kripto'));
  assert.ok(dialogHtml.includes('ABD Hisseleri'));
  assert.ok(dialogHtml.includes('BIST'));
});

test('SessionStrip renders current close and next open/close pills cleanly', () => {
  const usSchedule: SessionSchedule = {
    timeZone: 'America/New_York',
    venue: 'XNAS',
    hasExtended: true,
    windows: [
      { session: 'pre', start: Date.UTC(2026, 11, 4, 9, 0) / 1000, end: Date.UTC(2026, 11, 4, 14, 30) / 1000 },
      { session: 'regular', start: Date.UTC(2026, 11, 4, 14, 30) / 1000, end: Date.UTC(2026, 11, 4, 21, 0) / 1000 },
      { session: 'regular', start: Date.UTC(2026, 11, 7, 14, 30) / 1000, end: Date.UTC(2026, 11, 7, 21, 0) / 1000 },
    ],
  };
  const preHtml = renderToStaticMarkup(
    <SessionStrip schedule={usSchedule} extended includeOvernight={false} nowSec={Date.UTC(2026, 11, 4, 12, 0) / 1000} />,
  );
  assert.ok(preHtml.includes('Açılış öncesi'));
  assert.ok(preHtml.includes('Kapanış'));
  assert.ok(preHtml.includes('Sonraki'));
  assert.ok(preHtml.includes('Normal seans'));
  assert.ok(preHtml.includes('Açılış'));

  const weekendHtml = renderToStaticMarkup(
    <SessionStrip schedule={usSchedule} extended={false} includeOvernight={false} nowSec={Date.UTC(2026, 11, 5, 12, 0) / 1000} />,
  );
  assert.ok(weekendHtml.includes('Piyasa kapalı'));
  assert.ok(weekendHtml.includes('Açılışa'));
  assert.ok(weekendHtml.includes('Sonraki'));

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
  const breakHtml = renderToStaticMarkup(
    <SessionStrip schedule={tokyoSchedule} extended={false} includeOvernight={false} nowSec={Date.UTC(2026, 11, 4, 3, 0) / 1000} />,
  );
  assert.ok(breakHtml.includes('Öğle arası'));
  assert.ok(breakHtml.includes('Bitiş'));
  assert.ok(breakHtml.includes('Sonraki'));
});
