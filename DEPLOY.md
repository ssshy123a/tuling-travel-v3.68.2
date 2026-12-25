# 途灵 v3.68.2（上下文增强版）· 本地部署说明

本包是**免安装、零第三方依赖**的版本：解压后双击 `start.bat` 即可运行。数据保存在本机 SQLite（`server\data\app.db`）；云数据库 Turso 同步已在 v3.57 移除，配置不生效。

> v2.5 把 OCR/票据、规划、行李、提醒、日历、记忆、保存串成**联动链**；v2.6 默认免费大模型 + 界面焕新；v2.7 升级智谱 GLM-4.7-Flash 免费智能模型，让模型理解上下文、信息连贯、不再被知识库束缚；v2.8 让一键执行携带会话上下文，并把调试面板精简为默认折叠；v2.9 让行程工作台识别上下文、下一步建议不再用固定模板；v3.0 精简侧边栏、增强记忆，并把行程变更与上一版关联，给出改动最小的相近方案；v3.1 停用本地模型、增强时间上下文，改时间后按新时间整体重排行程；v3.2 放宽输出上限并支持自动续写，长行程不再被截断；**v3.3 分层压缩长对话、识别话题焦点、打通跨会话记忆**；**v3.4 修正行程工作台识别错误，增强上下文读取、文本读取与日期时段识别**；**v3.5 让行程随对话演进，统一草稿增量合并，补一句就更新且不冲掉已确认信息**；**v3.6 修复行程时间识别，日期区间不再被默认天数吞掉，未说的天数不再编造**；**v3.7 让时段有角色，出发/到达/游玩/用餐/入住分开识别**；**v3.8 修复往返日期与返程时段**；**v3.9 支持时长单位**；**v3.10 提醒与日历导出支持草稿兜底**；**v3.11 识别行程中断**；**v3.12 支持用户声明「今天是几号」**；**v3.13 真实用户模拟测试加固**；**v3.14 提到「票」不再被当成票据内容**；**v3.15 交付演示流程脚本**。详见 README「二·补二」~「二·补五十九」节，演示脚本见 `docs/演示流程.md`。

## 0. 免费使用（v2.6 默认）

解压后**直接双击 `start.bat` 就能对话**，无需任何 API Key：

