// 共用冷源的排程：C1/C2 同线容量受限，强行在新舱满速平衡会挤掉另一辆车的连续要求。
// 可选动作：慢档再平衡、晚一点转场（等待）、换到独立线舱、退回安全等待。

function paceOf(data, chamber) {
  return data.alternate?.[chamber]?.pace === 'slow' ? 'slow' : 'full';
}

function needOf(data, chamber, pace) {
  const alternate = data.alternate?.[chamber];
  if (pace === 'slow' && alternate?.need !== undefined) return alternate.need;
  return data.chambers[chamber].need;
}

// 当前在场占用（基于车辆实到/推定在场时间线）。paces 可显式指定舱位档位，缺省取舱配置。
export function currentLoad(data, at, occupants, paces = {}) {
  const load = {};
  for (const [chamber, carId] of Object.entries(occupants)) {
    if (carId === null) continue;
    const pace = paces[chamber] ?? paceOf(data, chamber);
    load[chamber] = { car: carId, line: data.chambers[chamber].line, pace, need: needOf(data, chamber, pace) };
  }
  return load;
}

export function lineTotals(data, load) {
  const totals = {};
  for (const entry of Object.values(load)) {
    totals[entry.line] = (totals[entry.line] ?? 0) + entry.need;
  }
  return totals;
}

// 提议一组舱位安排（chamber -> carId|null），核对每条冷线不超容量，并保证受保护车辆不被挤掉。
export function checkAssignment(data, assignment, protectedCars = [], paces = {}) {
  const load = currentLoad(data, undefined, assignment, paces);
  const totals = lineTotals(data, load);
  const violations = [];
  for (const [line, used] of Object.entries(totals)) {
    if (used > data.limits[line]) {
      violations.push({ line, used, limit: data.limits[line], over: used - data.limits[line] });
    }
  }
  const served = Object.values(load).map((entry) => entry.car);
  const starved = protectedCars.filter((carId) => !served.includes(carId));
  return {
    feasible: violations.length === 0 && starved.length === 0,
    load,
    totals,
    violations,
    starved,
  };
}

// 下一窗排程选项。state: { occupants, protectedCars, pendingMoves: [{car,from,to,readyAt}] }
export function planNextWindow(data, state, at, opts = {}) {
  const maxWait = opts.maxWait ?? Infinity;
  const options = [];
  const occupants = { ...state.occupants };
  const protectedCars = state.protectedCars ?? [];
  // 待转移车辆当前所在舱（转移后要腾空）。
  const mobileFrom = Object.entries(occupants).find(([, carId]) => carId === state.mobileCar)?.[0] ?? null;
  const relocate = (chamber) => {
    const next = { ...occupants };
    if (mobileFrom) next[mobileFrom] = null;
    next[chamber] = state.mobileCar;
    return next;
  };

  // 选项一：本舱慢档再平衡（仅配置了 slow 的舱可用），让出冷量给同线另一辆车。
  for (const [chamber, carId] of Object.entries(occupants)) {
    if (carId === null || paceOf(data, chamber) !== 'slow') continue;
    const check = checkAssignment(data, occupants, protectedCars);
    const settle = data.alternate?.[chamber]?.settle ?? 0;
    const slowNeed = needOf(data, chamber, 'slow');
    options.push({
      kind: 'rebalance-slow',
      chamber,
      car: carId,
      settle,
      effectiveAt: at + settle,
      ...withSlowLoad(check, data, chamber, carId, slowNeed),
      note: settle ? `慢档需 ${settle} 个时间单位再平衡，期间不积浸置` : '慢档即时生效',
    });
  }

  // 选项二：晚一点转场——等当前同线占用者完成或离开，再按满速进入目标舱（校验等待后的占用）。
  for (const move of state.pendingMoves ?? []) {
    const wait = move.readyAt - at;
    const afterWait = { ...occupants, [move.from]: occupants[move.from] === move.car ? null : occupants[move.from], [move.to]: move.car };
    const check = checkAssignment(data, afterWait, protectedCars);
    options.push({
      kind: 'defer-transfer',
      car: move.car,
      from: move.from,
      to: move.to,
      wait,
      readyAt: move.readyAt,
      withinTolerance: wait <= maxWait,
      ...check,
      feasible: check.feasible && wait <= maxWait,
      note: `等待 ${wait} 个时间单位后转场至 ${move.to}，按满速 ${needOf(data, move.to, 'full')} 占用`,
    });
  }

  // 选项三：换到独立线/有余量舱（腾空原舱，不与原线争冷量），新舱先过 settle 再积浸置。
  for (const [chamber, meta] of Object.entries(data.chambers)) {
    if (occupants[chamber] !== null && occupants[chamber] !== undefined) continue;
    const settle = data.alternate?.[chamber]?.settle ?? 0;
    const check = checkAssignment(data, relocate(chamber), protectedCars);
    options.push({
      kind: 'switch-chamber',
      chamber,
      car: state.mobileCar,
      line: meta.line,
      settle,
      effectiveAt: at + settle,
      ...check,
      note: settle ? `新舱 ${chamber} 需 ${settle} 个时间单位 settle` : `新舱 ${chamber} 可立即受理`,
    });
  }

  // 选项四：恢复安全等待——撤回待转移动，停在原舱/等待位，保住已可兑现工况。
  const holdLoad = currentLoad(data, at, occupants);
  options.push({
    kind: 'safe-hold',
    feasible: true,
    load: holdLoad,
    totals: lineTotals(data, holdLoad),
    violations: [],
    starved: [],
    note: '不新增冷量占用，已成立工况保留，等待下一可用窗',
  });

  return rank(options);
}

// 慢档选项：用 slow 占用重算冷线总量与违例，但保留受保护车辆检查。
function withSlowLoad(check, data, chamber, carId, slowNeed) {
  const load = Object.fromEntries(
    Object.entries(check.load).map(([name, entry]) => [
      name,
      name === chamber ? { ...entry, pace: 'slow', need: slowNeed } : entry,
    ])
  );
  const totals = lineTotals(data, load);
  const violations = [];
  for (const [line, used] of Object.entries(totals)) {
    if (used > data.limits[line]) violations.push({ line, used, limit: data.limits[line], over: used - data.limits[line] });
  }
  return { load, totals, violations, starved: check.starved, feasible: violations.length === 0 && check.starved.length === 0 };
}

function rank(options) {
  const weight = { 'rebalance-slow': 0, 'defer-transfer': 1, 'switch-chamber': 2, 'safe-hold': 3 };
  return options
    .map((option, index) => ({ ...option, optionIndex: index }))
    .sort((a, b) => Number(b.feasible) - Number(a.feasible) || weight[a.kind] - weight[b.kind]);
}
