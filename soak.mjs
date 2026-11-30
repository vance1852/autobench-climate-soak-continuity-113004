// 浸置连续性核算：探头实读 × 在场 × 门机 → 合格区间 → 连续段 → 中断判定 → 签验包。
// 关键纪律：舱设定达到、accepted 受理、探头晚发都不能替代连续证据。
import {
  INFINITY_END,
  buildDoorTimeline,
  buildPresence,
  clipAgainst,
  envelopeInRange,
  intersect,
  lengthOf,
  merge,
} from './model.mjs';

// 单车在 asOf 时刻的完整核算。opts.includeLate=false 时晚发探头不参与（隔离视角）。
export function evaluateSoak(data, carId, opts = {}) {
  const asOf = opts.asOf ?? INFINITY_END;
  const includeLate = opts.includeLate ?? true;
  const trial = data.trials[carId];
  if (!trial) throw new Error('未知试验车型 ' + carId);

  const carEvents = data.events.filter((event) => event.device === carId);
  const doors = buildDoorTimeline(data.events);
  const presence = buildPresence(carId, carEvents);
  const horizon = [Number.NEGATIVE_INFINITY, asOf];
  const isHanging = (blocker) => !Number.isFinite(blocker[1]);

  // 逐节点合格区间：温度包络达标、与在场舱一致、落在核算时刻之内。
  // 已闭合门机开口内的实读仍算确认证据（开门事件本身另作中断）；未闭合门内部分为待确认。
  const perNode = trial.nodes.map((node) => {
    const confirmed = [];
    const tentative = [];
    for (const event of carEvents) {
      if (event.kind !== 'temp' || event.node !== node) continue;
      if (event.late && !includeLate) continue;
      if (!envelopeInRange(event.value, trial.target)) continue;
      const hosted = presence.clipToPresence(event.chamber, event.span);
      if (!hosted) continue;
      const span = intersect(hosted, horizon);
      if (!span) continue;
      const blockers = doors.blockers(event.chamber, span);
      const hanging = blockers.filter(isHanging);
      // 闭合门不抹掉实读证据；未闭合门内的部分不能计确认，只能进待确认。
      confirmed.push(...clipAgainst(span, hanging.map(([start]) => [start, asOf])));
      for (const blocker of hanging) {
        const hit = intersect(span, [blocker[0], asOf]);
        if (hit) tentative.push(hit);
      }
    }
    return { node, confirmed: merge(confirmed), tentative: merge(tentative) };
  });

  // 多节点共同合格：各节点确认区间两两求交，保证车内每个规定部位都到温。
  const intersectAll = (lists) => {
    if (lists.some((spans) => spans.length === 0)) return [];
    return lists.reduce(
      (acc, spans) => acc.flatMap((a) => spans.map((b) => intersect(a, b)).filter(Boolean))
    );
  };
  const common = merge(intersectAll(perNode.map((item) => item.confirmed)));
  // 待确认段：未闭合门内只要有任一节点实读即保留，缺的节点在段上标注 missingNodes。
  const commonTentative = merge(perNode.flatMap((item) => item.tentative));

  const segments = [];
  for (const span of common) {
    const chamber = presence.chamberAt(span[0]);
    // 闭合门机开口在段上标记为中断点，但不抹掉两侧实读；未闭合门截到 asOf 后剔除。
    const hangingHere = doors
      .blockers(chamber, span)
      .filter(isHanging)
      .map(([start]) => [start, asOf]);
    for (const part of clipAgainst(span, hangingHere)) {
      segments.push(makeSegment(chamber, part, 'confirmed', trial, carEvents, doors, presence, asOf));
    }
  }
  for (const span of commonTentative) {
    const chamber = presence.chamberAt(span[0]);
    segments.push(makeSegment(chamber, span, 'tentative', trial, carEvents, doors, presence, asOf));
  }
  segments.sort((a, b) => a.span[0] - b.span[0] || a.status.localeCompare(b.status));

  const breaks = buildBreaks(segments, carEvents, trial, doors, presence, asOf);
  const blocks = buildBlocks(segments, breaks);
  return assemble(trial, carId, segments, breaks, blocks, presence, asOf);
}

