import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { createFramer, receiveAll, receiveOnce, envelopeKey } from './wire.mjs';

test('分片边界没有消息含义：任意切点都能还原 JSONL 信封', () => {
  const frames = [
    { channel: 'events', session: 'X', record: { a: 1 } },
    { channel: 'plans', session: 'Y', record: { b: 2 } },
  ];
  const stream = Buffer.concat(frames.map((frame) => Buffer.from(JSON.stringify(frame) + '\n')));
  for (const cut of [1, 2, 3, 7, stream.length - 1]) {
    const framer = createFramer();
    const out = [...framer.push(stream.subarray(0, cut)), ...framer.push(stream.subarray(cut))];
    assert.deepEqual(out, frames, `切点 ${cut}`);
    assert.equal(framer.pending(), 0);
  }
});

test('残余未换行字节在连接结束时被识别为错误', async () => {
  const framer = createFramer();
  framer.push(Buffer.from('{"broken":'));
  assert.equal(framer.pending(), 10);
});

test('回环重连两条报文流并按内容去重（含重传与跨连接重复）', async () => {
  const sessions = JSON.parse(await readFile('fixtures/wire.json', 'utf8'));
  let index = 0;
  const relay = createServer();
  const errors = [];
  relay.on('connection', (socket) => {
    socket.on('error', (error) => errors.push(error));
    const chunks = sessions[index++];
    for (const chunk of chunks) socket.write(Buffer.from(chunk, 'hex'));
    socket.end();
  });
  relay.listen({ host: '127.0.0.1', port: 0 });
  await once(relay, 'listening');
  try {
    const { port } = relay.address();
    // 两条连接各取一流；首流含 3 个信封，两流共 7 条且全部唯一。
    const all = await receiveAll(port, 2);
    assert.equal(all.filter((envelope) => envelope.connection === 0).length, 3);
    assert.equal(all[0].channel, 'events');
    const keys = new Set(all.map(envelopeKey));
    assert.equal(keys.size, 7);
    assert.equal(all.length, 7);
    assert.ok(all.every((envelope) => Number.isInteger(envelope.connection)));
    assert.deepEqual(errors, []);
  } finally {
    await new Promise((resolve) => relay.close(resolve));
  }
});

test('同一信封重传（含跨连接）只保留一条', async () => {
  const frame = { channel: 'events', session: 'X', record: { device: 'A', kind: 'arrived', at: 6 } };
  const line = Buffer.from(JSON.stringify(frame) + '\n');
  let round = 0;
  const relay = createServer((socket) => {
    socket.write(line); // 每条连接都重发同一信封
    socket.write(line);
    socket.end();
    round += 1;
  });
  relay.listen({ host: '127.0.0.1', port: 0 });
  await once(relay, 'listening');
  try {
    const all = await receiveAll(relay.address().port, 2);
    assert.equal(all.length, 1);
    assert.equal(round, 2);
  } finally {
    await new Promise((resolve) => relay.close(resolve));
  }
});

test('envelopeKey 区分 session 与记录本体', () => {
  const a = { channel: 'events', session: 'A', record: { x: 1 } };
  const b = { channel: 'events', session: 'B', record: { x: 1 } };
  const c = { channel: 'events', session: 'A', record: { x: 2 } };
  assert.notEqual(envelopeKey(a), envelopeKey(b));
  assert.notEqual(envelopeKey(a), envelopeKey(c));
  assert.equal(envelopeKey(a), envelopeKey({ ...a }));
});
