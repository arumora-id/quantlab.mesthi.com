import { useId } from 'react'
import { useI18n } from '../i18n/context'
import { PairPicker } from './PairPicker'
import { usePerpetualSymbols } from './usePerpetualSymbols'

/** Picks coin B of a pairs setup (coin A is the loaded pair). */
export function PairLegPanel({ symbolA, symbolB, onPick, status }: { symbolA: string; symbolB: string; onPick: (s: string) => void; status: 'loading' | 'failed' | 'same' | 'ok' }) {
  const { t } = useI18n()
  const symbols = usePerpetualSymbols()
  const labelId = useId()
  return (
    <section className="card panel" aria-labelledby={labelId}>
      <div className="panel-head">
        <h2 id={labelId}>{t.pairs.legTitle}</h2>
      </div>
      <div className="field">
        <span>{t.pairs.legLabel(symbolA)}</span>
        <PairPicker value={symbolB} symbols={symbols} labelId={labelId} onPick={onPick} />
      </div>
      {status === 'loading' && <small className="muted">{t.pairs.legLoading(symbolB)}</small>}
      {status === 'failed' && <small className="warn">{t.pairs.legFailed(symbolB)}</small>}
      {status === 'same' && <small className="warn">{t.pairs.legSame}</small>}
    </section>
  )
}