function makeSegment(chamber, span, status, trial, carEvents, doors, presence, asOf) {
  const finite = [span[0], Math.min(span[1], asOf)];
  const coveringNodes = [
    ...new Set(
      carEvents
        .filter(
          (event) =>
            event.kind === 'temp' &&
            event.chamber === chamber &&
            intersect(event.span, finite) &&
            envelopeInRange(event.value, trial.target)
        )
        .map((event) => event.node)
    ),
  ];
  return {
    chamber,
    span: finite,
    length: lengthOf(finite),
    status,
    open: Number.isFinite(asOf) && finite[1] >= asOf,
    coveringNodes,
    missingNodes: trial.nodes.filter((node) => !coveringNodes.includes(node)),
    doorOpen: doors
      .blockers(chamber, finite)
      .map(([start, end]) => [start, Number.isFinite(end) ? end : null]),
    evidenceEvents: carEvents
      .filter(
        (event) =>
          event.kind === 'temp' &&
          event.chamber === chamber &&
          intersect(event.span, finite) &&
          envelopeInRange(event.value, trial.target)
      )
      .map((event) => event.id ?? null),
    rejectedEvents: carEvents
      .filter(
        (event) =>
          event.kind === 'temp' &&
          event.chamber === chamber &&
          intersect(event.span, finite) &&
          !envelopeInRange(event.value, trial.target)
      )
      .map((event) => ({ id: event.id ?? null, node: event.node, value: event.value })),
    presenceArrived: presence.intervals.find((item) => item.chamber === chamber)?.arrived ?? null,
  };
}

// 中断有两类：段间缺口（含换舱转运）与门机开口。门闭合后实读仍在，但浸置连续性被开门切断。
function buildBreaks(segments, carEvents, trial, doors, presence, asOf) {
  const breaks = [];
  const pushGap = (left, right) => {
    const gapSpan = [left.span[1], right.span[0]];
    const gap = lengthOf(gapSpan);
    if (gap <= 0 && left.chamber === right.chamber) return;
    const transfer = left.chamber !== right.chamber;
    // 转场中只认车上探头实读：缺口全程须有车上温度记录覆盖。
    const transitCoverage = merge(
      carEvents
        .filter((event) => event.kind === 'temp' && intersect(event.span, gapSpan))
        .map((event) => intersect(event.span, gapSpan))
        .filter(Boolean)
    );
    const covered = transitCoverage.reduce((sum, span) => sum + lengthOf(intersect(span, gapSpan)), 0);
    const transitEvidence = {
      span: gapSpan,
      gap,
      transfer,
      probeCoverage: transitCoverage,
      covered,
      complete: covered >= gap - 1e-9,
    };
    const withinTolerance = gap <= trial.maxTransit;
    const bridgeable = withinTolerance && (!transfer || transitEvidence.complete);
    breaks.push({
      after: left.span,
      before: right.span,
      ...transitEvidence,
      maxTransit: trial.maxTransit,
      bridgeable,
      resetsAccumulation: !bridgeable,
      reason: !withinTolerance
        ? 'gap-exceeds-max-transit'
        : transfer && !transitEvidence.complete
          ? 'transfer-without-onboard-evidence'
          : 'bridgeable',
      inheritedBounds: bridgeable
        ? {
            target: trial.target,
            outgoing: boundaryEnvelope(carEvents, trial.nodes, left.span[1], 'before'),
            incoming: boundaryEnvelope(carEvents, trial.nodes, right.span[0], 'after'),
          }
        : null,
    });
  };

  // 段间缺口（相邻段，含跨舱）。
  for (let i = 0; i + 1 < segments.length; i += 1) {
    pushGap(segments[i], segments[i + 1]);
  }

  // 门机开口：落在任意确认段时间范围内的开门都构成中断（同舱缺口，按 maxTransit 判定）。
  const doorSpans = [...doors.openIntervals.values()].flat().filter(([start, end]) =>
    segments.some((segment) => intersect(segment.span, [start, Number.isFinite(end) ? end : asOf]))
  );
  for (const [start, rawEnd] of doorSpans) {
    const end = Number.isFinite(rawEnd) ? rawEnd : asOf;
    const gapSpan = [start, end];
    const gap = lengthOf(gapSpan);
    const bridgeable = gap <= trial.maxTransit;
    breaks.push({
      after: [start, start],
      before: [end, end],
      span: gapSpan,
      gap,
      transfer: false,
      probeCoverage: [],
      covered: 0,
      complete: false,
      maxTransit: trial.maxTransit,
      bridgeable,
      resetsAccumulation: !bridgeable,
      reason: Number.isFinite(rawEnd)
        ? bridgeable
          ? 'door-open-bridgeable'
          : 'door-open-too-long'
        : 'door-still-open',
      inheritedBounds: bridgeable
        ? {
            target: trial.target,
            outgoing: boundaryEnvelope(carEvents, trial.nodes, start, 'before'),
            incoming: boundaryEnvelope(carEvents, trial.nodes, end, 'after'),
          }
        : null,
    });
  }
  breaks.sort((a, b) => a.span[0] - b.span[0] || a.span[1] - b.span[1]);
  return breaks;
}

