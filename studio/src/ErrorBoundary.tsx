import { Component, type ErrorInfo, type ReactNode } from 'react';
import { AlertTriangle, RotateCcw, Trash2 } from 'lucide-react';
import { resetStudioStorage } from './storage-validators';

type Props = {
  children: ReactNode;
  label?: string;
  compact?: boolean;
};

type State = {
  error?: Error;
};

export class ErrorBoundary extends Component<Props, State> {
  state: State = {};

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Panoptes UI error:', error, info.componentStack);
  }

  private reset = () => {
    this.setState({ error: undefined });
  };

  private resetWorkspace = () => {
    resetStudioStorage();
    location.reload();
  };

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const { label, compact } = this.props;
    return <div className="empty" role="alert" style={compact ? { minHeight: 180 } : { minHeight: '100dvh' }}>
      <AlertTriangle size={compact ? 22 : 28} className="negative" />
      <strong>{label ? `${label} görünümünde beklenmeyen bir hata oluştu` : 'Beklenmeyen bir arayüz hatası oluştu'}</strong>
      <details style={{ maxWidth: 460 }}>
        <summary className="muted">Hata ayrıntısı</summary>
        <p className="muted" style={{ marginTop: 6, wordBreak: 'break-word' }}>{error.message || 'Bilinmeyen hata'}</p>
      </details>
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', justifyContent: 'center' }}>
        <button type="button" className="accent-button" onClick={this.reset}><RotateCcw size={15} /> Yeniden dene</button>
        {!compact && <button type="button" className="quiet-button" onClick={() => location.reload()}>Sayfayı yenile</button>}
        {!compact && <button type="button" className="quiet-button" onClick={this.resetWorkspace}><Trash2 size={15} /> Çalışma Alanını Sıfırla</button>}
      </div>
    </div>;
  }
}
