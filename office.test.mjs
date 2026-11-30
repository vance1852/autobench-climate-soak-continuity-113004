import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { once } from 'node:events';
import {
  loadBatch,
  mergeLate,
  ingestEnvelopes,
  deriveOccupants,
  batchReport,
  admitLate,
} from './office.mjs';
import { receiveAll } from './wire.mjs';

test('第二批车辆：C 在独立线一次成型可签验，D 电池未到温欠账且晚发被隔离', async () => {
  const merged = mergeLate(await loadBatch('fixtures2'));
  const report = batchReport(merged, { includeLate: false });
  const [carC, carD] = report.cars;

  assert.equal(carC.signOff.status, 'ready');
  assert.deepEqual(carC.signOff.adoptedNodes, ['core']);
  assert.deepEqual(carC.signOff.chambers, ['C3']);
  assert.equal(carC.debt, 0);

  assert.equal(carD.signOff.status, 'pending');
  assert.equal(carD.debt, 3);
  assert.ok(carD.signOff.missing.includes('no-qualifying-evidence'));
  assert.equal(carD.blocks.length, 0);
  // 晚发两条探头全部隔离，门机/设定达到均未替代连续证据。
  assert.equal(report.lateQuarantine.length, 2);
});

test('晚发探头转正后 D 才获得连续浸置；转正前签验仍不成立', async () => {
  const merged = mergeLate(await loadBatch('fixtures2'));
  const admitted = admitLate(merged, merged.lateQuarantine);
  const report = batchReport(admitted, { includeLate: true });
  const carD = report.cars.find((car) => car.car === 'D');
  assert.equal(carD.signOff.status, 'ready');
  assert.deepEqual(carD.signOff.adoptedNodes, ['core', 'shell']);
  assert.equal(carD.debt, 0);
});

test('舱设定达到事件不能代替车体探头：setpoint 不产生任何合格段', async () => {
  const merged = mergeLate(await loadBatch('fixtures2'));
  assert.ok(merged.events.some((event) => event.kind === 'setpoint'));
  const report = batchReport(merged, { includeLate: false });
  const carD = report.cars.find((car) => car.car === 'D');
  assert.equal(carD.blocks.length, 0);
});

test('回环接入第二批 wire：分片重组、重传去重、计划变更落账', async () => {
  const sessions = JSON.parse(await readFile('fixtures2/wire.json', 'utf8'));
  let index = 0;
  const relay = createServer((socket) => {
    const chunks = sessions[index++];
    for (const chunk of chunks) socket.write(Buffer.from(chunk, 'hex'));
    socket.end();
  });
  relay.listen({ host: '127.0.0.1', port: 0 });
  await once(relay, 'listening');
  try {
    const { port } = relay.address();
    const envelopes = await receiveAll(port, 2);
    // 两条流共 9 条，含 2 条跨流重传，去重后 7 条。
    assert.equal(envelopes.length, 7);
    const merged = mergeLate(await loadBatch('fixtures2'));
    const ingested = ingestEnvelopes(merged, envelopes);
    assert.equal(ingested.planLog.length, 1);
    assert.equal(ingested.trials.C.maxTransit, 2); // 计划变更已生效
    // 再次接入同一批信封不会产生重复事件。
    const again = ingestEnvelopes(ingested, envelopes);
    assert.equal(again.events.length, ingested.events.length);
    // late 通道事件保持隔离标记。
    assert.ok(again.events.some((event) => event.late === true && event.node === 'core'));
  } finally {
    relay.close();
    await once(relay, 'close');
  }
});

test('由实到/探头推定当前舱位占用，受理不产生占用', async () => {
  const merged = mergeLate(await loadBatch('fixtures'));
  const occupants = deriveOccupants(merged, 7);
  assert.equal(occupants.C1, 'B');
  assert.equal(occupants.C2, 'A');
  // accepted@5 早于 arrived@6：时刻 5 时 A 尚不在 C2。
  const early = deriveOccupants(merged, 5);
  assert.notEqual(early.C2, 'A');
});
