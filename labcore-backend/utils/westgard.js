'use strict';
// Westgard multirule evaluation for Levey-Jennings QC.
//
// All rules work on z-scores: z = (measured - target) / SD, one series per
// control (a single lot + level on one instrument), oldest first.
//
// Severity policy (edit here to change what blocks patient validation):
//   reject  -> the run is recorded as Fail and patient results are held
//   warning -> the run still passes, but is flagged for investigation
const REJECT_RULES = new Set(['1-3s', '2-2s', 'R-4s']);

const RULE_INFO = {
  '1-2s': 'One control is more than 2 SD from the target. Warning only: check the other rules.',
  '1-3s': 'One control is more than 3 SD from the target. Suggests random error.',
  '2-2s': 'Two consecutive controls are more than 2 SD away on the same side. Suggests systematic error.',
  'R-4s': 'Two controls in the same run are more than 4 SD apart (one above +2 SD, one below -2 SD). Suggests random error.',
  '4-1s': 'Four consecutive controls are more than 1 SD away on the same side. Suggests a developing shift.',
  '10x': 'Ten consecutive controls are on the same side of the target. Suggests a shift or trend.'
};

function sdFor(control) {
  const stored = Number(control.sd);
  if (Number.isFinite(stored) && stored > 0) return { sd: stored, derived: false };
  // Older controls have no SD. Assume the configured limits are target +/- 2 SD.
  return { sd: (Number(control.upper_limit) - Number(control.lower_limit)) / 4, derived: true };
}

function zScore(value, target, sd) {
  return sd > 0 ? (value - target) / sd : 0;
}

function flag(rule) {
  return { rule, severity: REJECT_RULES.has(rule) ? 'reject' : 'warning', description: RULE_INFO[rule] };
}

/**
 * Evaluate the newest point of a series.
 * @param {number[]} zs        z-scores, oldest first. The last item is the point being judged.
 * @param {number|null} peerZ  z-score of another level of the same analyte in the same run, if any.
 * @returns {{rule:string,severity:string,description:string}[]}
 */
function evaluateLatest(zs, peerZ) {
  const out = [];
  const n = zs.length;
  if (!n) return out;
  const z = zs[n - 1];

  if (Math.abs(z) > 3) out.push(flag('1-3s'));
  else if (Math.abs(z) > 2) out.push(flag('1-2s'));

  if (n >= 2) {
    const prev = zs[n - 2];
    if ((z > 2 && prev > 2) || (z < -2 && prev < -2)) out.push(flag('2-2s'));
  }

  if (peerZ != null && Number.isFinite(peerZ) &&
      ((z > 2 && peerZ < -2) || (z < -2 && peerZ > 2))) {
    out.push(flag('R-4s'));
  }

  if (n >= 4) {
    const last4 = zs.slice(n - 4);
    if (last4.every(v => v > 1) || last4.every(v => v < -1)) out.push(flag('4-1s'));
  }

  if (n >= 10) {
    const last10 = zs.slice(n - 10);
    if (last10.every(v => v > 0) || last10.every(v => v < 0)) out.push(flag('10x'));
  }
  return out;
}

/** Evaluate every point of a series (used for runs recorded before rules were stored). */
function evaluateSeries(zs) {
  return zs.map((_, i) => evaluateLatest(zs.slice(0, i + 1), null));
}

function hasReject(flags) {
  return flags.some(f => f.severity === 'reject');
}

module.exports = { REJECT_RULES, RULE_INFO, sdFor, zScore, evaluateLatest, evaluateSeries, hasReject };
