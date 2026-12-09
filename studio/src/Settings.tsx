import { useState } from 'react';
import { Palette, RotateCcw, SlidersHorizontal, X } from 'lucide-react';
import noticeText from '../NOTICE?raw';
import {
  CHART_APPEARANCE_PRESETS, DEFAULT_CHART_APPEARANCE, DEFAULT_UI_PREFERENCES,
  type ChartAppearance, type UiPreferences,
} from './chart-theme';
import type { Mode } from './data';
import { defaultFlowOptions, flowPeriods, type FlowOptions } from './flow-options';
import { ModalDialog } from './ModalDialog';
import { resetStudioStorage } from './storage-validators';

export type SourcePreference = Mode | 'auto';
export type SettingsTab = 'appearance' | 'chart' | 'data' | 'about';

function AppearanceColorRow({ label, value, onChange }: { label: string; value: string; onChange: (next: string) => void }) {
  return (
    <label className="settings-color-row">
      <span>{label}</span>
      <span className="settings-color-input">
        <input type="color" aria-label={label} value={value.slice(0, 7)} onChange={event => onChange(event.target.value)} />
        <code>{value.slice(0, 7)}</code>
      </span>
    </label>
  );
}

export function Settings({
  preference, setPreference, flow, setFlow, close, equityLive,
  appearance = DEFAULT_CHART_APPEARANCE, setAppearance, onResetAppearance,
  uiPrefs = DEFAULT_UI_PREFERENCES, setUiPrefs,
  extendedHours = true, setExtendedHours,
  initialTab = 'appearance',
}: {
  preference: SourcePreference; setPreference: (value: SourcePreference) => void;
  flow: FlowOptions; setFlow: (value: FlowOptions) => void; close: () => void;
  equityLive?: 'iex' | 'sip' | null;
  appearance?: ChartAppearance;
  setAppearance?: (value: ChartAppearance) => void;
  onResetAppearance?: () => void;
  uiPrefs?: UiPreferences;
  setUiPrefs?: (value: UiPreferences) => void;
  extendedHours?: boolean;
  setExtendedHours?: (value: boolean) => void;
  initialTab?: SettingsTab;
}) {
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const updateColor = (key: keyof ChartAppearance, hex: string) => setAppearance?.({ ...appearance, [key]: hex });

  return (
    <ModalDialog className="dialog settings-drawer" ariaLabel="Ayarlar" onClose={close}>
      <div className="dialog-title">
        <div><h2>Ayarlar</h2><p>Panoptes {__STUDIO_VERSION__}</p></div>
        <button type="button" className="tool" aria-label="Kapat" onClick={close}><X size={20} /></button>
      </div>
      <div className="tv-settings-tabs" role="tablist" aria-label="Ayar sekmeleri">
        <button type="button" role="tab" aria-selected={tab === 'appearance'} className={tab === 'appearance' ? 'selected' : ''} onClick={() => setTab('appearance')}>Görünüm</button>
        <button type="button" role="tab" aria-selected={tab === 'chart'} className={tab === 'chart' ? 'selected' : ''} onClick={() => setTab('chart')}>Grafik</button>
        <button type="button" role="tab" aria-selected={tab === 'data'} className={tab === 'data' ? 'selected' : ''} onClick={() => setTab('data')}>Veri & Akış</button>
        <button type="button" role="tab" aria-selected={tab === 'about'} className={tab === 'about' ? 'selected' : ''} onClick={() => setTab('about')}>Hakkında</button>
      </div>
      <div className="settings-body" role="tabpanel">
        {tab === 'appearance' && <>
          <h3><Palette size={14} /> Tema şablonları</h3>
          <div className="theme-preset-row">
            {Object.entries(CHART_APPEARANCE_PRESETS).map(([key, preset]) => (
              <button key={key} type="button" className="quiet-button" onClick={() => setAppearance?.(preset.values)}>
                <i className="theme-swatch" style={{ background: preset.values.background, borderColor: preset.values.upColor }} />
                <span>{preset.label}</span>
              </button>
            ))}
          </div>
          <h3>Grafik renkleri</h3>
          <div className="settings-color-grid">
            <AppearanceColorRow label="Grafik arka planı" value={appearance.background} onChange={v => updateColor('background', v)} />
            <AppearanceColorRow label="Yatay ızgara" value={appearance.gridHorz} onChange={v => updateColor('gridHorz', v)} />
            <AppearanceColorRow label="Dikey ızgara" value={appearance.gridVert} onChange={v => updateColor('gridVert', v)} />
            <AppearanceColorRow label="Eksen yazısı" value={appearance.textColor} onChange={v => updateColor('textColor', v)} />
            <AppearanceColorRow label="Crosshair çizgisi" value={appearance.crosshair} onChange={v => updateColor('crosshair', v)} />
            <AppearanceColorRow label="Çizgi / Alan rengi" value={appearance.lineColor} onChange={v => updateColor('lineColor', v)} />
          </div>
          <h3>Mum renkleri</h3>
          <div className="settings-color-grid">
            <AppearanceColorRow label="Yükseliş gövdesi" value={appearance.upColor} onChange={v => updateColor('upColor', v)} />
            <AppearanceColorRow label="Düşüş gövdesi" value={appearance.downColor} onChange={v => updateColor('downColor', v)} />
            <AppearanceColorRow label="Yükseliş fitili" value={appearance.wickUpColor} onChange={v => updateColor('wickUpColor', v)} />
            <AppearanceColorRow label="Düşüş fitili" value={appearance.wickDownColor} onChange={v => updateColor('wickDownColor', v)} />
            <AppearanceColorRow label="Yükseliş kenarı" value={appearance.borderUpColor} onChange={v => updateColor('borderUpColor', v)} />
            <AppearanceColorRow label="Düşüş kenarı" value={appearance.borderDownColor} onChange={v => updateColor('borderDownColor', v)} />
          </div>
          {onResetAppearance && (
            <button type="button" className="quiet-button" onClick={onResetAppearance}><RotateCcw size={14} /> Renkleri varsayılana döndür</button>
          )}
        </>}

        {tab === 'chart' && <>
          <h3><SlidersHorizontal size={14} /> Çoklu grafik ve arayüz tercihleri</h3>
          <label className="tv-input-check">
            <input type="checkbox" checked={uiPrefs.panePriceBorder}
              onChange={event => setUiPrefs?.({ ...uiPrefs, panePriceBorder: event.target.checked })} />
            <span>Çoklu grafikte fiyat yönüne göre yeşil / kırmızı çerçeve yak</span>
          </label>
          <label className="tv-input-check">
            <input type="checkbox" checked={uiPrefs.showSessionBar}
              onChange={event => setUiPrefs?.({ ...uiPrefs, showSessionBar: event.target.checked })} />
            <span>Hisse grafiklerinde seans açılış / kapanış kutucuklarını göster</span>
          </label>
          <label className="tv-input-check">
            <input type="checkbox" checked={uiPrefs.detailedStatus}
              onChange={event => setUiPrefs?.({ ...uiPrefs, detailedStatus: event.target.checked })} />
            <span>Grafik altında ayrıntılı veri kaynağı ve bağlantı durumunu göster</span>
          </label>
          <label className="tv-input-check">
            <input type="checkbox" checked={uiPrefs.showUnreportedVolumeWicks}
              onChange={event => setUiPrefs?.({ ...uiPrefs, showUnreportedVolumeWicks: event.target.checked })} />
            <span>Hacmi bildirilmeyen seans dışı mumlarda fitilleri göster</span>
          </label>
          <label className="tv-input-check">
            <input type="checkbox" checked={extendedHours}
              onChange={event => setExtendedHours?.(event.target.checked)} />
            <span>ABD hisselerinde seans dışı (pre/post) saatleri dahil et</span>
          </label>
        </>}

        {tab === 'data' && <>
          <label className="alert-form-item">Veri kaynağı <select aria-label="Veri kaynağı tercihi" value={preference} onChange={event => setPreference(event.target.value as SourcePreference)}>
            <option value="auto">Otomatik</option><option value="live">Binance Spot</option><option value="stock">Hisse piyasaları</option><option value="lake">Crocodile arşivi</option>
          </select></label>
          <p className="muted">Otomatik arama, seçilen sembole uygun kaynağı kullanır.</p>
          <p className="muted">Hisseler için canlı WebSocket akışı (Yahoo) aktif. {equityLive ? `ABD hisselerinde Alpaca ${equityLive.toUpperCase()} işlem defteri de yapılandırıldı.` : ''}</p>
          <h3>Emir akışı</h3>
          <div className="strategy-range">
            <label className="alert-form-item">Delta dönemi <select value={flow.periodMinutes ?? defaultFlowOptions.periodMinutes} onChange={event => setFlow({ ...flow, periodMinutes: Number(event.target.value) })}>
              {flowPeriods.map(({ minutes, label }) => <option value={minutes} key={minutes}>{label}</option>)}
            </select></label>
            <label className="alert-form-item">Fiyat kademeleri <select value={flow.levels} onChange={event => setFlow({ ...flow, levels: Number(event.target.value) })}>
              <option value={12}>12</option><option value={16}>16</option><option value={24}>24</option><option value={48}>48</option>
            </select></label>
          </div>
          <label className="alert-form-item">Arşiv sağlayıcısı <input value={flow.archiveSource} maxLength={64} placeholder="Otomatik"
            onChange={event => setFlow({ ...flow, archiveSource: event.target.value })} /></label>
        </>}

        {tab === 'about' && <>
          <p className="muted">Panoptes {__STUDIO_VERSION__}</p>
          <button type="button" className="quiet-button negative" onClick={() => { resetStudioStorage(); location.reload(); }}>
            <RotateCcw size={14} /> Tüm çalışma alanı tercihlerini sıfırla
          </button>
          <details className="notice-details">
            <summary>Üçüncü parti lisanslar ve bildirimler (NOTICE)</summary>
            <pre className="notice-text">{noticeText}</pre>
          </details>
        </>}
        <footer className="settings-github">
          <p>Panoptes’i beğendiysen GitHub’da bir yıldız vermen beni çok mutlu eder.</p>
          <a href="https://github.com/nazmiefearmutcu/Panoptes" target="_blank" rel="noopener noreferrer">
            <svg aria-hidden="true" width="18" height="18" viewBox="0 0 16 16" fill="currentColor">
              <path d="M6.766 11.328c-2.063-.25-3.516-1.734-3.516-3.656 0-.781.281-1.625.75-2.188-.203-.515-.172-1.609.063-2.062.625-.078 1.468.25 1.968.703.594-.187 1.219-.281 1.985-.281.765 0 1.39.094 1.953.265.484-.437 1.344-.765 1.969-.687.218.422.25 1.515.046 2.047.5.593.766 1.39.766 2.203 0 1.922-1.453 3.375-3.547 3.64.531.344.89 1.094.89 1.954v1.625c0 .468.391.734.86.547C13.781 14.359 16 11.53 16 8.03 16 3.61 12.406 0 7.984 0 3.563 0 0 3.61 0 8.031a7.88 7.88 0 0 0 5.172 7.422c.422.156.828-.125.828-.547v-1.25c-.219.094-.5.156-.75.156-1.031 0-1.64-.562-2.078-1.609-.172-.422-.36-.672-.719-.719-.187-.015-.25-.093-.25-.187 0-.188.313-.328.625-.328.453 0 .844.281 1.25.86.313.452.64.655 1.031.655s.641-.14 1-.5c.266-.265.47-.5.657-.656" />
            </svg>
            GitHub’da aç
          </a>
        </footer>
      </div>
    </ModalDialog>
  );
}
