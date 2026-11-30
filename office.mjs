// 试验员台面：接入下一批合成车辆，合并补传与计划变更，逐车回答欠账、下一窗与签验。
import { readInput } from './input.mjs';
import { envelopeKey } from './wire.mjs';
import { evaluateSoak } from './soak.mjs';
import { buildPresence } from './model.mjs';

// 读取一个批次目录并核对原件清单（复用 input.mjs 的 SHA-256 纪律）。
export async function loadBatch(folder) {
  const input = await readInput(folder);
  const data = structuredClone(input.records);
  data.events = data.events.map((event, index) => ({ ...event, id: `${data.batchId ?? folder}:base:${index}`, late: false }));
  return data;
}

// 合并 records.later：门机类记录进入权威时间线并参与对账；探头晚发标记 late（默认隔离视角）。
export function mergeLate(data) {
  const merged = structuredClone(data);
  const extra = (data.later ?? []).map((event, index) => ({
    ...event,
    id: `${data.batchId ?? 'batch'}:late:${index}`,
    late: event.kind === 'temp',
  }));
  merged.events = [...merged.events, ...extra].sort((a, b) => {
    const ta = eventTime(a);
    const tb = eventTime(b);
    return ta - tb || a.id.localeCompare(b.id);
  });
  merged.lateQuarantine = extra.filter((event) => event.late).map((event) => event.id);
  merged.doorReconciled = extra.filter((event) => event.kind === 'door').map((event) => event.id);
  delete merged.later;
  return merged;
}

function eventTime(event) {
  if (event.at !== undefined) return event.at;
  return event.span ? event.span[0] : Number.POSITIVE_INFINITY;
}

// 接入 TCP 信封流：按内容去重；channel=plans 的计划变更改写入 trials/chambers，事件类进事件流。
export function ingestEnvelopes(data, envelopes) {
  const next = structuredClone(data);
  next.events ??= [];
  next.planLog ??= [];
  // 已入库事件的内容指纹（不含内部 id/late 标记），用于识别同形重传与跨来源重复。
  const fingerprintOf = (record) =>
    JSON.stringify(
      Object.fromEntries(Object.entries(record).filter(([key]) => !['id', 'late', 'connection'].includes(key)))
    );
  const knownIds = new Set(next.events.map((event) => event.id));
  const knownFingerprints = new Set(next.events.map((event) => fingerprintOf(event)));
  for (const envelope of envelopes) {
    const key = envelopeKey(envelope);
    if (knownIds.has(key)) continue;
    const record = envelope.record;
    if (envelope.channel === 'plans' || record.kind === 'plan') {
      if (next.planLog.some((entry) => entry.key === key)) continue;
      applyPlan(next, record);
      next.planLog.push({ session: envelope.session, record, key });
      continue;
    }
    const fingerprint = fingerprintOf(record);
    if (knownFingerprints.has(fingerprint)) continue; // 同形实到/门机/探头不重复入库
    knownFingerprints.add(fingerprint);
    knownIds.add(key);
    next.events.push({
      ...record,
      id: key,
      late: Boolean(record.late) || envelope.channel === 'late',
      connection: envelope.connection,
    });
  }
  return next;
}

// 计划变更：改车型规程或舱位/冷量参数；变更只对之后的核算有效（保留 planLog 可追溯）。
function applyPlan(data, record) {
  if (record.trial && data.trials[record.trial]) {
    Object.assign(data.trials[record.trial], record.patch ?? {});
  }
  if (record.chamber && data.chambers[record.chamber]) {
    Object.assign(data.chambers[record.chamber], record.patch ?? {});
  }
  if (record.limit) {
    for (const [line, value] of Object.entries(record.limit)) data.limits[line] = value;
  }
}

// 由各车在场时间线反推当前舱位占用（同一时刻一辆车只在一个舱）。
export function deriveOccupants(data, at) {
  const occupants = Object.fromEntries(Object.keys(data.chambers).map((chamber) => [chamber, null]));
  for (const carId of Object.keys(data.trials)) {
    const presence = buildPresence(carId, data.events);
    const chamber = presence.chamberAt(at);
    if (chamber && occupants[chamber] === null) occupants[chamber] = carId;
  }
  return occupants;
}

// 逐车报告：欠哪部分浸置、下一窗能否继续、签验采用的部位与转场证据。
export function batchReport(data, opts = {}) {
  const includeLate = opts.includeLate ?? false;
  const asOf = opts.asOf;
  const report = {
    batchId: data.batchId ?? null,
    asOf: asOf ?? null,
    lateQuarantine: data.lateQuarantine ?? [],
    doorReconciled: data.doorReconciled ?? [],
    cars: [],
  };
  for (const carId of Object.keys(data.trials)) {
    const evaluation = evaluateSoak(data, carId, { asOf, includeLate });
    report.cars.push(summarize(carId, evaluation));
  }
  return report;
}

function summarize(carId, evaluation) {
  return {
    car: carId,
    heldRequired: evaluation.heldRequired,
    debt: evaluation.debt,
    bankedConditions: evaluation.bankedConditions,
    blocks: evaluation.blocks.map((block) => ({
      index: block.index,
      span: block.span,
      length: block.length,
      confirmed: block.confirmed,
      chambers: block.chambers,
      segments: block.segments.map((segment) => ({
        chamber: segment.chamber,
        span: segment.span,
        length: segment.length,
        status: segment.status,
        coveringNodes: segment.coveringNodes,
        missingNodes: segment.missingNodes,
      })),
    })),
    breaks: evaluation.breaks.map((item) => ({
      span: item.span,
      gap: item.gap,
      transfer: item.transfer,
      bridgeable: item.bridgeable,
      reason: item.reason,
      inheritedBounds: item.inheritedBounds,
    })),
    nextWindow: evaluation.nextWindow,
    signOff: evaluation.signOff,
  };
}

// 仅把晚发隔离区里指定的探头转正（门机对账由 mergeLate 已处理）。
export function admitLate(data, ids) {
  const allow = new Set(ids);
  const next = structuredClone(data);
  next.events = next.events.map((event) => (allow.has(event.id) ? { ...event, late: false } : event));
  next.lateQuarantine = (next.lateQuarantine ?? []).filter((id) => !allow.has(id));
  return next;
}
