import { computeCompare, computeRun, type CompareRequest, type RunRequest } from '../lib/backtest/compute'
import { computeMulti, type MultiRequest } from '../lib/backtest/multi'
import { computeXsMomentum, type XsRequest } from '../lib/backtest/xsMomentum'
import { computePairsPortfolio, type PairsPortfolioRequest } from '../lib/backtest/pairsPortfolio'
import { computeXgbXs, type XgbXsRequest } from '../lib/backtest/xgbXs'

export type WorkerRequest =
  | { id: number; type: 'run'; payload: RunRequest }
  | { id: number; type: 'compare'; payload: CompareRequest }
  | { id: number; type: 'multi'; payload: MultiRequest }
  | { id: number; type: 'xsmom'; payload: XsRequest }
  | { id: number; type: 'pairs'; payload: PairsPortfolioRequest }
  | { id: number; type: 'xgb'; payload: XgbXsRequest }

export type WorkerResponse =
  | { id: number; kind: 'progress'; done: number; total: number }
  | { id: number; kind: 'done'; result: unknown }
  | { id: number; kind: 'error'; message: string }

const post = (m: WorkerResponse) => (self as unknown as { postMessage(m: unknown): void }).postMessage(m)

self.addEventListener('message', (e: MessageEvent<WorkerRequest>) => {
  const { id } = e.data
  const progress = (done: number, total: number) => post({ id, kind: 'progress', done, total })
  try {
    const m = e.data
    const result =
      m.type === 'run'
        ? computeRun(m.payload)
        : m.type === 'compare'
          ? computeCompare(m.payload, progress)
          : m.type === 'multi'
            ? computeMulti(m.payload, progress)
            : m.type === 'pairs'
              ? computePairsPortfolio(m.payload, progress)
              : m.type === 'xgb'
                ? computeXgbXs(m.payload, progress)
                : computeXsMomentum(m.payload, progress)
    post({ id, kind: 'done', result })
  } catch (err) {
    post({ id, kind: 'error', message: err instanceof Error ? err.message : String(err) })
  }
})
