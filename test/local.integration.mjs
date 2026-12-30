import assert from 'node:assert/strict';
import { getLocalStatus, inspectLocalModel, refreshLocalModel, runLocalDax } from '../lib/local.js';

// Manual integration check against a live Power BI Desktop window.
// Open samples/demo.pbix first. If nothing is running or the sample is closed,
// the script exits successfully with SKIP so it is safe to keep in CI habits.

const status = await getLocalStatus();
assert.equal(status.ok, true, JSON.stringify(status));
if (!Array.isArray(status.connections) || status.connections.length === 0) {
  console.log('SKIP: no live Power BI Desktop model. Open samples/demo.pbix first.');
  process.exit(0);
}
const port = status.connections[0].port;

const summary = await inspectLocalModel({ mode: 'summary', port });
assert.equal(summary.ok, true, JSON.stringify(summary));
console.log(`Model: ${summary.counts.visibleTables} visible tables, ${summary.counts.visibleMeasures} visible measures, ${summary.counts.relationships} relationships (port ${port}).`);

const table = await inspectLocalModel({ mode: 'table', table: '销售', port });
if (!table.ok) {
  console.log('SKIP: the live model has no 销售 table, so sample-specific checks were not run.');
  process.exit(0);
}
assert.ok(table.table.columns.some((column) => column.name === '销售额' && column.dataType === 'Int64'));
assert.ok(table.table.measures.some((measure) => measure.name === '总销售额' && measure.dax.includes("SUM('销售'[销售额])")));
assert.ok(table.table.measures.some((measure) => measure.name === '订单笔数'));

const before = await runLocalDax({
  port,
  query: 'EVALUATE ROW("total", [总销售额], "orders", [订单笔数])',
});
assert.equal(before.ok, true, JSON.stringify(before));
assert.deepEqual(before.rows, [[89300, 8]]);

const grouped = await runLocalDax({
  port,
  query: "EVALUATE SUMMARIZECOLUMNS('销售'[产品], \"销售额\", [总销售额]) ORDER BY [销售额] DESC",
  maxRows: 1,
});
assert.equal(grouped.ok, true, JSON.stringify(grouped));
assert.equal(grouped.truncated, true);
assert.deepEqual(grouped.rows, [['智能音箱', 38300]]);

const missingTable = await inspectLocalModel({ mode: 'table', table: '不存在', port });
assert.equal(missingTable.code, 'TABLE_NOT_FOUND');

const readOnly = await runLocalDax({ port, query: 'CREATE TABLE hacked' });
assert.equal(readOnly.code, 'INVALID_QUERY');

const refreshed = await refreshLocalModel({ port, table: '销售', timeoutSeconds: 90 });
assert.equal(refreshed.ok, true, JSON.stringify(refreshed));
assert.equal(refreshed.target, '销售');

const after = await runLocalDax({
  port,
  query: 'EVALUATE ROW("total", [总销售额], "orders", [订单笔数])',
});
assert.equal(after.ok, true, JSON.stringify(after));
assert.deepEqual(after.rows, before.rows, 'refresh must not change the sample values');

console.log('Local integration checks passed: model, DAX, truncation, errors, and table refresh.');
