import { useI18n } from '../i18n/context'
import { plainPct } from '../lib/format'
import type { BacktestResult } from '../lib/backtest/types'

/** Setup, confirmation and target-hit counts for the value area 80% rule. */
export function Va80Stats({ r }: { r: BacktestResult }) {
  const { t } = useI18n()
  const v = r.va80!
  const hits = r.trades.filter((x) => x.exitReason === 'target').length
  const items: [string, string][] = [
    [t.va80.setups, String(v.setups)],
    [t.va80.confirmed, String(v.confirmed)],
    [t.va80.entered, String(r.trades.length)],
    [t.va80.hitRate, v.confirmed ? `${hits} / ${v.confirmed} (${plainPct(hits / v.confirmed)})` : '—'],
  ]
  return (
    <section className="card chart-card" aria-labelledby="va80-title">
      <div className="panel-head">
        <h2 id="va80-title">{t.va80.title}</h2>
      </div>
      <div className="metrics">
        {items.map(([label, value]) => (
          <div className="card metric" key={label}>
            <span>{label}</span>
            <strong className="num">{value}</strong>
          </div>
        ))}
      </div>
      <small className="muted">{t.va80.note}</small>
    </section>
  )
}
