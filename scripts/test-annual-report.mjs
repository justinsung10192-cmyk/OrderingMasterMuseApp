// 年度報告彙總/排名單元測試（不需 Worker）：node scripts/test-annual-report.mjs
import { computeAnnualStats, buildRanks, competitionRank, topFive } from '../worker/src/annual-report.js';

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => { if (cond) { pass++; console.log(`  PASS ${name}`); } else { fail++; console.log(`  FAIL ${name} ${extra}`); } };

const orders = [
  { orderDate: '2026-03-02', storeName: 'A店', totalCents: 10000, isDeleted: false, pickupStatus: 'PickedUp', items: [{ itemKey: 'i1', name: '蛋餅', quantity: 2, lineTotalCents: 10000 }] },
  { orderDate: '2026-03-02', storeName: 'A店', totalCents: 5000, isDeleted: false, pickupStatus: 'Pending', items: [{ itemKey: 'i2', name: '奶茶', quantity: 1, lineTotalCents: 5000 }] },
  { orderDate: '2026-04-01', storeName: 'B店', totalCents: 99900, isDeleted: true, pickupStatus: 'Pending', items: [{ itemKey: 'i1', name: '蛋餅', quantity: 9, lineTotalCents: 99900 }] },
];
const st = computeAnnualStats(2026, orders, { orderCount: 10, totalCents: 100000, userCount: 4 });
check('未刪除訂單數 2、取消 1', st.orderCount === 2 && st.cancelledCount === 1);
check('總消費不含取消單', st.totalCents === 15000 && st.total === 150);
check('訂餐天數 1、平均 7500 分', st.orderDays === 1 && st.avgCents === 7500);
check('每月加總 = 年度總額', st.monthly.reduce((s, m) => s + m.totalCents, 0) === st.totalCents);
check('最常店家 A店 2 次', st.topStore.name === 'A店' && st.topStore.count === 2);
check('取餐比例 50%', st.pickedUpCount === 1 && st.pickupRate === 50);
check('全班平均匿名彙總', st.classAverage.orderCount === 2.5 && st.classAverage.totalCents === 25000);

const zero = computeAnnualStats(2026, [], { orderCount: 10, totalCents: 100000, userCount: 4 });
check('0 訂單報告不報錯', zero.orderCount === 0 && zero.totalCents === 0 && zero.topStore === null && zero.monthly.length === 12);

// competition ranking：1,2,2,4
check('同分同名次', competitionRank(10, [10, 8, 8, 5]) === 1 && competitionRank(8, [10, 8, 8, 5]) === 2 && competitionRank(5, [10, 8, 8, 5]) === 4);
check('0 筆名次 = 有紀錄人數+1', competitionRank(0, [3, 2, 0, 0]) === 3);
const all = [
  { orderCount: 5, totalCents: 500, orderDays: 5 },
  { orderCount: 5, totalCents: 900, orderDays: 3 },
  { orderCount: 0, totalCents: 0, orderDays: 0 },
];
const ranks = buildRanks(all[0], all);
check('三項排名與前百分比', ranks.orderCount.rank === 1 && ranks.total.rank === 2 && ranks.orderDays.rank === 1 && ranks.orderCount.totalUsers === 3);
const zeroRanks = buildRanks(all[2], all);
check('0 筆者排名正確', zeroRanks.orderCount.rank === 3 && zeroRanks.total.rank === 3);

const entries = [
  { seatNo: '02', name: '乙', value: 8 }, { seatNo: '01', name: '甲', value: 10 },
  { seatNo: '03', name: '丙', value: 8 }, { seatNo: '04', name: '丁', value: 1 },
  { seatNo: '05', name: '戊', value: 1 }, { seatNo: '06', name: '己', value: 1, isMe: true },
];
const top = topFive(entries);
check('Top5 排序與同分名次', top.length === 5 && top[0].seatNo === '01' && top[1].rank === 2 && top[2].rank === 2 && top[3].rank === 4, JSON.stringify(top));
check('本人不在 Top5 仍可由 ranks 得知（rank=4）', competitionRank(1, entries.map((e) => e.value)) === 4 && !top.some((e) => e.isMe));

console.log(`== 結果：${pass} 通過，${fail} 失敗 ==`);
process.exit(fail ? 1 : 0);
