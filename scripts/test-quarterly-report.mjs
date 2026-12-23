// 季回顧測試：年度退場切換、季度邊界、遲交評分、補單計數（純函式＋假 DB）
// node scripts/test-quarterly-report.mjs
import { reviewModeAt, quarterWindowAt, quarterFor, isQuarterlyPreviewUser, previewQuarter, lateInfoForOrder, percentile, buildLateRanking, countMakeupOrders, computeQuarterlyReportFull } from '../worker/src/quarterly-report.js';
import { taipeiLocalToMs } from '../worker/src/lib.js';

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => { if (cond) { pass++; console.log(`  PASS ${name}`); } else { fail++; console.log(`  FAIL ${name} ${extra}`); } };

// 年度退場 + 季回顧窗口制（當季最後月 25 號公布、數據至 24 號、月底結束；2027 Q1 起）
check('2026-12-31 23:59 台北 = 年度', reviewModeAt(taipeiLocalToMs('2026-12-31', '23:59')) === 'annual');
check('2026-12-25 無季回顧（Q4 不公布）', reviewModeAt(taipeiLocalToMs('2026-12-25', '12:00')) === 'annual' && quarterWindowAt(taipeiLocalToMs('2026-12-25', '12:00')) === null);
check('2027-01-01 無年度也無季回顧', reviewModeAt(taipeiLocalToMs('2027-01-01', '00:00')) === 'none');
check('2027-03-24 尚未公布', reviewModeAt(taipeiLocalToMs('2027-03-24', '23:59')) === 'none');
const qw = quarterWindowAt(taipeiLocalToMs('2027-03-25', '00:00'));
check('2027-03-25 季回顧出現（2027 Q1，數據至 3/24）', reviewModeAt(taipeiLocalToMs('2027-03-25', '00:00')) === 'quarterly'
  && qw.year === 2027 && qw.quarter === 1 && qw.startDate === '2027-01-01' && qw.dataEndDate === '2027-03-24' && qw.publishEnd === '2027-03-31', JSON.stringify(qw));
check('2027-03-31 窗口最後一天', reviewModeAt(taipeiLocalToMs('2027-03-31', '23:59')) === 'quarterly');
check('2027-04-01 季回顧消失', reviewModeAt(taipeiLocalToMs('2027-04-01', '00:00')) === 'none');
check('2027-06-25 Q2 窗口（數據至 6/24）', quarterWindowAt(taipeiLocalToMs('2027-06-25', '12:00'))?.dataEndDate === '2027-06-24');
check('2027-09-30 Q3 窗口末日', quarterWindowAt(taipeiLocalToMs('2027-09-30', '12:00'))?.quarter === 3);
check('2027-12-25 Q4 窗口（2027 起照常）', quarterWindowAt(taipeiLocalToMs('2027-12-25', '12:00'))?.quarter === 4);
check('quarterFor 2 月季不存在、Q1 月份正確', quarterFor(2027, 1).months.join() === '1,2,3');
// 預覽開關：僅 05
check('預覽已關閉（05 亦拿不到，2026-12-23 使用者看完移除）', !isQuarterlyPreviewUser({ seat_no: '05' }) && !isQuarterlyPreviewUser({ seat_no: '06' }) && !isQuarterlyPreviewUser(null));
check('預覽範圍 2026-10-01 至 12-22', previewQuarter().startDate === '2026-10-01' && previewQuarter().dataEndDate === '2026-12-22' && previewQuarter().preview === true);

