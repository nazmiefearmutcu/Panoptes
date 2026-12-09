import { ColorType, CrosshairMode, type ChartOptions, type DeepPartial } from 'lightweight-charts';
import { localChartTick } from './chart-time';

export const CHART_COLORS = {
  background: '#101c2d',
  text: '#9cadaf',
  mutedText: '#9cadc2',
  border: '#26394f',
  separator: '#26394f',
  separatorHover: '#40546e',
  gridVert: '#203148',
  gridHorz: '#253952',
  crosshair: '#859bb6',
  crosshairLabel: '#334964',
} as const;

export type ChartAppearance = {
  background: string;
  gridVert: string;
  gridHorz: string;
  textColor: string;
  crosshair: string;
  upColor: string;
  downColor: string;
  wickUpColor: string;
  wickDownColor: string;
  borderUpColor: string;
  borderDownColor: string;
  lineColor: string;
};

export const DEFAULT_CHART_APPEARANCE: ChartAppearance = {
  background: CHART_COLORS.background,
  gridVert: '#203148',
  gridHorz: '#253952',
  textColor: CHART_COLORS.text,
  crosshair: CHART_COLORS.crosshair,
  upColor: '#4ec7ae',
  downColor: '#ef7987',
  wickUpColor: '#4ec7ae',
  wickDownColor: '#ef7987',
  borderUpColor: '#4ec7ae',
  borderDownColor: '#ef7987',
  lineColor: '#85f0d4',
};

export const CHART_APPEARANCE_PRESETS: Record<'ocean' | 'midnight' | 'slate', { label: string; values: ChartAppearance }> = {
  ocean: { label: 'Okyanus', values: DEFAULT_CHART_APPEARANCE },
  midnight: {
    label: 'Gece',
    values: {
      ...DEFAULT_CHART_APPEARANCE,
      background: '#090d14',
      gridVert: '#161f2e',
      gridHorz: '#1a2436',
      textColor: '#90a3ba',
      upColor: '#26a69a',
      downColor: '#ef5350',
      wickUpColor: '#26a69a',
      wickDownColor: '#ef5350',
      borderUpColor: '#26a69a',
      borderDownColor: '#ef5350',
      lineColor: '#50e3c2',
    },
  },
  slate: {
    label: 'Arduvaz',
    values: {
      ...DEFAULT_CHART_APPEARANCE,
      background: '#131722',
      gridVert: '#1e2433',
      gridHorz: '#22293a',
      textColor: '#a8b2c4',
      upColor: '#089981',
      downColor: '#f23645',
      wickUpColor: '#089981',
      wickDownColor: '#f23645',
      borderUpColor: '#089981',
      borderDownColor: '#f23645',
      lineColor: '#2962ff',
    },
  },
};

export type UiPreferences = {
  panePriceBorder: boolean;
  showSessionBar: boolean;
  detailedStatus: boolean;
  showUnreportedVolumeWicks: boolean;
};

export const DEFAULT_UI_PREFERENCES: UiPreferences = {
  panePriceBorder: true,
  showSessionBar: true,
  detailedStatus: false,
  showUnreportedVolumeWicks: false,
};

export function baseChartOptions(options: {
  textColor?: string;
  fontFamily?: string;
  horzGridColor?: string;
  appearance?: Partial<ChartAppearance>;
  crosshair?: DeepPartial<ChartOptions['crosshair']>;
  timeScale?: DeepPartial<ChartOptions['timeScale']>;
  rightPriceScale?: DeepPartial<ChartOptions['rightPriceScale']>;
  leftPriceScale?: DeepPartial<ChartOptions['leftPriceScale']>;
  localization?: DeepPartial<ChartOptions['localization']>;
} = {}): DeepPartial<ChartOptions> {
  const app = options.appearance;
  return {
    autoSize: true,
    layout: {
      background: { type: ColorType.Solid, color: app?.background ?? CHART_COLORS.background },
      textColor: app?.textColor ?? options.textColor ?? CHART_COLORS.text,
      ...(options.fontFamily ? { fontFamily: options.fontFamily } : {}),
      attributionLogo: false,
      panes: {
        separatorColor: CHART_COLORS.separator,
        separatorHoverColor: CHART_COLORS.separatorHover,
      },
    },
    grid: {
      vertLines: { color: `${(app?.gridVert ?? CHART_COLORS.gridVert).slice(0, 7)}66` },
      horzLines: { color: app?.gridHorz ? `${app.gridHorz.slice(0, 7)}90` : (options.horzGridColor ?? '#20314890') },
    },
    ...(options.crosshair !== undefined
      ? { crosshair: options.crosshair }
      : {
          crosshair: {
            mode: CrosshairMode.Normal,
            horzLine: { color: app?.crosshair ?? CHART_COLORS.crosshair, labelBackgroundColor: CHART_COLORS.crosshairLabel },
            vertLine: { color: app?.crosshair ?? CHART_COLORS.crosshair, labelBackgroundColor: CHART_COLORS.crosshairLabel },
          },
        }),
    localization: {
      locale: 'tr-TR',
      ...options.localization,
    },
    timeScale: {
      borderColor: CHART_COLORS.border,
      timeVisible: true,
      tickMarkFormatter: localChartTick,
      ...options.timeScale,
    },
    rightPriceScale: {
      borderColor: CHART_COLORS.border,
      ...options.rightPriceScale,
    },
    ...(options.leftPriceScale ? { leftPriceScale: options.leftPriceScale } : {}),
  };
}
