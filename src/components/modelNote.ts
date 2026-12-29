import type { Messages } from '../i18n/messages'
import type { SetupModel } from '../lib/backtest/rules'

/** Explains which global settings a built-in model ignores. */
export function modelNote(t: Messages, model: SetupModel) {
  if (model.kind === 'fabioProxy') return t.simple.modelNoteFabio(model.riskPct)
  if (model.kind === 'fibSniper') return t.simple.modelNoteFib(model.riskPct)
  if (model.kind === 'wkmeans') return t.simple.modelNoteWk
  if (model.kind === 'fundingCarry') return t.simple.modelNoteCarry
  if (model.kind === 'carryCrash') return t.simple.modelNoteCrash
  if (model.kind === 'va80') return t.simple.modelNoteVa80
  if (model.kind === 'straddle') return t.simple.modelNoteStraddle
  if (model.kind === 'volTarget') return t.simple.modelNoteVolTarget
  if (model.kind === 'pairs') return t.simple.modelNotePairs
  if (model.kind === 'orb') return t.simple.modelNoteOrb
  if (model.kind === 'intraday') return t.simple.modelNoteIntraday
  if (model.kind === 'gridMartingale') return t.simple.modelNoteGrid
  return t.simple.modelNote(model.targetVol)
}
