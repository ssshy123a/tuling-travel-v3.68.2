// 本地冒烟测试：需要先启动服务（默认 http://127.0.0.1:3000；可用 PORT 或 BASE_URL 覆盖）
// 导出 DEFAULT_PORT / resolveBase 供契约测试直接验证默认行为，避免测试依赖脚本行格式。
const DEFAULT_PORT = 3000;

function resolveBase(env = process.env) {
  const port = Number(env.PORT) || DEFAULT_PORT;
  return env.BASE_URL || `http://127.0.0.1:${port}`;
}

const base = resolveBase();

async function chat(message, conversationId) {
  const r = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, conversationId }),
  });
  return r.json();
}

async function runSmoke() {
  const a = await chat('下周末去长沙，两天，预算800，不想太早起');
  console.log('1 plan:', a.intent, a.confidence, JSON.stringify(a.slots));
  console.log('  tools:', a.toolTrace.map((t) => `${t.tool}:${t.ok}`).join(','));
  console.log('  reply:', a.reply.split('\n').slice(0, 8).join(' | '));
  console.log('  draft:', a.draft && {
    destination: a.draft.destination,
    days: a.draft.days,
    weatherSource: a.draft.weather && a.draft.weather.source,
    itineraryDays: a.draft.itinerary && a.draft.itinerary.length,
  });

  const b = await chat('帮我列一下要带什么', a.conversationId);
  console.log('2 packing:', b.intent, b.reply.split('\n').slice(0, 4).join(' | '));

  const c = await chat('就按这个保存', a.conversationId);
  console.log('3 save:', c.intent, 'needConfirm=', c.needConfirm, 'token=', c.confirmation && c.confirmation.token);

  if (c.confirmation) {
    const d = await fetch(`${base}/api/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: c.confirmation.token }),
    }).then((r) => r.json());
    console.log('4 confirm:', d.ok, d.trip && d.trip.id, d.message);
  }

  const e = await chat('下午下雨，岳麓山还去吗', a.conversationId);
  console.log('5 adjust:', e.intent, e.reply.split('\n').slice(0, 4).join(' | '));

  const f = await chat('这次行程太赶了，下次轻松点', a.conversationId);
  console.log('6 feedback:', f.intent, f.reply.split('\n').slice(0, 4).join(' | '));
  console.log('  memory:', f.memory.preferences);

  const g = await chat('长沙周末下雨吗');
  console.log('7 weather:', g.intent, g.reply.split('\n')[0]);

  const h = await chat('帮我规划一下');
  console.log('8 clarify:', h.intent, h.needClarify, h.reply);

  const i = await chat('长沙', h.conversationId);
  console.log('9 pending:', i.intent, i.slots.destination, i.action, i.reply.split('\n')[0]);

  const j = await chat('帮我订一张明天去长沙的票');
  console.log('10 unknown:', j.intent, j.needClarify, j.reply.split('\n')[0]);

  const s = await fetch(`${base}/api/state`).then((r) => r.json());
  console.log('state:', s.stats, s.memory.preferences, 'trips=', s.trips.length);
}

if (require.main === module) {
  runSmoke().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}

module.exports = { DEFAULT_PORT, resolveBase };
