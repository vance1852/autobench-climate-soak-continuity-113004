import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateSoak } from './soak.mjs';
import { loadBatch, mergeLate } from './office.mjs';

async function baseData(folder = 'fixtures') {
  return mergeLate(await loadBatch(folder));
}

test('车型 A：C1 只成立 2 个单位的独立工况，门开与窗口交叠不计连续', async () => {
  const data = await baseData();
  const result = evaluateSoak(data, 'A', { includeLate: false });
  assert.equal(result.blocks.length, 1);
  const block = result.blocks[0];
  assert.deepEqual(block.span, [2, 4]);
  assert.equal(block.length, 2);
  assert.equal(block.confirmed, true);
  // 已可兑现的独立工况保留，但达不到 held=5。
  assert.deepEqual(result.bankedConditions, []);
  assert.equal(result.debt, 3);
});

test('车型 A：accepted 早于 arrived，C2 探头越界读数不产生合格段', async () => {
  const data = await baseData();
  const result = evaluateSoak(data, 'A', { includeLate: false });
  assert.ok(result.segments.every((segment) => segment.chamber !== 'C2'));
  assert.equal(result.signOff.status, 'pending');
  // C2 越界事件不能出现在证据里。
  const allEvidence = result.blocks.flatMap((block) =>
    block.segments.flatMap((segment) => segment.evidenceEvents)
  );
  assert.ok(!allEvidence.includes('fixtures:base:6'));
});

test('补传到齐后：A 的 C2 连续 5 单位可签验，但与 C1 之间须重积', async () => {
  const data = await baseData();
  const admitted = data; // mergeLate 已把门机补传对账；探头默认仍隔离
  const quarantined = evaluateSoak(admitted, 'A', { includeLate: false });
  assert.equal(quarantined.signOff.status, 'pending');

  const lateIds = data.lateQuarantine;
  const opened = (await import('./office.mjs')).admitLate(data, lateIds);
  const result = evaluateSoak(opened, 'A', { includeLate: true });

  assert.equal(result.signOff.status, 'ready');
  assert.deepEqual(result.signOff.adoptedNodes, ['core', 'shell']);
  assert.deepEqual(result.signOff.chambers, ['C2']);
  const reset = result.breaks.find((item) => item.resetsAccumulation);
  assert.equal(reset.transfer, true);
  assert.equal(reset.gap, 5);
  assert.equal(reset.reason, 'gap-exceeds-max-transit');
  assert.equal(reset.inheritedBounds, null);
  // C1 的 2 单位独立工况仍在（未被换舱抹掉）。
  assert.ok(result.blocks.some((block) => block.chambers.includes('C1') && block.length === 2));
});

test('车型 B：同舱连续 4 单位、单部位即可一次签验', async () => {
  const data = await baseData();
  const result = evaluateSoak(data, 'B');
  assert.equal(result.signOff.status, 'ready');
  assert.deepEqual(result.signOff.span, [5, 9]);
  assert.equal(result.debt, 0);
  assert.equal(result.breaks.length, 0);
});

test('桥接成立时继承温度界限；转运缺车上证据则阻断', async () => {
  const data = await baseData();
  // 场景一：同舱缺口 1（<=maxTransit），全程有两节点车上探头覆盖，可桥接并继承界限。
  const bridged = structuredClone(data);
  bridged.trials.A = { ...data.trials.A, held: 2, maxTransit: 1 };
  bridged.events.push(
    { id: 't-core', late: false, device: 'A', kind: 'temp', chamber: 'C1', node: 'core', span: [4, 5], value: [-7, -5] },
    { id: 't-shell', late: false, device: 'A', kind: 'temp', chamber: 'C1', node: 'shell', span: [4, 5], value: [-7, -5] }
  );
  const result = evaluateSoak(bridged, 'A', { includeLate: false });
  const bridge = result.breaks.find((item) => item.bridgeable);
  assert.ok(bridge, '同舱缺口有全程车上证据时应可桥接');
  assert.ok(bridge.inheritedBounds.target);
  assert.ok(bridge.inheritedBounds.outgoing.core);
  assert.ok(bridge.inheritedBounds.incoming.core);

  // 场景二：换舱且缺口超出 maxTransit，须重积且不继承界限。
  const resetCase = evaluateSoak(data, 'A', { includeLate: true });
  const reset = resetCase.breaks.find((item) => item.resetsAccumulation);
  assert.ok(reset);
  assert.equal(reset.transfer, true);
  assert.equal(reset.inheritedBounds, null);
});

test('asOf 视角：开门未确认期间只能给出待确认段，下一窗不可直接续积', async () => {
  const data = await baseData();
  // 门在 at=4 仍敞开（closed 补传尚未到达），核算到时刻 4.5。
  const onlyOpen = structuredClone(data);
  onlyOpen.events = onlyOpen.events.filter(
    (event) => !(event.kind === 'door' && event.device === 'C1' && event.state === 'closed')
  );
  const result = evaluateSoak(onlyOpen, 'A', { asOf: 4.5, includeLate: false });
  assert.ok(result.segments.some((segment) => segment.status === 'tentative'));
  assert.equal(result.nextWindow.canContinue, false);
  assert.equal(result.signOff.status, 'pending');

  // closed 补传到齐对账后，待确认段转为确认段。
  const reconciled = evaluateSoak(data, 'A', { asOf: 4.5, includeLate: false });
  assert.ok(reconciled.segments.every((segment) => segment.status === 'confirmed'));
});

test('多部位车型单部位到温不算数：D 的 core 越界时无任何共同合格段', async () => {
  const data = await baseData('fixtures2');
  const result = evaluateSoak(data, 'D', { includeLate: false });
  assert.equal(result.segments.length, 0);
  assert.equal(result.debt, 3);
});
