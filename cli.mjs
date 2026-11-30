#!/usr/bin/env node
// 本地试验台面 CLI：全部数据为合成数据，仅操作本地目录与回环地址。
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import { loadBatch, mergeLate, ingestEnvelopes, deriveOccupants, batchReport, admitLate } from './office.mjs';
import { receiveAll } from './wire.mjs';
import { planNextWindow } from './schedule.mjs';

async function main() {
  const [command, folder = 'fixtures', ...flags] = process.argv.slice(2);
  const options = parseFlags(flags);
  const base = await loadBatch(folder);
  const merged = mergeLate(base);

  switch (command) {
    case 'report': {
      const includeLate = options['admit-late'] === true;
      const data = includeLate ? admitLate(merged, merged.lateQuarantine) : merged;
      const report = batchReport(data, { asOf: options.at, includeLate });
      printReport(report);
      return;
    }
    case 'wire': {
      if (!options.port) throw new Error('用法：wire <目录> --port <回环端口> [--connections N]');
      const envelopes = await receiveAll(options.port, options.connections ?? 2);
      const data = ingestEnvelopes(merged, envelopes);
      printReport(batchReport(data, { asOf: options.at, includeLate: false }));
      return;
    }    case 'schedule': {
      const at = options.at ?? currentHorizon(merged);
      const occupants = deriveOccupants(merged, at);
      const state = {
        occupants,
        protectedCars: options.protect ? options.protect.split(',') : [],
        mobileCar: options.car,
        pendingMoves: options.move
          ? options.move.split(';').map((text) => {
              const [car, from, to, readyAt] = text.split(':');
              return { car, from, to, readyAt: Number(readyAt) };
            })
          : [],
      };
      const plan = planNextWindow(merged, state, at, { maxWait: options.maxWait });
      console.log(JSON.stringify({ at, occupants, options: plan }, null, 2));
      return;
    }
    default:
      console.log([
        '用法：node cli.mjs <report|wire|schedule> [批次目录] [选项]',
        '  report     逐车浸置欠账、下一窗、签验包（默认隔离晚发探头）',
        '    --at N             只核算到时刻 N（模拟当班时点）',
        '    --admit-late       允许隔离区晚发探头转正后再核算',
        '  wire       从回环 TCP 接收分片信封并重连去重',
        '    --port P [--connections N]',
        '  schedule   下一窗冷线排程选项',
        '    --at N --car 车辆 [--protect A,B] [--move A:C1:C2:12] [--maxWait N]',
      ].join('\n'));
  }
}

function parseFlags(flags) {
  const out = {};
  for (let i = 0; i < flags.length; i += 1) {
    const token = flags[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = flags[i + 1];
      if (next === undefined || next.startsWith('--')) out[key] = true;
      else {
        out[key] = coerce(next);
        i += 1;
      }
    }
  }
  return out;
}

function coerce(value) {
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(value)) return Number(value);
  return value;
}

function currentHorizon(data) {
  return data.events.reduce((max, event) => Math.max(max, event.at ?? event.span?.[1] ?? 0), 0);
}

function printReport(report) {
  console.log(JSON.stringify(report, null, 2));
  console.log('— 中文摘要 —');
  for (const car of report.cars) {
    const sign = car.signOff.status === 'ready'
      ? `可签验（采用部位 ${car.signOff.adoptedNodes.join('、')}，舱 ${car.signOff.chambers.join('→')}）`
      : `暂不可签验：${car.signOff.missing.join('；')}`;
    const next = car.nextWindow.canContinue
      ? `下一窗可在 ${car.nextWindow.chamber} 自 ${car.nextWindow.from} 继续积浸置`
      : `下一窗不可直接继续（${car.nextWindow.reason}）`;
    console.log(`车 ${car.car}：仍欠浸置 ${car.debt}/${car.heldRequired}；${next}；${sign}。`);
    for (const item of car.breaks) {
      console.log(
        `  中断 [${item.span.join(',')}) 缺口 ${item.gap}，${item.transfer ? '换舱' : '同舱'}，` +
          `${item.bridgeable ? '可桥接并继承温度界限' : `须重积（${item.reason}）`}`
      );
    }
  }
  if (report.lateQuarantine.length) console.log(`晚发隔离探头：${report.lateQuarantine.join('、')}`);
  if (report.doorReconciled.length) console.log(`门机补传已对账：${report.doorReconciled.join('、')}`);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
