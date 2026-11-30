// 回环/本地 TCP 接入：分片边界没有消息含义，按换行还原 JSONL 信封。
// 信封结构：{ channel, session, record }。同一 TCP 流可能重连重传，按内容去重。
import { connect } from 'node:net';

// 增量分帧器：喂入 Buffer，吐出完整 JSON 信封；尾部不完整字节留到下一次。
export function createFramer() {
  let buffer = Buffer.alloc(0);
  return {
    push(chunk) {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      const frames = [];
      let newline;
      while ((newline = buffer.indexOf(0x0a)) !== -1) {
        const line = buffer.subarray(0, newline);
        buffer = buffer.subarray(newline + 1);
        if (!line.length) continue;
        frames.push(JSON.parse(line.toString('utf8')));
      }
      return frames;
    },
    pending() {
      return buffer.length;
    },
  };
}

// 取一条连接的全部信封（服务端会 end，故 for-await 结束即完成）。
export async function receiveOnce(port, host = '127.0.0.1', connectTimeoutMs = 5000) {
  const framer = createFramer();
  const frames = [];
  const socket = connect({ host, port });
  socket.setTimeout(connectTimeoutMs);
  socket.on('timeout', () => socket.destroy(new Error('回环连接超时无数据')));
  for await (const chunk of socket) frames.push(...framer.push(chunk));
  if (framer.pending()) throw new Error('连接结束时仍有未以换行收尾的残余字节');
  return frames;
}

// 重连若干次，返回去重后的信封流与每条的来源连接序号。
export async function receiveAll(port, connections, host = '127.0.0.1') {
  const seen = new Set();
  const envelopes = [];
  for (let connection = 0; connection < connections; connection += 1) {
    for (const envelope of await receiveOnce(port, host)) {
      const key = envelopeKey(envelope);
      if (seen.has(key)) continue;
      seen.add(key);
      envelopes.push({ ...envelope, connection });
    }
  }
  return envelopes;
}

// 内容键：来源局部键 session + 记录本体，重复补传不会产生第二条业务记录。
export function envelopeKey({ channel, session, record }) {
  return `${channel}|${session}|${JSON.stringify(record)}`;
}
