import test from 'node:test';
import assert from 'node:assert/strict';
import { checkAssignment, planNextWindow, lineTotals } from './schedule.mjs';
import { mergeLate, loadBatch } from './office.mjs';

const DATA = {
  chambers: {
    C1: { line: 'R', need: 4 },
    C2: { line: 'R', need: 4 },
    C3: { line: 'S', need: 4 },
  },
  limits: { R: 6, S: 5 },
  alternate: { C2: { pace: 'slow', need: 2, settle: 2 }, C3: { settle: 1 } },
};

test('两舱满速同线超容量：R 占用 8 > 6，checkAssignment 直接判不可行', () => {
  const check = checkAssignment(
    DATA,
    { C1: 'B', C2: 'A', C3: null },
    ['B'],
    { C2: 'full' } // 显式满速强推，覆盖 C2 的慢档配置
  );
  assert.equal(check.feasible, false);
  assert.deepEqual(check.violations[0], { line: 'R', used: 8, limit: 6, over: 2 });
  // 排程器只提出可行动作：不存在“满速强推”选项，慢档把 R 线压到 6。
  const state = {
    occupants: { C1: 'B', C2: 'A', C3: null },
    protectedCars: ['B'],
    mobileCar: 'A',
    pendingMoves: [],
  };
  const plan = planNextWindow(DATA, state, 8);
  // 不存在带容量违例的可行方案；慢档把 R 线压到 6。
  assert.ok(plan.filter((option) => option.feasible).every((option) => option.violations.length === 0));
  assert.equal(plan.find((option) => option.kind === 'rebalance-slow').totals.R, 6);
});

test('慢档把 C2 占用降到 2，同线 4+2=6 可行但带 settle', () => {
  const state = {
    occupants: { C1: 'B', C2: 'A', C3: null },
    protectedCars: ['B'],
    mobileCar: 'A',
    pendingMoves: [],
  };
  const options = planNextWindow(DATA, state, 8);
  const slow = options.find((option) => option.kind === 'rebalance-slow');
  assert.equal(slow.feasible, true);
  assert.equal(slow.totals.R, 6);
  assert.equal(slow.settle, 2);
  assert.equal(slow.effectiveAt, 10);
});

test('晚一点转场按等待后占用校验，且受 maxWait 约束', () => {
  const state = {
    occupants: { C1: 'B', C2: null, C3: null },
    protectedCars: ['B'],
    mobileCar: 'A',
    pendingMoves: [{ car: 'A', from: 'C1', to: 'C2', readyAt: 10 }],
  };
  const options = planNextWindow(DATA, state, 8, { maxWait: 1 });
  const deferred = options.find((option) => option.kind === 'defer-transfer');
  assert.equal(deferred.feasible, false);
  assert.equal(deferred.withinTolerance, false);
  assert.equal(deferred.wait, 2);

  const relaxed = planNextWindow(DATA, state, 8, { maxWait: 3 }).find(
    (option) => option.kind === 'defer-transfer'
  );
  assert.equal(relaxed.feasible, true);
  assert.equal(relaxed.violations.length, 0);
});

test('换到独立线 C3 腾空原舱，S 线有余量且带 settle=1', () => {
  const state = {
    occupants: { C1: 'B', C2: 'A', C3: null },
    protectedCars: ['B'],
    mobileCar: 'A',
    pendingMoves: [],
  };
  const options = planNextWindow(DATA, state, 8);
  const switchOption = options.find((option) => option.kind === 'switch-chamber');
  assert.equal(switchOption.feasible, true);
  assert.equal(switchOption.chamber, 'C3');
  assert.equal(switchOption.load.C1.car, 'B');
  assert.equal(switchOption.load.C2, undefined); // 原舱腾空
  assert.equal(switchOption.load.C3.car, 'A');
  assert.equal(switchOption.settle, 1);
});

test('安全等待永远可行且不新增动作；满载现状的总量如实呈现', () => {
  const state = {
    occupants: { C1: 'B', C2: 'A', C3: null },
    protectedCars: ['B'],
    mobileCar: 'A',
    pendingMoves: [],
  };
  const options = planNextWindow(DATA, state, 8);
  const hold = options.find((option) => option.kind === 'safe-hold');
  assert.equal(hold.feasible, true);
  // 当前 C2 已按慢档运行（pace 取自 alternate），R 线真实占用 4+2=6。
  assert.deepEqual(lineTotals(DATA, hold.load), { R: 6 });
  assert.deepEqual(hold.violations, []); // 等待本身不制造新的容量动作
});

test('排程选项排序：可行方案优先，慢档再平衡排在安全等待之前', async () => {
  const data = mergeLate(await loadBatch('fixtures'));
  const state = {
    occupants: { C1: 'B', C2: 'A', C3: null },
    protectedCars: ['B'],
    mobileCar: 'A',
    pendingMoves: [{ car: 'A', from: 'C1', to: 'C2', readyAt: 10 }],
  };
  const options = planNextWindow(data, state, 8);
  const feasibleKinds = options.filter((option) => option.feasible).map((option) => option.kind);
  assert.ok(feasibleKinds.indexOf('rebalance-slow') < feasibleKinds.indexOf('safe-hold'));
});