// 遲交判定
const base = { orderDate: '2026-11-10', totalCents: 10000, priorPaidCents: 10000, treatCoveredCents: 0, paymentStatus: 'PaidCash', updatedAt: taipeiLocalToMs('2026-11-10', '12:00') };
check('當天付清不遲交', lateInfoForOrder(base, taipeiLocalToMs('2026-11-10', '18:00'), '2026-12-31') === null);
const late3 = lateInfoForOrder(base, taipeiLocalToMs('2026-11-13', '09:00'), '2026-12-31');
check('晚 3 天付清：days=3 金額=總額', late3 && late3.days === 3 && late3.amountCents === 10000 && !late3.stillUnpaid, JSON.stringify(late3));
const noTx = lateInfoForOrder({ ...base, updatedAt: taipeiLocalToMs('2026-11-12', '10:00') }, null, '2026-12-31');
check('無付款交易用 updated_at（純現金結清）days=2', noTx && noTx.days === 2);
const unpaid = lateInfoForOrder({ ...base, priorPaidCents: 4000, paymentStatus: 'PartiallyPaid' }, taipeiLocalToMs('2026-11-11', '09:00'), '2026-12-31');
check('季末未付：days 算到季末、金額=未付額', unpaid && unpaid.days === 51 && unpaid.amountCents === 6000 && unpaid.stillUnpaid, JSON.stringify(unpaid));

// 百分位與綜合評分
check('百分位公式', percentile(10, [0, 0, 5, 10]) === 87.5 && percentile(0, [0, 0, 5, 10]) === 25);
const entries = [
  { userId: 'a', seatNo: '01', name: '甲', lateCount: 5, lateDays: 50, lateAmountCents: 50000 },
  { userId: 'b', seatNo: '02', name: '乙', lateCount: 1, lateDays: 2, lateAmountCents: 5000 },
  { userId: 'c', seatNo: '03', name: '丙', lateCount: 0, lateDays: 0, lateAmountCents: 0 },
  { userId: 'd', seatNo: '04', name: '丁', lateCount: 0, lateDays: 0, lateAmountCents: 0 },
];
const lr = buildLateRanking(entries, 'b');
check('遲交 Top 只含遲交者、甲第一', lr.top10.length === 2 && lr.top10[0].seatNo === '01' && lr.top10[0].rank === 1);
check('本人分數/名次/三面向', lr.mine.rank === 2 && lr.mine.lateCount === 1 && lr.mine.percentiles.count === 62.5, JSON.stringify(lr.mine));
check('公式說明存在', lr.formula.includes('百分位'));

// 補單計數：created 標記 + 歷史推定 + 同單只計一次 + 季度外不計
const quarter = { startDate: '2026-10-01', dataEndDate: '2026-12-24' };
const t0 = taipeiLocalToMs('2026-11-10', '12:00');
const ordersById = new Map([
  ['o1', { userId: 'stu1', createdAt: t0, orderDate: '2026-11-10' }],
  ['o2', { userId: 'stu1', createdAt: t0, orderDate: '2026-11-11' }],
  ['o3', { userId: 'stu2', createdAt: t0, orderDate: '2026-11-12' }],
  ['o4', { userId: 'stu2', createdAt: t0, orderDate: '2027-01-05' }],
  ['o5', { userId: 'stu3', createdAt: t0, orderDate: '2026-11-13' }],
]);
const audits = [
  { actorId: 'admin', targetId: 'o1', detail: { created: true }, createdAt: t0 + 1000 },
  { actorId: 'admin', targetId: 'o1', detail: { created: false }, createdAt: t0 + 86400000 }, // 改單不重計
  { actorId: 'admin', targetId: 'o2', detail: { created: false }, createdAt: t0 + 1000 }, // 改單不計
  { actorId: 'admin', targetId: 'o3', detail: { seatNo: '02' }, createdAt: t0 + 60000 }, // 歷史推定補單
  { actorId: 'admin', targetId: 'o4', detail: { created: true }, createdAt: t0 + 1000 }, // 季外
  { actorId: 'stu3', targetId: 'o5', detail: { seatNo: '03' }, createdAt: t0 + 60000 }, // 本人操作不推定
];
const mk = countMakeupOrders(audits, ordersById, quarter);
check('補單：標記新建計 1', mk.get('stu1') === 1);
check('補單：歷史推定計 1', mk.get('stu2') === 1);
check('補單：本人/季外不計', !mk.has('stu3'));

