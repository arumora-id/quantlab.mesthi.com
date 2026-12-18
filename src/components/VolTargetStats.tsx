import { useI18n } from '../i18n/context'
import { computeMetrics } from '../lib/backtest/metrics'
import { stdev } from '../lib/backtest/robustness'
import type { BacktestResult, EquityPoint } from '../lib/backtest/types'
import { fixed, pct, plainPct } from '../lib/format'

const annualVol = (eq: number[], perYear: number) => {
  const r = eq.slice(1).map((v, i) => (eq[i] > 0 ? v / eq[i] - 1 : 0))
  return stdev(r) * Math.sqrt(perYear)
}

/** Sharpe, max drawdown and buy & hold (plain and at the same volatility) for the vol-targeting preset. */
export function VolTargetStats({ r }: { r: BacktestResult }) {
  const { t } = useI18n()
  const eq = r.equity
  if (eq.length < 3) return null
  const m = r.metrics
  const capital = m.finalEquity / (1 + m.totalReturn) || 1
  const years = (eq[eq.length - 1].time - eq[0].time) / (365.25 * 86_400)
  const perYear = years > 0 ? (eq.length - 1) / years : 365
  const bhEq: EquityPoint[] = eq.map((p) => ({ time: p.time, equity: p.benchmark, benchmark: p.benchmark }))
  const bh = computeMetrics(bhEq, [], eq.length, capital)
  const volS = annualVol(eq.map((p) => p.equity), perYear)
  const volB = annualVol(bhEq.map((p) => p.equity), perYear)
  // buy & hold scaled every day to the strategy's volatility
  const k = volB > 0 ? volS / volB : 0
  let v = capital
  const scaled: EquityPoint[] = bhEq.map((p, i) => {
    if (i > 0) v *= 1 + k * (p.equity / bhEq[i - 1].equity - 1)
    return { time: p.time, equity: v, benchmark: p.benchmark }
  })
  const bhVol = computeMetrics(scaled, [], eq.length, capital)
  const rows: [string, number, number, number, number][] = [
    [t.volTarget.strategy, m.totalReturn, m.sharpe, m.maxDrawdown, volS],
    [t.volTarget.bh, bh.totalReturn, bh.sharpe, bh.maxDrawdown, volB],
    [t.volTarget.bhSameVol, bhVol.totalReturn, bhVol.sharpe, bhVol.maxDrawdown, volS],
  ]
  return (
    <section className="card chart-card" aria-labelledby="voltarget-title">
      <div className="panel-head">
        <h2 id="voltarget-title">{t.volTarget.title}</h2>
      </div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th scope="col" />
              <th scope="col">{t.compare.ret}</th>
              <th scope="col">{t.compare.sharpe}</th>
              <th scope="col">{t.compare.dd}</th>
              <th scope="col">{t.volTarget.vol}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(([label, ret, sh, dd, vol]) => (
              <tr key={label}>
                <td>{label}</td>
                <td className="num">{pct(ret)}</td>
                <td className="num">{fixed(sh)}</td>
                <td className="num down">{plainPct(dd)}</td>
                <td className="num">{plainPct(vol)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <small className="muted">{t.volTarget.note}</small>
    </section>
  )
}
