import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

test("实到与接受不同，安装部位窗口交叠不等于连续合格。", async () => {
  const source = new URL('./fixtures/records.json', import.meta.url);
  const records = JSON.parse(await readFile(source, 'utf8'));
  assert.ok(records.events[3].at<records.events[5].at);
  assert.notDeepEqual(records.events[0].span,records.events[1].span);
  assert.ok(records.chambers.C1.need+records.chambers.C2.need>records.limits.R);
});