// 假 DB 整合：2027-03-25 窗口回 2027Q1；非窗口回 null；預覽回 2026Q4
function fakeDb(tables) {
  return {
    prepare(sql) {
      return {
        bind(...params) {
          return {
            async all() {
              if (sql.includes('FROM users')) return { results: tables.users };
              if (sql.includes('FROM orders o JOIN sessions')) return { results: tables.orders };
              if (sql.includes('FROM audit_log')) return { results: tables.audits };
              if (sql.includes('FROM transactions')) return { results: tables.txs };
              return { results: [] };
            },
            async first() { return null; },
            async run() { return { meta: { changes: 0 } }; },
          };
        },
      };
    },
  };
}
const users = [
  { id: 'u1', seat_no: '01', student_name: '甲' },
  { id: 'u2', seat_no: '02', student_name: '乙' },
];
const orders = [
  { id: 'o1', user_id: 'u1', total_cents: 10000, prior_paid_cents: 0, treat_covered_cents: 0, payment_status: 'UnpaidCash', pickup_status: 'PickedUp', is_deleted: 0, items_json: JSON.stringify([{ itemId: 'i1', itemName: '便當', quantity: 1, lineTotalCents: 10000 }]), created_at: t0, updated_at: t0, order_date: '2026-11-10', store_name: 'A店' },
  { id: 'o2', user_id: 'u2', total_cents: 8000, prior_paid_cents: 8000, treat_covered_cents: 0, payment_status: 'PaidWallet', pickup_status: 'PickedUp', is_deleted: 0, items_json: '[]', created_at: t0, updated_at: t0, order_date: '2026-11-10', store_name: 'A店' },
];
const db = fakeDb({
  users, orders,
  audits: [{ actor_id: 'admin', target_id: 'o1', detail_json: JSON.stringify({ seatNo: '01', created: true }), created_at: t0 + 1000 }],
  txs: [{ order_id: 'o1', kind: 'Cash', note: '現金未繳', created_at: t0 }],
});
const rep = await computeQuarterlyReportFull(db, 'demo', 'u1', taipeiLocalToMs('2027-03-25', '10:00'));
check('整合：2027-03-25 回 2027Q1', rep.kind === 'quarterly' && rep.quarter.year === 2027 && rep.quarter.quarter === 1);
check('整合：無取餐率/取消次數欄位', !('pickupRate' in rep.stats) && !('cancelledCount' in rep.stats) && !('pickedUpCount' in rep.stats));
check('整合：非窗口回 null', (await computeQuarterlyReportFull(db, 'demo', 'u1', taipeiLocalToMs('2027-01-01', '10:00'))) === null);
const prev = await computeQuarterlyReportFull(db, 'demo', 'u1', taipeiLocalToMs('2026-12-23', '10:00'), { quarter: previewQuarter() });
check('整合：預覽回 2026Q4 至 12-22', prev.quarter.quarter === 4 && prev.quarter.dataEndDate === '2026-12-22' && prev.quarter.preview === true);
check('整合：本人 stats/月趨勢 3 個月', rep.stats.orderCount === 1 && rep.stats.monthly.length === 3 && rep.stats.weekdayCounts.length === 7);
check('整合：遲交（未繳標記不算付款）', rep.stats.late.lateCount === 1 && rep.leaderboard.late.top10[0].seatNo === '01');
check('整合：補單 1 次（預覽季）', prev.stats.makeupCount === 1 && prev.leaderboard.makeup.top10[0].value === 1);
check('整合：一般排名存在', rep.leaderboard.orderCountTop5.length === 2 && rep.leaderboard.orderDaysTop5.length === 2);

console.log(`== 結果：${pass} 通過，${fail} 失敗 ==`);
process.exit(fail ? 1 : 0);
