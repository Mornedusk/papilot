import { useRef, useState } from 'react';
import { Icon } from './icons.tsx';
import { t } from './i18n.ts';

export function CompileButton({ status, label, disabled, className = '', onCompile, onStop }: {
  // idle: nothing compiled yet, so there is no result to report.
  status: 'idle' | 'ready' | 'building' | 'failed' | 'stopped' | 'unknown';
  label: string;
  disabled?: boolean;
  className?: string;
  onCompile: () => Promise<unknown>;
  onStop?: () => Promise<unknown>;
}) {
  const request = useRef(false);
  const [operation, setOperation] = useState<'start' | 'stop' | null>(null);
  const state = operation ? 'building' : status;
  const canStop = status === 'building' && operation !== 'start' && Boolean(onStop);
  const actionLabel = canStop ? t('Stop') : label;
  const detail = state === 'building' ? t('Compiling the PDF…') : state === 'failed' ? t('Compilation failed. Click to retry.') : state === 'ready' ? t('PDF compiled successfully.') : state === 'stopped' ? t('Stopped') : state === 'idle' ? '' : t('Compilation status unavailable.');
  async function compile() {
    if (request.current || disabled || state === 'building' && !canStop) return;
    request.current = true;
    setOperation(canStop ? 'stop' : 'start');
    try { await (canStop ? onStop?.() : onCompile()); } finally { request.current = false; setOperation(null); }
  }
  return <button type="button" className={`icon-button compile-button ${className}`} data-state={state} data-can-stop={canStop || undefined} aria-label={actionLabel} aria-description={detail || undefined} title={detail ? `${actionLabel} · ${detail}` : actionLabel} aria-busy={state === 'building'} aria-disabled={operation === 'stop' || undefined} disabled={disabled || state === 'building' && !canStop && operation !== 'stop'} onClick={() => void compile()}>
    {canStop ? <Icon name="stop" size={24}/> : state === 'building' ? <span className="spinner" aria-hidden="true"/> : <Icon name="compile" size={24}/>}
  </button>;
}
