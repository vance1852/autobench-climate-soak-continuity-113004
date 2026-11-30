import test from 'node:test';
import assert from 'node:assert/strict';
import {
  intersect,
  subtract,
  merge,
  clipAgainst,
  lengthOf,
  envelopeInRange,
  buildDoorTimeline,
  buildPresence,
} from './model.mjs';

test('半开区间：相接区间无缺口，相交只取重叠内部', () => {
  assert.deepEqual(merge([[1, 4], [4, 7]]), [[1, 7]]);
  assert.deepEqual(merge([[1, 3], [5, 7]]), [[1, 3], [5, 7]]);
  assert.deepEqual(intersect([1, 4], [3, 6]), [3, 4]);
  assert.equal(intersect([1, 4], [4, 6]), null); // 端点相接不算交叠
  assert.equal(lengthOf([2, 5]), 3);
});

test('subtract 与 clipAgainst：开门段从候选区间中挖空', () => {
  assert.deepEqual(subtract([1, 10], [4, 5]), [[1, 4], [5, 10]]);
  assert.deepEqual(clipAgainst([1, 10], [[2, 3], [5, 7]]), [[1, 2], [3, 5], [7, 10]]);
  assert.deepEqual(clipAgainst([1, 4], [[0, 10]]), []);
  assert.deepEqual(clipAgainst([1, 10], [[1, 10]]), []);
});

test('温度包络按闭区间判定，单点越界即整段不合格', () => {
  assert.equal(envelopeInRange([-7, -5], [-8, -4]), true);
  assert.equal(envelopeInRange([-5, -3], [-8, -4]), false); // -3 越上界
  assert.equal(envelopeInRange([-8, -4], [-8, -4]), true); // 边界值合格
});

test('门机时间线：配对闭合给出有限开口；未闭合 open 保留待确认尾巴', () => {
  const closed = buildDoorTimeline([
    { device: 'C1', kind: 'door', state: 'open', at: 4 },
    { device: 'C1', kind: 'door', state: 'closed', at: 5 },
  ]);
  assert.deepEqual(closed.blockers('C1', [1, 9]), [[4, 5]]);

  const hanging = buildDoorTimeline([{ device: 'C2', kind: 'door', state: 'open', at: 6 }]);
  const blockers = hanging.blockers('C2', [1, 10]);
  assert.equal(blockers.length, 1);
  assert.equal(Number.isFinite(blockers[0][1]), false);
});

test('在场时间线：arrived 实到建舱，accepted 不建舱，首舱由探头推定', () => {
  const events = [
    { device: 'A', kind: 'temp', chamber: 'C1', node: 'core', span: [1, 4], value: [-7, -5] },
    { device: 'C2', kind: 'accepted', car: 'A', at: 5 },
    { device: 'A', kind: 'arrived', chamber: 'C2', at: 6 },
  ];
  const presence = buildPresence('A', events);
  assert.equal(presence.chamberAt(3), 'C1');
  // 受理不建舱：但 C1 由探头推定在场，直到 C2 实到（at=6）为止。
  assert.equal(presence.chamberAt(5), 'C1');
  assert.equal(presence.chamberAt(6), 'C2');
  // 探头舱与在场舱不一致时裁掉。
  assert.equal(presence.clipToPresence('C2', [1, 4]), null);
  assert.deepEqual(presence.clipToPresence('C1', [2, 8]), [2, 6]);
});
