// 全链联动冒烟：票据 → 规划 → 行李 → 提醒 → 日历 → 工作台进度
const BASE = process.env.BASE_URL || 'http://127.0.0.1:3000';
const TICKET = '解析票据：G1012 12月12日 长沙南到广州南 08:30-11:05 二等座 314元';

async function chat(message, conversationId) {
  return fetch(`${BASE}/api/chat`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, conversationId }),
  }).then((r) => r.json());
}

async function wb(conversationId) {
  return fetch(`${BASE}/api/workbench?conversationId=${conversationId}`).then((r) => r.json());
}

async function main() {
  const steps = [
    ['票据解析', TICKET],
    ['行程规划', '帮我规划行程'],
    ['行李清单', '帮我列一下要带什么'],
    ['出发提醒', '帮我做出发提醒'],
    ['日历导出', '把行程导出到日历'],
  ];
  let conversationId = null;
  for (const [label, message] of steps) {
    const r = await chat(message, conversationId);
    if (!r.ok) throw new Error(`${label} 失败：${r.error}`);
    conversationId = r.conversationId;
    const w = r.workbench || await wb(conversationId);
    console.log(`${label}: action=${r.action} | 工作台 ${w.completed}/${w.total} | 下一步=${w.next[0].label}`);
  }
  const final = await wb(conversationId);
  if (final.completed < 6) throw new Error(`联动链未完成：${final.completed}/${final.total}`);
  if (!/广州/.test(final.destination || '')) throw new Error(`票据目的地未继承：${final.destination}`);
  console.log('FINAL:', JSON.stringify({
    destination: final.destination, days: final.days,
    transport: final.transport, ticketCode: final.ticketCode,
    completed: final.completed, total: final.total,
  }));
  console.log('WORKBENCH_SMOKE_OK');
}
main().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
