# 整车气候舱的浸置连续性与换舱验收

本地 Node.js（标准库，Node 24.22.2）试验接入与排程台。全部车辆、试验舱、温度均为合成数据。

## 领域约定

- `span` 为半开区间 `[start,end)`，温度 `range` 为闭区间；`arrived` 是车旁实到，`accepted` 只是收件受理，后者不建立在场。
- `core` 与 `shell` 是车体两个部位；多部位车型必须所有规定节点同时达标，单部位到温不计连续。
- 温度包络整体落入目标闭区间才算合格，任一读数越界即整段不合格。
- 舱设定达到（`setpoint`）、到位受理（`accepted`）、车体探头晚发都不能替代连续证据。
- C1/C2 共用冷线 R（`need` 之和可超 `limits.R`），C3 用独立线 S；慢档（`alternate.*.pace=slow`）降低占用但需 `settle` 再平衡。
- 转场中只认车上探头的实际记录；缺口超过车型 `maxTransit` 或转场缺全程车上证据，浸置须重积。

## 模块分工

| 文件 | 职责 |
| --- | --- |
| `input.mjs` | 按清单 SHA-256 核对原件并读取批次目录（原有入口，未改语义） |
| `wire.mjs` | 回环 TCP 分片重组（换行 JSONL）、重连接收、内容键去重、连接超时兜底 |
| `model.mjs` | 半开区间运算、闭区间温度判定、门机时间线、车辆在场时间线 |
| `soak.mjs` | 探头×在场×门机资格裁剪、连续段、中断与桥接、温度界限继承、签验包 |
| `schedule.mjs` | 冷线容量校验与下一窗选项：慢档再平衡、晚一点转场、换独立线舱、安全等待 |
| `office.mjs` | 批次接入、补传对账、晚发隔离、计划变更落账、在岗推定、逐车台面报告 |
| `cli.mjs` | 命令行入口 `report` / `wire` / `schedule` |

## 连续性与中断规则

1. 探头实读先按在场舱裁剪（舱不符不计），再按温度包络判定。
2. 已闭合门机开口内的真实探头读数保留为确认证据，开门本身作为一次中断记录；未闭合门内的部分只能是 `tentative`（待确认），不能签验。
3. 相邻合格段之间生成中断：同舱缺口或换舱转运。缺口 ≤ `maxTransit`，且换舱时全程有车上探头覆盖，才可桥接并继承两端温度界限；否则 `resetsAccumulation`，已成立的独立工况仍保留，后续浸置须重积。
4. 晚发探头默认进入隔离区（`lateQuarantine`），不参与核算；门机补传进入权威时间线对账。试验员可显式转正后再核算。
5. 签验包给出采用的全部规定节点、所在舱、连续跨度、证据事件 id 与转场证据；不满足时逐项列出缺口。

## 用法

```bash
node --test                  # 全部测试（含回环 TCP，仅用 127.0.0.1）
node input.mjs               # 输入摘要（原有）
node cli.mjs report fixtures                # 逐车欠账/下一窗/签验，晚发默认隔离
node cli.mjs report fixtures2 --at 10       # 当班时点视角
node cli.mjs report fixtures --admit-late   # 晚发探头转正后再核算
node cli.mjs wire <目录> --port <回环端口> --connections 2
node cli.mjs schedule fixtures --at 8 --car A --protect B --move A:C1:C2:10 --maxWait 3
```

## 资料目录

- `fixtures/`：第一批合成车辆 A（双部位，含换舱与补传）、B（单部位一次成型）。
- `fixtures2/`：第二批 C（独立线 C3 一次成型）、D（电池模型未到温，舱设定达到不抵证据），含 `wire.json` 分片、重传与计划变更信封。
- `manifest.json` 保存各原件 SHA-256；`wire.json` 为两次 TCP 连接的十六进制分片，分片边界无消息含义。