- **默认提供商 Pollinations**：匿名免费额度，开箱即用；不支持图片输入。
- **更智能推荐：智谱 GLM-4.7-Flash**（也免费）：在 [bigmodel.cn](https://bigmodel.cn) 免费注册拿到 Key，页面右上角「AI 设置」→ 提供商选「智谱 GLM-4.7-Flash（免费·更智能）」，填入 Key 保存即可。`glm-4.7-flash` 是 30B 级免费模型，多轮上下文更强；`glm-4v-flash` 视觉 OCR 也免费，支持图片 OCR。
- **向量检索默认关闭**：Embedding 属收费能力，留空自动回退 BM25 关键词检索，对话与联动完全不受影响。
- **OCR 默认用 Windows 系统内置引擎**：完全离线、免费、无需 Key。
- 免费公共服务偶有瞬时限流，代码已内置 429/503 指数退避重试（最多 3 次）。

---

## 1. 环境要求

- Windows 10/11（本说明以 Windows 为例）。
- Node.js **22.13 或更高**，推荐 24/26。当前验证版本：**v26.13.1**。
- 不需要 `npm install`；不需要本地数据库服务；不联网也能演示（天气自动回退气候估计）。

检查版本：

```bat
node -v
```

---

## 2. 一键启动

解压后进入 `途灵` 文件夹，双击：

```text
start.bat
```

脚本会：

1. 检查 Node.js 是否存在。
2. 启动本地服务（默认 `http://127.0.0.1:3000`）。
3. 2 秒后自动打开默认浏览器。

停止：在黑色命令行窗口按 `Ctrl+C`，或双击 `stop.bat`（PowerShell 可运行 `.\stop.ps1`）。

也可以手动启动：

```bat
cd /d 途灵目录
node server/index.js
```

PowerShell 用户可运行：

```powershell
.\start.ps1
```

> 若 PowerShell 提示“禁止运行脚本”，可改用 `start.bat`，或执行：
> `powershell -ExecutionPolicy Bypass -File .\start.ps1`

---

## 3. 访问地址与账号

- 本机访问：<http://127.0.0.1:3000>
- 演示用户：`user 1`（前端默认）
- 健康检查：<http://127.0.0.1:3000/api/health>

页面右上角会显示当前模式：

- `本地模式 · 离线可演示`：未配置 AI Key，规则 + BM25 + 模板回复。
- `Qwen · qwen-flash`（或其他提供商）：已配置 Key，低置信意图与回复改写走真实模型；知识库使用向量 + BM25 混合检索。

> 注：右侧“云数据库”面板已随 v3.57 移除，当前数据只保存在本机 SQLite。

接口文档：<http://127.0.0.1:3000/api/openapi.yaml>，接口索引：<http://127.0.0.1:3000/api>。

---

## 4. 数据位置与备份

### 4.1 数据存储（仅本机）

v3.57 起云数据库同步已移除，本机 `server\data\app.db` 是唯一数据源；`TURSO_*` 环境变量不再被读取，也没有“云端恢复”。

### 4.2 本地数据文件

默认数据库文件：

```text
途灵\server\data\app.db
```

同时可能有 `app.db-wal`、`app.db-shm`（SQLite WAL 模式）。**备份时请先停止服务**，再复制整个 `server\data` 文件夹。

v2.4 新增的上传附件保存在 `途灵\server\data\uploads\`（原文件 + `index.json` 索引），同样包含在 `server\data` 备份中。OCR 默认使用 Windows 系统内置引擎（离线）；也可在右侧「OCR 识别」面板切换为大模型视觉识别或混合模式，配置写入 `server\.env`（`OCR_MODE` / `OCR_LLM_MODEL` / `OCR_LLM_BASE_URL` / `OCR_LLM_API_KEY`），同样随 `.env` 备份。大模型视觉识别需要对应提供商支持图片输入的视觉模型。

恢复：停止服务 → 用备份覆盖 `server\data` → 重新启动。

### 4.3 附件归属与多用户边界（A5c / Q7=A）

- **附件归属（ownerUserId）**：上传 `POST /api/attachments` 时可用 body 里的 `userId`（缺省/非法值按 `1`）；服务端把归属写入 `index.json` 条目的 `ownerUserId`。**前端不传时固定 userId=1**；多用户调用方需在每次请求显式传 `userId`。
- **按 userId 校验的接口**：`GET /api/attachments?userId=`、`GET /api/attachments/info?ids=&userId=`、`GET /api/attachments/{id}/file?userId=`、`DELETE /api/attachments/{id}?userId=` 只允许本人（他人附件返回 404）；`/api/chat`、`/api/chat/stream`、`/api/ocr` 解析附件时同样按请求的 `userId`（缺省 1）过滤/校验。
- **旧附件策略（不迁移、不删除、保留可读）**：历史 `uploads/index.json` 中没有 `ownerUserId` 的旧附件，读取时一律视为 `userId=1`（旧单用户/默认用户）——`userId=1` 可列表/下载/删除，`userId≠1` 不可见/不可读/不可删；**读操作不会改写旧索引**，本版本不做自动迁移。确需转移归属时：停止服务 → 备份 `server/data/uploads` → 手工给 `index.json` 对应条目补 `"ownerUserId": <目标 userId>` → 重启。
- **边界说明**：本版本没有登录鉴权，`userId` 由调用方自报（与 `/api/chat`、`/api/state` 等一致），只能防止“按 id 越权读取/误列他人附件”，**不能防伪造他人 userId**；请只在本机或可信局域网使用（见 §6），不要直接暴露公网。
- **会话删除清理不变**：`DELETE /api/conversations/{id}` 仍按消息里的 `<!--ATTACH:...-->` 清理本会话引用的附件（其他会话仍引用时保留）。

清空演示数据（保留知识库）：

- 页面右上角“重置演示”；
- 或执行：

```bat
curl -X POST http://127.0.0.1:3000/api/demo/reset
```

> 重置会删除当前用户的会话、消息、行程、记忆与确认记录；知识库 30 条保留。

---

## 5. 配置（可选）

复制配置模板：

```bat
copy server\.env.example server\.env
```

### 5.1 云数据库 Turso（已废弃）

v3.57 起云数据库同步已整体移除（`server/turso.js`、`server/cloud.js`、`scripts/cloud-sync.js` 均不存在），`TURSO_*` 环境变量不再被读取，`/api/cloud/*` 接口已删除。当前版本只使用本机 SQLite（见 4.2）；`.env.example` 中的 `TURSO_*` 条目仅作历史参考保留。

### 5.2 AI 与向量检索（可选）

编辑 `server\.env`：

```ini
PORT=3000
HOST=127.0.0.1

# 可选：启用真实模型与向量检索（以通义千问为例）
LLM_PROVIDER=qwen
LLM_BASE_URL=https://dashscope.aliyuncs.com/compatible-mode/v1
LLM_MODEL=qwen-flash
LLM_API_KEY=
LLM_EMBEDDING_MODEL=text-embedding-v3
# 留空时向量接口沿用上面的 Base URL 与 Key
LLM_EMBEDDING_BASE_URL=
LLM_EMBEDDING_API_KEY=
USE_MOCK=0

# 可选：检索模式与融合权重（bm25 | vector | hybrid）
# KNOWLEDGE_SEARCH_MODE=hybrid
# KNOWLEDGE_HYBRID_ALPHA=0.55

# 可选：本地数据库文件位置（当前仅本地 SQLite）
# DB_PATH=./server/data/app.db
```

也可以不手工编辑：启动后在页面右上角打开「AI 设置」，选择提供商、填写 Key、点“测试连接”，保存后立即生效；保存时会自动在后台重建知识向量索引。Key 只写入 `server/.env`，接口只返回掩码。

支持的提供商：`zhipu`（智谱 GLM-4.7-Flash，免费更智能）、`pollinations`（免 Key 免费默认）、`deepseek`、`openai`、`moonshot`、`siliconflow`、`qwen`（通义千问）、`ollama`（本地，无需 Key）、`custom`（任意 OpenAI 兼容服务）。旧的 `ZHIPU_API_KEY` / `GLM_MODEL` 仍然兼容。

向量模型也可单独填写；留空表示只用 BM25。Qwen 预设为 `text-embedding-v3`（1024 维，单批最多 10 条），SiliconFlow 为 `BAAI/bge-m3`，OpenAI 为 `text-embedding-3-small`，Ollama 为 `nomic-embed-text`。DeepSeek 与 Moonshot 当前不提供 Embedding，可搭配其它兼容服务或保持 BM25。

重建索引（仅本机）：

```bat
curl -X POST http://127.0.0.1:3000/api/knowledge/reindex
curl http://127.0.0.1:3000/api/knowledge/index-status
```

说明：

- 不填 Key：完全本地模式，适合课堂演示；知识库使用 BM25。
- 填 Key 且 `USE_MOCK=0`：低置信/未知意图与回复改写走大模型；调用失败自动回退模板，不会中断对话。
- 向量接口失败、索引未就绪或维度不一致：检索自动回退 BM25，并在接口与页面标注。
- `USE_MOCK=1`：即使有 Key 也强制离线。
- 天气使用 Open-Meteo，不需要 Key；请求失败自动回退气候估计并标注来源。
- AI 配置、OCR 配置与知识库重建等写接口默认仅允许本机访问，公网部署请保持 `ALLOW_REMOTE_AI_CONFIG=0`。

---

## 6. 局域网访问（可选，谨慎）

默认只监听 `127.0.0.1`，仅本机可访问。若要用手机/另一台电脑演示：

1. 编辑 `server\.env`：`HOST=0.0.0.0`。
2. 重启服务。
3. 查看本机 IPv4：`ipconfig`，例如 `192.168.1.20`。
4. 同网段访问：`http://192.168.1.20:3000`。
5. Windows 防火墙放行 Node.js 或 3000 端口。

**安全提醒：** 当前版本没有登录鉴权，只适合可信局域网/课堂演示；不要直接映射到公网。演示结束改回 `HOST=127.0.0.1`。

> AI 配置等写接口默认只允许本机访问，局域网设备只能使用已配置好的模型。确需远程配置时设置 `ALLOW_REMOTE_AI_CONFIG=1`（不推荐，会扩大 Key 暴露面）。

---

## 7. 常见问题

### 7.1 端口 3000 被占用

现象：启动报 `EADDRINUSE`。

处理：

```bat
netstat -ano | findstr :3000
```

结束占用进程（把 PID 换成实际值）：

```bat
taskkill /PID <PID> /F
```

或改端口：在 `server\.env` 写 `PORT=3100`，访问 `http://127.0.0.1:3100`。

### 7.2 双击 start.bat 一闪而过

在文件夹地址栏输入 `cmd` 回车，再执行 `start.bat`，查看完整报错。常见原因：

- 未安装 Node.js / 未加入 PATH；
- 解压不完整，缺少 `server\index.js`；
- 端口被占用。

### 7.3 页面能打开但回复很慢

- 本地模式正常首轮约 3–5 秒（天气接口最多等 5 秒）。
- 天气失败会自动回退气候估计，回复里会标注“气候估计”。
- 若配置了线上 AI Key，模型首字延迟取决于网络与额度。

### 7.4 云数据库（已废弃）

v3.57 起云数据库同步与“云数据库”面板已移除，`TURSO_*` 配置不再被读取；数据只保存在 `server\data\app.db`。如看到旧版界面提示或旧文档里的 Turso 步骤，以本说明为准。

### 7.5 数据库被锁 / 无法写入

- 不要同时启动多个途灵实例指向同一个 `app.db`。
- 关闭多余命令行窗口后重启。
- 仍失败时备份并删除 `server\data\app.db*`，重启会重建数据库并重新写入知识库种子。

### 7.6 OCR 识别不可用 / 中文识别乱码

- 系统 OCR 依赖 Windows 10+ 自带的 `Windows.Media.Ocr` 与中文语言包。可打开「设置 → 时间和语言 → 语言」确认已安装「中文（简体，中国）」。
- 在页面右侧「OCR 识别」面板可看到引擎状态并选择三种模式：系统内置（离线）、大模型视觉、大模型优先+回退。`GET /api/ocr/status` 返回详细状态。
- 大模型 OCR 报错「模型不存在」：当前 Key 无权访问该视觉模型。通义千问可用 `qwen-vl-ocr` / `qwen3-vl-plus`，OpenAI 可用 `gpt-4o-mini`，智谱可用 `glm-4v-flash`。可在面板填正确模型名后点「保存引擎设置」。
- DeepSeek 当前 chat 接口不支持图片输入；使用该提供商时请保持 `windows` 模式，或换用支持视觉的提供商。
- 中文截图若字体渲染模糊，系统 OCR 识别率会下降；此时切到「大模型视觉」通常明显改善。英文/数字两种引擎都较稳定。
- 非 Windows 环境：上传与文本附件仍可用；系统 OCR 不可用，但配置视觉模型后大模型 OCR 仍可正常使用。

### 7.7 想换一台电脑部署

复制整个 `途灵` 文件夹（可排除 `server\data` 里的旧数据），在新电脑安装 Node.js 后双击 `start.bat`。无需拷贝 `node_modules`（本项目没有）。

---

## 8. 升级与卸载

- **升级**：停止服务 → 备份 `server\data` → 用新版本文件覆盖程序文件（保留 `server\data` 与 `server\.env`）→ 启动。数据库表使用 `CREATE TABLE IF NOT EXISTS`，当前版本可直接复用。跨大版本升级前请先备份。
- **卸载**：停止服务，直接删除整个 `途灵` 文件夹即可。数据在 `server\data` 内，会随文件夹一起删除。

---

## 9. 包内目录

```text
途灵/
├── start.bat              # Windows 一键启动
├── start.ps1              # PowerShell 启动
├── stop.bat               # Windows 一键停止
├── stop.ps1               # PowerShell 停止
├── DEPLOY.md              # 本文件
├── README.md              # 项目说明、功能、评测
├── package.json
├── server/                # 后端（Node 内置 HTTP + 本地 SQLite + 附件/OCR）
│   ├── .env.example       # 无密钥配置模板（复制为 .env 后填写）
│   ├── attachments.js     # 附件本地存储与索引
│   ├── ocr.js             # OCR 调用封装
│   └── ocr-windows.ps1    # Windows 内置 OCR 脚本
├── public/                # 前端页面（含附件选择、预览与 OCR 面板）
├── docs/                  # 评测、自测、演示脚本、试用工具包
├── tests/                 # 自动化测试（可选）
└── scripts/               # 评测与冒烟脚本（可选）
```

安全交付包不包含 `server/.env`、`server/data/`、`logs/`、`*.log`、`.git/` 和历史压缩包；首次启动时会自动创建本地数据库。运行所需最小文件：`server/`、`public/`、`package.json`、`start.bat`；停止服务可选用 `stop.bat`。`docs/`、`tests/`、`scripts/` 不影响启动，可删减。
