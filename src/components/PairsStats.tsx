import { useI18n } from '../i18n/context'
import type { BacktestResult } from '../lib/backtest/types'
import { fixed, plainPct } from '../lib/format'

/** Exits by reason, holding time and win rate of the pairs setup. */
export function PairsStats({ r }: { r: BacktestResult }) {
  const { t } = useI18n()
  const s = r.pairs!
  const items: [string, string][] = [
    [t.pairs.trades, String(s.trades)],
    [t.metrics.winRate, s.trades ? plainPct(r.metrics.winRate) : '—'],
    [t.pairs.exitZero, String(s.exits.zero)],
    [t.pairs.exitStop, String(s.exits.stop)],
    [t.pairs.exitTime, String(s.exits.time)],
    [t.pairs.avgHold, s.trades ? fixed(s.avgHold, 1) : '—'],
  ]
  return (
    <section className="card chart-card" aria-labelledby="pairs-title">
      <div className="panel-head">
        <h2 id="pairs-title">{t.pairs.title}</h2>
      </div>
      <div className="metrics">
        {items.map(([label, value]) => (
          <div className="card metric" key={label}>
            <span>{label}</span>
            <strong className="num">{value}</strong>
          </div>
        ))}
      </div>
      <small className="muted">{t.pairs.note}</small>
    </section>
  )
}
