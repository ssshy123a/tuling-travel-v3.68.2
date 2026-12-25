// 费用分摊结算：借鉴 TREK 的"按份额分摊 + 结算建议"思路，独立零依赖实现。
// 未复制任何 AGPL 项目源码。
//
// 输入示例：
//   { total: 600, people: ['小王','小李','小张'], paid: {小王:600},
//     shares: {小王:2,小李:1,小张:1} }
// 输出：每人应付、净额、"小李付小王 200 元"这类最少笔数结算建议。

function splitCost(args = {}) {
  const total = Number(args.total);
  if (!Number.isFinite(total) || total < 0) throw new Error('total 必须是非负数');
  const people = Array.isArray(args.people) ? args.people.map(String) : [];
  if (people.length < 2) throw new Error('至少需要 2 位成员');
  // 重名成员无法区分，且会让 paid/shares 同键复制导致结算错误
  if (new Set(people).size !== people.length) throw new Error('成员姓名不能重复');

  // 份额：默认均分；支持数字或对象 { 姓名: 份额 }
  const shareInput = args.shares || {};
  const weights = people.map((p) => {
    const v = typeof shareInput === 'object' && !Array.isArray(shareInput)
      ? (Object.prototype.hasOwnProperty.call(shareInput, p) ? Number(shareInput[p]) : NaN)
      : (Array.isArray(shareInput) ? Number(shareInput[people.indexOf(p)]) : 1);
    // 份额必须是有限正数且有上界：1e308 这类超大值会让 sumW=Infinity，
    // 进而 totalCent*w/Infinity=NaN，最终金额不守恒（JSON 中变 null）。
    return Number.isFinite(v) && v > 0 && v <= Number.MAX_SAFE_INTEGER ? v : 1;
  });
  const sumW = weights.reduce((a, b) => a + b, 0);
  if (!Number.isFinite(sumW) || sumW <= 0) throw new Error('份额合计非法');

  // 用整数分计算，避免浮点误差
  const totalCent = Math.round(total * 100);
  // 最大余数法（Hare-Niemeyer）：先 floor 分配，再按余数从大到小补 1，
  // 避免小额均分 Math.round(0.5)=1 让末位出现负数 due。
  const exact = weights.map((w) => totalCent * w / sumW);
  const dues = people.map((p, i) => ({ name: p, dueCent: Math.floor(exact[i]) }));
  let remaining = totalCent - dues.reduce((a, d) => a + d.dueCent, 0);
  const order = exact.map((v, i) => ({ i, frac: v - Math.floor(v) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (let k = 0; k < order.length && remaining > 0; k++, remaining--) {
    dues[order[k].i].dueCent += 1;
  }

  // 垫付：默认无人垫付；支持对象或数组
  const paidInput = args.paid || {};
  dues.forEach((d) => {
    const v = typeof paidInput === 'object' && !Array.isArray(paidInput)
      ? (Object.prototype.hasOwnProperty.call(paidInput, d.name) ? Number(paidInput[d.name]) : NaN)
      : (Array.isArray(paidInput) ? Number(paidInput[people.indexOf(d.name)]) : 0);
    // 垫付金额同样防止 Infinity
    d.paidCent = Number.isFinite(v) && v > 0 && v <= Number.MAX_SAFE_INTEGER ? Math.round(v * 100) : 0;
    d.netCent = d.paidCent - d.dueCent; // 正=别人欠他，负=他该付
  });

  // 最少笔数结算：债权人（net>0）与债务人（net<0）贪心配对
  const creditors = dues.filter((d) => d.netCent > 0).map((d) => ({ ...d })).sort((a, b) => b.netCent - a.netCent);
  const debtors = dues.filter((d) => d.netCent < 0).map((d) => ({ ...d, owe: -d.netCent })).sort((a, b) => b.owe - a.owe);
  const transfers = [];
  let ci = 0; let di = 0;
  while (ci < creditors.length && di < debtors.length) {
    const amount = Math.min(creditors[ci].netCent, debtors[di].owe);
    transfers.push({
      from: debtors[di].name,
      to: creditors[ci].name,
      amount: Math.round(amount) / 100,
    });
    creditors[ci].netCent -= amount;
    debtors[di].owe -= amount;
    if (creditors[ci].netCent === 0) ci += 1;
    if (debtors[di].owe === 0) di += 1;
  }

  return {
    total: Math.round(totalCent) / 100,
    people: people.length,
    shares: weights,
    details: dues.map((d) => ({
      name: d.name,
      due: Math.round(d.dueCent) / 100,
      paid: Math.round(d.paidCent) / 100,
      net: Math.round(d.netCent) / 100,
    })),
    transfers,
    note: '按整数分计算，避免浮点误差；结算建议为最少笔数贪心配对。',
  };
}

module.exports = { splitCost };
