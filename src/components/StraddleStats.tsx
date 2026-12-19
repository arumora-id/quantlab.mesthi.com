import { useI18n } from '../i18n/context'
import { computeMetrics } from '../lib/backtest/metrics'
import type { BacktestResult } from '../lib/backtest/types'
import { fixed, pct, plainPct, tone } from '../lib/format'

/** Monthly win rate, worst cycle and a buy & hold comparison for the short straddle. */
export function StraddleStats({ r, volMatchedBH }: { r: BacktestResult; volMatchedBH: number | null }) {
  const { t } = useI18n()
  const s = r.straddle!
  const m = r.metrics
  const capital = m.finalEquity / (1 + m.totalReturn) || 1
  const bh = computeMetrics(r.equity.map((p) => ({ time: p.time, equity: p.benchmark, benchmark: p.benchmark })), [], r.equity.length, capital)
  const items: [string, string, string?][] = [
    [t.straddle.cycles, String(s.cycles)],
    [t.straddle.winRate, s.cycles ? plainPct(s.winRate) : '—'],
    [t.straddle.worstCycle, s.cycles ? pct(s.worstCycle) : '—', tone(s.worstCycle)],
    [t.straddle.avgPremium, plainPct(s.avgPremium, 2)],
  ]
  const rows: [string, string, string, string][] = [
    [t.straddle.strategy, pct(m.totalReturn), fixed(m.sharpe), plainPct(m.maxDrawdown)],
    [t.ws.buyHold, pct(bh.totalReturn), fixed(bh.sharpe), plainPct(bh.maxDrawdown)],
  ]
  return (
    <section className="card chart-card" aria-labelledby="straddle-title">
      <div className="panel-head">
        <h2 id="straddle-title">{t.straddle.title}</h2>
      </div>
      <div className="metrics">
        {items.map(([label, value, cls]) => (
          <div className="card metric" key={label}>
            <span>{label}</span>
            <strong className={`num ${cls ?? ''}`}>{value}</strong>
          </div>
        ))}
      </div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th scope="col">{t.straddle.vsTitle}</th>
              <th scope="col">{t.compare.ret}</th>
              <th scope="col">{t.compare.sharpe}</th>
              <th scope="col">{t.compare.dd}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(([label, ret, sh, dd]) => (
              <tr key={label}>
                <td>{label}</td>
                <td className="num">{ret}</td>
                <td className="num">{sh}</td>
                <td className="num down">{dd}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {volMatchedBH !== null && <small className="muted">{t.straddle.volMatched(pct(volMatchedBH))}</small>}
      <small className="muted">{t.straddle.note}</small>
    </section>
  )
}
