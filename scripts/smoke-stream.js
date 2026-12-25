// 验证 SSE 流式对话携带附件 + 会话历史附件标记
const BASE = process.env.BASE_URL || 'http://127.0.0.1:3000';
async function main() {
  const up = await fetch(`${BASE}/api/attachments`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'notes.txt', text: '长沙三天两日游，预算2000，喜欢吃辣', kind: 'file' }),
  }).then((r) => r.json());
  if (!up.ok) throw new Error('上传失败：' + up.error);
  console.log('附件:', up.attachment.id, up.attachment.name);

  const resp = await fetch(`${BASE}/api/chat/stream`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: '读取文件内容并规划行程', attachments: [up.attachment.id] }),
  });
  const text = await resp.text();
  const events = [...text.matchAll(/event: (\w+)\ndata: (.+)/g)].map((m) => ({ e: m[1], d: JSON.parse(m[2]) }));
  const meta = events.find((x) => x.e === 'meta');
  const done = events.find((x) => x.e === 'done');
  console.log('SSE 事件:', events.map((x) => x.e).join(','));
  console.log('meta 附件:', JSON.stringify((meta?.d?.attachments || []).map((a) => ({ name: a.name, preview: a.textPreview?.slice(0, 20) }))));
  console.log('done 附件数:', (done?.d?.attachments || []).length);
  console.log('回复片段:', String(done?.d?.reply || '').slice(0, 80).replace(/\n/g, ' '));

  const cid = meta?.d?.conversationId;
  const hist = await fetch(`${BASE}/api/messages?conversationId=${cid}`).then((r) => r.json());
  const lastUser = [...hist.messages].reverse().find((m) => m.role === 'user');
  console.log('历史用户消息:', JSON.stringify(lastUser?.content?.slice(-80)));
  if (!/<!--ATTACH:/.test(lastUser?.content || '')) throw new Error('历史消息缺少附件标记');
  const ids = lastUser.content.match(/<!--ATTACH:([^>]+)-->/)[1];
  const info = await fetch(`${BASE}/api/attachments/info?ids=${ids}`).then((r) => r.json());
  console.log('历史附件解析:', info.attachments.map((a) => a.name).join(','));
  console.log('STREAM_SMOKE_OK');
}
main().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
