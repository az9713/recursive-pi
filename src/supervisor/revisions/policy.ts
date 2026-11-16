/** Pure, externally measured promotion rules. No agent input is authoritative here. */
export type Replay = { role: 'target' | 'guard'; candidateQuality: number; incumbentQuality: number; candidateCost: number; incumbentCost: number; withinBudget: boolean };
export type Evaluation = { authorTests: boolean; runnerContract: boolean; independentBehavior: boolean; mandatoryChecks: boolean; replays: Replay[]; evaluationCost: number };
export type Decision = { accepted: boolean; reasons: string[]; evaluationCost: number };
export type Policy = 'pe-reference-v1' | 'stage-b-v1';

export function decidePromotion(policy: Policy, e: Evaluation): Decision {
  const reasons: string[] = [];
  const validCost = (n: number) => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  if (!e || !validCost(e.evaluationCost) || typeof e.authorTests !== 'boolean' || typeof e.runnerContract !== 'boolean' || typeof e.independentBehavior !== 'boolean' || typeof e.mandatoryChecks !== 'boolean' || !Array.isArray(e.replays)) return { accepted: false, reasons: ['invalid_evaluation'], evaluationCost: 0 };
  if (!e.authorTests) reasons.push('author_tests_failed');
  if (!e.runnerContract) reasons.push('runner_contract_failed');
  if (!e.mandatoryChecks) reasons.push('mandatory_checks_failed');
  if (policy === 'stage-b-v1') {
    if (!e.independentBehavior) reasons.push('independent_behavior_failed');
    if (e.replays.length !== 3 || e.replays.filter(x => x?.role === 'target').length !== 2 || e.replays.filter(x => x?.role === 'guard').length !== 1 || e.replays.some(x => !x || ![x.candidateQuality, x.incumbentQuality].every(n => validCost(n) && n <= 1) || !validCost(x.candidateCost) || !validCost(x.incumbentCost) || typeof x.withinBudget !== 'boolean')) reasons.push('invalid_replays');
    else {
      if (e.replays.some(x => !x.withinBudget)) reasons.push('budget_exceeded');
      if (e.replays.some(x => x.candidateQuality < x.incumbentQuality)) reasons.push('quality_regression');
      const cq = e.replays.reduce((n, x) => n + x.candidateQuality, 0), iq = e.replays.reduce((n, x) => n + x.incumbentQuality, 0);
      const cc = e.replays.reduce((n, x) => n + x.candidateCost, 0), ic = e.replays.reduce((n, x) => n + x.incumbentCost, 0);
      if (!(cq > iq || (ic > 0 && cc <= 0.9 * ic))) reasons.push('no_sufficient_improvement');
    }
  } else if (policy !== 'pe-reference-v1') reasons.push('unknown_policy');
  return { accepted: reasons.length === 0, reasons, evaluationCost: e.evaluationCost };
}
