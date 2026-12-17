const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateLatest, evaluateSeries, hasReject, sdFor, zScore } = require('../utils/westgard');

const rules = flags => flags.map(f => f.rule);

test('1-2s is a warning and 1-3s rejects', () => {
  assert.deepEqual(rules(evaluateLatest([0.2, 2.4])), ['1-2s']);
  assert.equal(hasReject(evaluateLatest([0.2, 2.4])), false);
  assert.deepEqual(rules(evaluateLatest([0.2, -3.2])), ['1-3s']);
  assert.equal(hasReject(evaluateLatest([0.2, -3.2])), true);
});

test('2-2s needs two consecutive points beyond 2 SD on the same side', () => {
  assert.ok(rules(evaluateLatest([0, 2.3, 2.6])).includes('2-2s'));
  assert.ok(!rules(evaluateLatest([0, 2.3, -2.6])).includes('2-2s'));
  assert.ok(!rules(evaluateLatest([2.3, 0, 2.6])).includes('2-2s'));
});

test('R-4s uses another level from the same run', () => {
  assert.ok(rules(evaluateLatest([0, 2.2], -2.1)).includes('R-4s'));
  assert.ok(!rules(evaluateLatest([0, 2.2], 2.1)).includes('R-4s'));
  assert.equal(hasReject(evaluateLatest([0, 2.2], -2.1)), true);
});

test('4-1s and 10x are warnings and only count consecutive points', () => {
  assert.ok(rules(evaluateLatest([0, 1.2, 1.3, 1.1, 1.4])).includes('4-1s'));
  assert.ok(!rules(evaluateLatest([1.2, 1.3, 0.2, 1.1, 1.4])).includes('4-1s'));
  const ten = Array(10).fill(0.4);
  assert.ok(rules(evaluateLatest(ten)).includes('10x'));
  assert.ok(!rules(evaluateLatest(ten.slice(1).concat(-0.1))).includes('10x'));
  assert.equal(hasReject(evaluateLatest(ten)), false);
});

test('evaluateSeries judges each point only on what came before it', () => {
  const out = evaluateSeries([0, 2.3, 2.6]);
  assert.deepEqual(rules(out[0]), []);
  assert.deepEqual(rules(out[1]), ['1-2s']);
  assert.ok(rules(out[2]).includes('2-2s'));
});

test('SD falls back to limits / 4 when none is stored', () => {
  assert.deepEqual(sdFor({ sd: 2.5, lower_limit: 35, upper_limit: 45 }), { sd: 2.5, derived: false });
  assert.deepEqual(sdFor({ sd: 0, lower_limit: 35, upper_limit: 45 }), { sd: 2.5, derived: true });
  assert.equal(zScore(45, 40, 2.5), 2);
});