function boundaryEnvelope(carEvents, nodes, at, direction) {
  const out = {};
  for (const node of nodes) {
    const candidates = carEvents
      .filter((event) => event.kind === 'temp' && event.node === node)
      .filter((event) => (direction === 'before' ? event.span[1] <= at : event.span[0] >= at))
      .sort((a, b) => (direction === 'before' ? b.span[1] - a.span[1] : a.span[0] - b.span[0]));
    const event = candidates[0];
    if (event) out[node] = { value: event.value, span: event.span, chamber: event.chamber, id: event.id ?? null };
  }
  return out;
}

function findGapBreak(breaks, left, right) {
  return breaks.find(
    (item) =>
      item.reason !== 'door-open-bridgeable' &&
      item.reason !== 'door-open-too-long' &&
      item.reason !== 'door-still-open' &&
      item.after[0] === left.span[0] &&
      item.before[1] === right.span[1]
  );
}

// 任一中切断点落在两个段之间，就阻断块延续。
function resetBetween(breaks, left, right) {
  return breaks.find(
    (item) =>
      item.resetsAccumulation &&
      item.span[0] >= left.span[1] &&
      item.span[1] <= right.span[0]
  );
}

function buildBlocks(segments, breaks) {
  const blocks = [];
  let current = null;
  for (const segment of segments) {
    if (!current) {
      current = { index: 0, segments: [segment], confirmed: segment.status === 'confirmed', chambers: [segment.chamber] };
      blocks.push(current);
      continue;
    }
    const previous = current.segments[current.segments.length - 1];
    const gapBreak = findGapBreak(breaks, previous, segment);
    const doorReset = resetBetween(breaks, previous, segment);
    if (gapBreak && gapBreak.bridgeable && !doorReset) {
      current.segments.push(segment);
      current.confirmed &&= segment.status === 'confirmed';
      if (!current.chambers.includes(segment.chamber)) current.chambers.push(segment.chamber);
    } else {
      current = {
        index: blocks.length,
        segments: [segment],
        confirmed: segment.status === 'confirmed',
        chambers: [segment.chamber],
      };
      blocks.push(current);
    }
  }
  for (const block of blocks) {
    block.length = block.segments.reduce((sum, segment) => sum + segment.length, 0);
    block.span = [block.segments[0].span[0], block.segments[block.segments.length - 1].span[1]];
  }
  return blocks;
}

function confirmedLength(block) {
  return block.segments
    .filter((segment) => segment.status === 'confirmed')
    .reduce((sum, segment) => sum + segment.length, 0);
}

