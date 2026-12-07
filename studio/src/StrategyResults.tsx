import { useEffect, useRef, useState } from 'react';
import { AreaSeries, LineSeries, createChart, type Time, type UTCTimestamp } from 'lightweight-charts';
import { Download } from 'lucide-react';
import { baseChartOptions, CHART_COLORS } from './chart-theme';
import { amount, download, intervalLabel, percent, price, ratio, shortSymbol, timestamp, tone } from './data';
import { reasonNames, runNames, type CurvePoint, type StrategyQuery, type StrategyReport, type StrategyRun, type Trade } from './strategy-model';

function EquityChart({ curve, precise }: { curve: CurvePoint[]; precise: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<CurvePoint>();
  useEffect(() => {
    if (!host.current || !curve.length) return;
    const chart = createChart(host.current, baseChartOptions({
      textColor: CHART_COLORS.mutedText,
      horzGridColor: '#25374d',
      timeScale: { secondsVisible: precise },
      localization: { priceFormatter: price, timeFormatter: (value: Time) => timestamp(Number(value)) },
    }));
    const equity = chart.addSeries(LineSeries, { color: '#85f0d4', priceLineVisible: false, lineWidth: 2 });
    const baseline = chart.addSeries(LineSeries, { color: '#aab3ff', priceLineVisible: false, lineWidth: 1 });
    const drawdown = chart.addSeries(AreaSeries, {
      lineColor: '#f18ba1', topColor: '#f18ba106', bottomColor: '#f18ba156', lineWidth: 1,
      priceLineVisible: false, priceFormat: { type: 'custom', minMove: .01, formatter: (value: number) => percent(value) },
    }, 1);
    const byTime = new Map(curve.map(point => [point.time, point]));
    equity.setData(curve.map(point => ({ time: point.time as UTCTimestamp, value: point.equity })));
    baseline.setData(curve.map(point => ({ time: point.time as UTCTimestamp, value: point.benchmark })));
    drawdown.setData(curve.map(point => ({ time: point.time as UTCTimestamp, value: point.drawdownPct })));
    chart.panes()[1].setHeight(96);
    chart.subscribeCrosshairMove(event => setHover(typeof event.time === 'number' ? byTime.get(event.time) : undefined));
    chart.timeScale().fitContent();
    return () => chart.remove();
  }, [curve, precise]);
  const current = hover ?? curve.at(-1);
  return <section className="equity-pane" aria-label="Özsermaye ve düşüş grafiği">
    <div className="equity-legend">
      <span className="positive">Strateji <b>{price(current?.equity)}</b></span>
      <span className="equity-baseline">Al ve tut <b>{price(current?.benchmark)}</b></span>
      <span className="negative">Düşüş <b>{percent(current?.drawdownPct)}</b></span>
    </div>
    <div className="equity-canvas" ref={host} />
  </section>;
}

function utc(epoch: number | null) { return epoch === null ? '' : new Date(epoch * 1000).toISOString(); }

function exportTrades(report: StrategyReport) {
  const rows = ['period,entry_signal_utc,entry_bar_utc,exit_signal_utc,exit_bar_utc,entry,exit,units,buy_fee,sell_fee,net_pnl,return_pct,bars_held,exit_reason'];
  for (const run of report.runs) for (const trade of run.result.trades) {
    rows.push([
      run.label, utc(trade.entrySignalTime), utc(trade.entryTime), utc(trade.exitSignalTime), utc(trade.exitTime),
      trade.entryPrice, trade.exitPrice, trade.quantity, trade.entryFee, trade.exitFee, trade.pnl, trade.returnPct, trade.barsHeld, trade.reason,
    ].join(','));
  }
  download('panoptes-islemler.csv', rows.join('\n'));
}

function TradeLedger({ run }: { run: StrategyRun }) {
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<Trade>();
  const entries = run.result.trades;
  const latest = entries.slice(Math.max(0, entries.length - offset - 25), entries.length - offset).reverse();
  return <section className="strategy-ledger">
    <header><h2>İşlem dökümü</h2><span>{entries.length} kapanan işlem</span></header>
    {run.result.openPosition && <p className="strategy-note">
      Açık pozisyon {amount(run.result.openPosition.quantity)} birim · Gerçekleşmemiş sonuç {price(run.result.openPosition.unrealizedPnl)}
    </p>}
    {!latest.length ? <p className="strategy-note">Bu dönemde kapanan işlem yok.</p> : <div className="table-scroll">
      <table>
        <thead><tr><th>Çıkış barı</th><th>Giriş</th><th>Çıkış</th><th>Net K/Z</th><th>Çıkış nedeni</th></tr></thead>
        <tbody>{latest.map(trade => <tr key={trade.entryTime}>
          <td><button className="text-button trade-link" aria-pressed={selected === trade} onClick={() => setSelected(value => value === trade ? undefined : trade)}>
            {timestamp(trade.exitTime)}
          </button></td>
          <td>{price(trade.entryPrice)}</td><td>{price(trade.exitPrice)}</td>
          <td className={tone(trade.pnl)}>{price(trade.pnl)}</td><td>{reasonNames[trade.reason]}</td>
        </tr>)}</tbody>
      </table>
    </div>}
    {selected && <div className="trade-inspector">
      <h3>İşlem ayrıntısı</h3>
      <dl>
        <dt>Giriş sinyal barı</dt><dd>{timestamp(selected.entrySignalTime)}</dd>
        <dt>Giriş barı</dt><dd>{timestamp(selected.entryTime)}</dd>
        <dt>Çıkış sinyal barı</dt><dd>{timestamp(selected.exitSignalTime)}</dd>
        <dt>Çıkış barı</dt><dd>{timestamp(selected.exitTime)}</dd>
        <dt>Alış ve satış komisyonu</dt><dd>{price(selected.entryFee + selected.exitFee)}</dd>
        <dt>Miktar</dt><dd>{amount(selected.quantity)}</dd>
        <dt>Tutulan bar</dt><dd>{selected.barsHeld}</dd>
        <dt>Getiri</dt><dd className={tone(selected.pnl)}>{percent(selected.returnPct)}</dd>
      </dl>
    </div>}
    {entries.length > 25 && <div className="trade-pages">
      <button className="quiet-button" disabled={offset === 0} onClick={() => { setSelected(undefined); setOffset(offset - 25); }}>Daha yeni</button>
      <button className="quiet-button" disabled={offset + 25 >= entries.length} onClick={() => { setSelected(undefined); setOffset(offset + 25); }}>Daha eski</button>
    </div>}
  </section>;
}

export function StrategyResults({ report, query, changed }: { report: StrategyReport; query: StrategyQuery; changed: boolean }) {
  const [view, setView] = useState(report.runs[0]?.label ?? 'single');
  const run = report.runs.find(candidate => candidate.label === view) ?? report.runs[0];
  if (!run) return <section className="strategy-results empty" aria-label="Test sonuçları"><p className="muted">Bu test dönemi için sonuç üretilemedi.</p></section>;
  const { metrics } = run.result;
  const currency = report.scope.currency;
  return <section className="strategy-results" aria-label="Test sonuçları">
    <div className="strategy-result-head">
      <div><h2>{shortSymbol(report.scope.symbol)} <span>{intervalLabel[report.scope.interval]}</span></h2>
        <p>{report.scope.source ?? 'Arşiv'} · {amount(run.bars)} bar · {timestamp(run.firstAt)} – {timestamp(run.lastAt)}</p></div>
      <details className="strategy-download">
        <summary className="quiet-button"><Download size={16} /> Dışa aktar</summary>
        <div>
          <button className="quiet-button" onClick={() => exportTrades(report)}>İşlem CSV</button>
          <button className="quiet-button" onClick={() => {
            const lines = ['period,bar_utc,equity,buy_and_hold,drawdown_pct'];
            for (const item of report.runs) for (const point of item.result.curve) {
              lines.push([item.label, utc(point.time), point.equity, point.benchmark, point.drawdownPct].join(','));
            }
            download('panoptes-ozsermaye.csv', lines.join('\n'));
          }}>Özsermaye CSV</button>
          <button className="quiet-button" onClick={() => download('panoptes-strateji.json', JSON.stringify({ query, report }, null, 2), 'application/json')}>Test kaydı JSON</button>
        </div>
      </details>
    </div>
    {changed && <p className="strategy-stale" role="status">Form değişti. Aşağıdaki sonuç son çalıştırılan teste ait.</p>}
    {report.runs.length > 1 && <div className="strategy-split">
      {report.runs.map(item => <button className={item.label === run.label ? 'active' : ''} key={item.label} aria-pressed={item.label === run.label}
        onClick={() => setView(item.label)}>
        <span>{runNames[item.label]}</span><b className={tone(item.result.metrics.netReturnPct)}>{percent(item.result.metrics.netReturnPct)}</b>
      </button>)}
    </div>}
    <div className="market-metrics strategy-metrics">
      <div><span>Net getiri</span><strong className={tone(metrics.netReturnPct)}>{percent(metrics.netReturnPct)}</strong></div>
      <div><span>Al ve tut</span><strong className={tone(metrics.benchmarkReturnPct)}>{percent(metrics.benchmarkReturnPct)}</strong></div>
      <div><span>Maksimum düşüş</span><strong className="negative">{percent(-Math.abs(metrics.maxDrawdownPct))}</strong></div>
      <div><span>Son özsermaye {currency && `(${currency})`}</span><strong>{price(metrics.finalEquity)}</strong></div>
    </div>
    <EquityChart key={`equity-${run.label}`} curve={run.result.curve} precise={report.scope.interval === '1s'} />
    <div className="strategy-stat-grid">
      <div><span>Kazanma oranı</span><b>{percent(metrics.winRatePct)}</b></div>
      <div><span>Kâr faktörü</span><b>{ratio(metrics.profitFactor)}</b></div>
      <div><span title="Yıllıklandırılmış Sharpe oranı (risksiz getiri Rf = %0)">Sharpe oranı (Rf=0)</span><b>{ratio(metrics.sharpeRatio)}</b></div>
      <div><span>Beklenen değer</span><b className={tone(metrics.expectancy)}>{price(metrics.expectancy)}{metrics.expectancyPct != null ? ` (${percent(metrics.expectancyPct)})` : ''}</b></div>
      <div><span>Ort. kâr / Ort. zarar</span><b>{price(metrics.avgWin)} / {price(metrics.avgLoss)}</b></div>
      <div><span>Azami ardışık zarar</span><b>{metrics.maxConsecutiveLosses ?? 0}</b></div>
      <div><span>Gerçekleşen K/Z</span><b className={tone(metrics.realizedPnl)}>{price(metrics.realizedPnl)}</b></div>
      <div><span>Toplam komisyon</span><b>{price(metrics.fees)}</b></div>
      <div><span>Pozisyonda geçen bar</span><b>{percent(metrics.exposurePct)}</b></div>
      <div><span>Ön yükleme</span><b>{report.scope.warmupBars} bar</b></div>
    </div>
    <details className="strategy-coverage">
        <summary>Veri ve yürütme ayrıntıları</summary>
        <p>Veri özeti <code title={report.scope.dataSha256}>{report.scope.dataSha256.slice(0, 16)}…</code></p>
        {metrics.ambiguousBars > 0 && <p>{metrics.ambiguousBars} barda iki risk seviyesi de görüldü. Stop uygulandı.</p>}
        {metrics.unavailableSignals > 0 && <p>{metrics.unavailableSignals} değerlendirmede gösterge verisi yetersizdi.</p>}
        {!!run.missingBars && <p>{run.missingBars} beklenen Binance barı eksik. Emirler bir sonraki mevcut açılışı kullanır.</p>}
        {report.scope.rejectedBars > 0 && <p>{report.scope.rejectedBars} bar, kapanış veya fiyat doğrulamasını geçmedi.</p>}
    </details>
    <TradeLedger key={`ledger-${run.label}`} run={run} />
  </section>;
}
