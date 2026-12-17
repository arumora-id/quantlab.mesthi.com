import { useEffect, useState } from 'react'
import { useI18n } from '../i18n/context'
import { getNarratorToken, requestNarrative, setNarratorToken, type NarrateContext, type NarrateResult } from '../lib/narrate'
import type { RobustnessReport } from '../lib/backtest/robustness'
import { fixed, pct, plainPct, tone } from '../lib/format'

interface Props {
  report: RobustnessReport
  trials: number
  onTrials?: (n: number) => void
  /** Heading id suffix, so two panels on one page keep unique ids. */
  idSuffix?: string
  /** Enables the optional server-side AI narrative. */
  narrate?: NarrateContext
}

/** Deterministic robustness verdict, the checks behind it, and plain warnings. */
export function RobustnessPanel({ report, trials, onTrials, idSuffix = '', narrate }: Props) {
  const { t, lang } = useI18n()
  const [story, setStory] = useState<{ report: RobustnessReport; busy: boolean; result: NarrateResult | null } | null>(null)
  // a new report invalidates the old narrative
  useEffect(() => setStory(null), [report])
  const [hasToken, setHasToken] = useState(() => !!getNarratorToken())
  const [tokenDraft, setTokenDraft] = useState('')
  const askAi = async () => {
    if (!narrate) return
    setStory({ report, busy: true, result: null })
    const result = await requestNarrative(report, narrate, lang)
    setStory((s) => (s && s.report === report ? { report, busy: false, result } : s))
  }
  const r = t.robust
  const s = report.stats
  const titleId = `robust-title${idSuffix}`
  const ciText = s.ciLow !== null && s.ciHigh !== null ? `${pct(s.meanTrade)} (${pct(s.ciLow)} … ${pct(s.ciHigh)})` : pct(s.meanTrade)
  const rows: [string, string, string?][] = [
    [r.trades, String(s.trades)],
    [r.ci, ciText, tone(s.ciLow ?? s.meanTrade)],
    [r.dsr(s.trials), s.dsr === null ? '—' : fixed(s.dsr)],
    [r.isOos, s.isSharpe === null || s.oosSharpe === null ? '—' : `${fixed(s.isSharpe)} → ${fixed(s.oosSharpe)}`],
    [r.costs, s.grossReturn === null ? '—' : `${pct(s.grossReturn)} → ${pct(s.netReturn)}`],
    [r.costDrag, s.costDrag === null ? '—' : plainPct(s.costDrag)],
    [r.funding, pct(s.fundingShare), tone(s.fundingShare)],
    [r.volBH, s.volMatchedBH === null ? '—' : `${pct(s.netReturn)} vs ${pct(s.volMatchedBH)}`],
  ]
  if (s.coins) rows.push([r.coinsStat, `${s.coins.profitable} / ${s.coins.total}`])

  return (
    <section className="card panel robust" aria-labelledby={titleId}>
      <div className="panel-head">
        <h2 id={titleId}>{r.title}</h2>
      </div>
      <small className="muted">{r.subtitle}</small>
      <div className={`robust-verdict robust-${report.verdict}`} role="status">
        <div className="robust-score" aria-label={`${r.score}: ${report.score} / 100`}>
          <strong className="num">{report.verdict === 'untestable' ? '—' : report.score}</strong>
          <span>/ 100</span>
        </div>
        <div>
          <strong>{r.verdicts[report.verdict]}</strong>
          <p>{r.verdictText[report.verdict]}</p>
        </div>
      </div>

      <div className="robust-grid">
        <div>
          <h3>{r.flagsTitle}</h3>
          {report.flags.length ? (
            <ul className="robust-flags">
              {report.flags.map((f) => (
                <li key={f.code} className={`flag-${f.severity}`}>
                  {r.flags[f.code]}
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">{r.noFlags}</p>
          )}
        </div>
        <div>
          <h3>{t.robust.score}</h3>
          <ul className="robust-checks">
            {report.checks.map((c) => (
              <li key={c.key}>
                <span>{r.checks[c.key]}</span>
                {c.score === null ? (
                  <em className="muted">{r.notRun}</em>
                ) : (
                  <span className="meter" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(c.score * 100)} aria-label={r.checks[c.key]}>
                    <i style={{ width: `${Math.round(c.score * 100)}%` }} className={c.score >= 0.7 ? 'good' : c.score >= 0.4 ? 'mid' : 'bad'} />
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      </div>

      <details>
        <summary className="btn btn-sm btn-ghost">{r.statsTitle}</summary>
        <dl className="robust-stats">
          {rows.map(([k, v, cls]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd className={`num ${cls ?? ''}`}>{v}</dd>
            </div>
          ))}
        </dl>
      </details>

      {onTrials && (
        <label className="field robust-trials">
          <span>{r.trials}</span>
          <input
            className="input"
            type="number"
            min={1}
            max={10000}
            value={trials}
            onChange={(e) => onTrials(Math.max(1, Math.round(Number(e.target.value) || 1)))}
          />
          <small className="muted">{r.trialsHint}</small>
        </label>
      )}
      <p className="alert warn-box" style={{ margin: 0 }}>
        {r.disclaimer}
      </p>
      {narrate && report.verdict !== 'untestable' && (
        <div className="robust-ai">
          {hasToken ? (
            <button type="button" className="btn btn-sm" onClick={askAi} disabled={story?.busy}>
              {story?.busy ? r.aiBusy : r.aiAsk}
            </button>
          ) : (
            <form
              className="robust-token"
              onSubmit={(e) => {
                e.preventDefault()
                setNarratorToken(tokenDraft.trim())
                setHasToken(!!tokenDraft.trim())
                setTokenDraft('')
              }}
            >
              <label className="field">
                <span>{r.aiToken}</span>
                <input className="input" type="password" autoComplete="off" value={tokenDraft} onChange={(e) => setTokenDraft(e.target.value)} />
              </label>
              <button type="submit" className="btn btn-sm">
                {r.aiTokenSave}
              </button>
            </form>
          )}
          {story?.result?.ok && (
            <div className="robust-ai-text">
              <strong>{r.aiTitle}</strong>
              <p>{story.result.text}</p>
              <small className="muted">{r.aiCaveat}</small>
            </div>
          )}
          {story?.result && !story.result.ok && (
            <small className="muted">
              {r.aiError[story.result.reason]}{' '}
              {story.result.reason === 'unauthorized' && (
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => {
                    setNarratorToken('')
                    setHasToken(false)
                    setStory(null)
                  }}
                >
                  {r.aiTokenReset}
                </button>
              )}
            </small>
          )}
        </div>
      )}
    </section>
  )
}