function assemble(trial, carId, segments, breaks, blocks, presence, asOf) {
  const banked = blocks
    .filter((block) => block.confirmed && block.length >= trial.held)
    .map((block) => ({ block: block.index, length: block.length, span: block.span }));
  const signableBlock = blocks.find((block) => block.confirmed && confirmedLength(block) >= trial.held);
  const active = blocks.find((block) => block !== signableBlock) ?? null;
  const debt = signableBlock
    ? 0
    : Math.max(0, trial.held - (active ? (active.confirmed ? active.length : confirmedLength(active)) : 0));

  const lastSegment = segments[segments.length - 1] ?? null;
  const reachesHorizon = (segment) => Number.isFinite(asOf) && segment.span[1] >= asOf;
  const nextWindow = lastSegment
    ? {
        canContinue: reachesHorizon(lastSegment) && lastSegment.status === 'confirmed',
        chamber: lastSegment.chamber,
        from: Number.isFinite(asOf) ? asOf : lastSegment.span[1],
        reason: !reachesHorizon(lastSegment)
          ? 'current-evidence-ended'
          : lastSegment.status !== 'confirmed'
            ? 'door-state-unconfirmed'
            : 'continuing',
      }
    : { canContinue: false, chamber: null, from: null, reason: 'no-evidence' };

  return {
    car: carId,
    trial,
    presence: presence.intervals,
    segments,
    breaks,
    blocks,
    bankedConditions: banked,
    debt,
    heldRequired: trial.held,
    nextWindow,
    signOff: buildSignOff(trial, carId, signableBlock, breaks, segments, trial),
  };
}

function pendingReasons(breaks, segments, trial) {
  const missing = [];
  if (!segments.length) missing.push('no-qualifying-evidence');
  if (segments.some((segment) => segment.status === 'tentative')) missing.push('unconfirmed-door-or-late-evidence');
  if (!segments.some((segment) => segment.status === 'confirmed')) missing.push('no-confirmed-continuous-evidence');
  for (const segment of segments) {
    if (segment.missingNodes?.length) {
      missing.push(`nodes-not-covered@[${segment.span.join(',')}):${segment.missingNodes.join('+')}`);
    }
  }
  for (const item of breaks.filter((breakItem) => breakItem.resetsAccumulation)) {
    missing.push(`accumulation-reset@${item.after[1]}-${item.reason}`);
  }
  const longest = segments
    .filter((segment) => segment.status === 'confirmed')
    .reduce((max, segment) => Math.max(max, segment.length), 0);
  if (longest < trial.held) missing.push(`continuous-held-length-short:${longest}<${trial.held}`);
  return missing;
}

// 一次签验：采用的部位（全部规定节点）与转场证据；证据不足时逐项列出缺口。
function buildSignOff(trial, carId, signableBlock, breaks, segments, heldTrial) {
  const packageBase = {
    car: carId,
    nodes: trial.nodes,
    target: trial.target,
    held: trial.held,
  };
  if (signableBlock) {
    const blockBreaks = breaks.filter(
      (item) => item.after[0] >= signableBlock.span[0] && item.before[1] <= signableBlock.span[1]
    );
    return {
      ...packageBase,
      status: 'ready',
      block: signableBlock.index,
      span: signableBlock.span,
      chambers: signableBlock.chambers,
      adoptedNodes: trial.nodes,
      transitEvidence: blockBreaks.map((item) => ({
        span: item.span,
        transfer: item.transfer,
        complete: item.complete,
        bridgeable: item.bridgeable,
        inheritedBounds: item.inheritedBounds,
      })),
      evidenceEvents: [
        ...new Set(signableBlock.segments.flatMap((segment) => segment.evidenceEvents).filter((id) => id !== null)),
      ],
    };
  }
  const missing = pendingReasons(breaks, segments, heldTrial);
  return { ...packageBase, status: 'pending', missing };
}
