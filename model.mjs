// 领域基础件：半开区间 [start,end) 运算、闭区间温度判定、门机时间线、车辆在场时间线。
// 约定见 README：span 半开，温度 range 闭区间；arrived 是实到，accepted 只收件。

export const INFINITY_END = Number.POSITIVE_INFINITY;

export function lengthOf([start, end]) {
  return Math.max(0, end - start);
}

// 两个半开区间的交集，无交集返回 null。
export function intersect(a, b) {
  const start = Math.max(a[0], b[0]);
  const end = Math.min(a[1], b[1]);
  return end > start ? [start, end] : null;
}

// 从 a 中扣除 b，返回剩余区间列表（0..2 段）。
export function subtract(a, b) {
  const cut = intersect(a, b);
  if (!cut) return [[a[0], a[1]]];
  const out = [];
  if (a[0] < cut[0]) out.push([a[0], cut[0]]);
  if (cut[1] < a[1]) out.push([cut[1], a[1]]);
  return out;
}
// 合并相接或重叠的半开区间（[1,4)+[4,7) 无缺口，视为连续）。
export function merge(spans) {
  const sorted = spans
    .filter(Boolean)
    .map(([start, end]) => [start, end])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out = [];
  for (const span of sorted) {
    const last = out[out.length - 1];
    if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1]);
    else out.push([span[0], span[1]]);
  }
  return out;
}

// 对一段候选区间依次扣除若干开口区间。
export function clipAgainst(span, blockers) {
  let pieces = [[span[0], span[1]]];
  for (const blocker of blockers) {
    pieces = pieces.flatMap((piece) => subtract(piece, blocker)).filter((piece) => piece[1] > piece[0]);
  }
  return merge(pieces);
}

// 温度包络（闭区间）整体落入目标闭区间才算合格；单点越界即整段不合格。
export function envelopeInRange(value, target) {
  return value[0] >= target[0] && value[1] <= target[1];
}

// 门机时间线。初始视为关闭；open/closed 配对，未闭合的 open 形成“状态未确认”尾巴。
export function buildDoorTimeline(events) {
  const openSince = new Map();
  const openIntervals = new Map();
  for (const event of [...events].sort((a, b) => a.at - b.at)) {
    if (event.kind !== 'door') continue;
    const list = openIntervals.get(event.device) ?? [];
    if (event.state === 'open') {
      if (!openSince.has(event.device)) openSince.set(event.device, event.at);
    } else if (event.state === 'closed') {
      const since = openSince.get(event.device);
      if (since !== undefined) {
        list.push([since, event.at]);
        openSince.delete(event.device);
      }
    }
    openIntervals.set(event.device, list);
  }
  // 仍敞开的门：已知起点、终点未知，保留无穷终点表示待确认。
  for (const [chamber, at] of openSince) {
    openIntervals.get(chamber).push([at, INFINITY_END]);
  }
  return {
    openIntervals,
    // 该舱与 span 相交的开门段（含无穷终点的段意味着门机记录尚未闭合）。
    blockers(chamber, span) {
      return (openIntervals.get(chamber) ?? []).filter((openSpan) => intersect(openSpan, span));
    },
  };
}

// 车辆在场时间线：arrived 实到事件界定在场区间；首舱无 arrived 时，以该车最早车上探头实读推定。
// accepted 只是受理，永远不建立在场。
export function buildPresence(carId, events) {
  const arrivals = events
    .filter((e) => e.kind === 'arrived' && e.device === carId)
    .sort((a, b) => a.at - b.at);
  const probeFirst = new Map();
  for (const event of events) {
    if (event.kind === 'temp' && event.device === carId) {
      const known = probeFirst.get(event.chamber);
      if (known === undefined || event.span[0] < known) probeFirst.set(event.chamber, event.span[0]);
    }
  }
  const intervals = [];
  for (let i = 0; i < arrivals.length; i += 1) {
    const arrival = arrivals[i];
    const end = i + 1 < arrivals.length ? arrivals[i + 1].at : INFINITY_END;
    intervals.push({ chamber: arrival.chamber, span: [arrival.at, end], arrived: true });
  }
  // 首个实到之前的舱（转出场）：用探头实读推定在场，止于第一次实到。
  const firstArrival = arrivals[0];
  for (const [chamber, start] of probeFirst) {
    if (firstArrival && chamber === firstArrival.chamber) continue;
    if (intervals.some((item) => item.chamber === chamber)) continue;
    intervals.push({
      chamber,
      span: [start, firstArrival ? firstArrival.at : INFINITY_END],
      arrived: false,
    });
  }
  intervals.sort((a, b) => a.span[0] - b.span[0]);
  return {
    intervals,
    chamberAt(at) {
      const hit = intervals.find((item) => at >= item.span[0] && at < item.span[1]);
      return hit ? hit.chamber : null;
    },
    // 探头记录所属舱与当时在场舱不一致的部分不得计入。
    clipToPresence(chamber, span) {
      const host = intervals.find((item) => item.chamber === chamber);
      return host ? intersect(host.span, span) : null;
    },
  };
}
