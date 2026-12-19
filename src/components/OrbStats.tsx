import { useI18n } from '../i18n/context'
import type { BacktestResult } from '../lib/backtest/types'
import { fixed } from '../lib/format'

/** Sessions, trades, average R and exits by reason for the opening range breakout. */
export function OrbStats({ r }: { r: BacktestResult }) {
  const { t } = useI18n()
  const s = r.orb!
  const items: [string, string, string?][] = [
    [t.orb.sessions, String(s.sessions)],
    [t.orb.trades, String(s.trades)],
    [t.orb.avgR, s.trades ? `${s.avgR >= 0 ? '+' : ''}${fixed(s.avgR, 3)} R` : '—', s.avgR > 0 ? 'up' : s.avgR < 0 ? 'down' : ''],
    [t.orb.targets, String(s.targets)],
    [t.orb.stops, String(s.stops)],
    [t.orb.sessionEnds, String(s.sessionEnds)],
  ]
  return (
    <section className="card chart-card" aria-labelledby="orb-title">
      <div className="panel-head">
        <h2 id="orb-title">{t.orb.title}</h2>
      </div>
      <div className="metrics">
        {items.map(([label, value, cls]) => (
          <div className="card metric" key={label}>
            <span>{label}</span>
            <strong className={`num ${cls ?? ''}`}>{value}</strong>
          </div>
        ))}
      </div>
      <small className="muted">{t.orb.note}</small>
    </section>
  )
}
