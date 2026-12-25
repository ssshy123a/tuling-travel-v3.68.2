# 途灵 · 本地部署的 AI 旅行规划助手（v3.68.2）

途灵是面向大学生、自由行游客和预算敏感用户的对话式旅行助手。用户可以用自然语言完成行程规划、动态调整、天气查询、交通方案、景点浏览、行李清单、行前提醒和行程保存。

项目采用 **Node.js 原生 HTTP/SSE + 本地 SQLite**，零第三方 npm 依赖，不配置 API Key 也能离线运行核心功能。

## 核心功能

- **对话式规划**：识别目的地、日期、天数、预算、人数、交通和偏好，持续增量更新行程草稿。
- **地图导航**：支持驾车、步行、骑行、公交/地铁、铁路和航班参考；给出路线、车次或航班参考、票价区间与购票入口。
- **交通联动**：结合当前定位、目的地和出发时间推荐出行方式；点击行程地点可进入对应导航方案。
- **景点与天气**：展示景点简介、公开授权照片、地图和实时天气；配置高德 Key 后可获取公共交通及高德天气数据。
- **行程工作台**：以卡片方式管理当天安排、已保存行程、当前选择、行李清单和行前提醒。
- **多模态附件**：支持文本、图片和票据内容的本地解析；Windows 可使用系统离线 OCR。
- **长期记忆**：保存预算习惯、交通偏好和节奏偏好，后续规划自动复用。
- **本地隐私**：会话、行程、附件索引和运行状态默认保存在本机 SQLite，不依赖外部数据库。

> 本项目提供交通和票务查询入口，不代替官方渠道，也不保证实时余票。出行前请核对 12306、航空公司或景区官方信息。

## 技术架构

```text
浏览器（原生 ES Modules + CSS 动画）
                  │
        HTTP API / SSE 流式响应
                  │
Node.js 服务（HTTP、意图识别、上下文、工具调用、确认流）
                  │
       本地 SQLite + 可选外部数据源
```

主要外部数据源：

- 天气：Open-Meteo；配置高德 Web 服务 Key 后启用高德天气。
- 地图与路线：OpenStreetMap、Photon、OSRM；高德用于公共交通与补充天气信息。
- 景点资料与图片：公开知识、Wikimedia 与公开影像来源。
- AI 对话：可选 Pollinations、智谱 GLM、通义千问、DeepSeek、OpenAI、SiliconFlow、Ollama 或任意 OpenAI 兼容服务。

## 快速开始

环境要求：**Node.js 22.13 或更高**。项目无需执行 `npm install`。

Windows 用户进入项目目录后双击 `start.bat`。也可以在终端运行：

```bat
node server/index.js
```

浏览器打开 <http://127.0.0.1:3000>。服务首次启动时会自动创建 `server/data/app.db`。

停止服务可关闭终端，或运行 `stop.bat` / `stop.ps1`。

## 配置

将 `server/.env.example` 复制为 `server/.env`，按需填写：

| 变量 | 作用 |
|---|---|
| `PORT`、`HOST` | 本地监听端口与地址 |
| `USE_MOCK` | 强制使用离线规则模式 |
| `LLM_PROVIDER`、`LLM_*` | 可选大模型及向量服务 |
| `OCR_MODE` | Windows OCR、大模型 OCR 或混合模式 |
| `AMAP_WEB_KEY` | 高德公共交通、路线与天气服务 |
| `DATA_DIR`、`DB_PATH` | SQLite 数据位置 |

未配置 `.env` 时默认使用本地规则、模板回复与 BM25 检索；核心规划功能仍可使用。真实 Key、数据库、日志、附件和备份均不应提交到 Git。

## 常用命令：

```bash
node server/index.js                 # 启动服务
npm run dev                          # Node.js watch 模式
node --test tests                    # 全量测试，数量与结果以真实输出为准
npm run eval                         # 离线评测
npm run smoke                        # 基础冒烟
npm run smoke:stream                 # SSE 流式验证
npm run smoke:workbench              # 工作台验证
npm run e2e:browser                  # 浏览器端到端验证
```

`start.bat` 与 `start.ps1` 会自动检查 Node.js 版本并处理系统代理。

## 项目目录

```text
server/              后端服务、意图识别、上下文、工具、数据库与地图能力
public/              前端页面、ES Modules 与主题样式
scripts/             评测、冒烟和浏览器 E2E 脚本
tests/               node:test 自动化测试与数据集
docs/                OpenAPI、部署、演示和评测文档
start.bat|start.ps1  一键启动
stop.bat|stop.ps1    一键停止
```

## 接口与开发约定

以下内容属于当前版本的接口兼容更新记录：

### 行程与当前上下文

- `/api/workbench` 支持 `currentTripId`，并返回 `workbench.currentTrip`。
- `PUT /api/current-trip` 用于“设为当前行程”；切换后页面回到规划工作区并显示新选择的行程。
- 行程日期可能显示为“日期待定”，过期行程显示为“已结束”。
- 当前行程同时影响对话、导航、天气、行李清单和行前提醒。

### 对话与列表

- `/api/messages` 对不存在或无权读取的会话返回 `conversation:null` 与空消息数组。
- `DELETE /api/conversations/{id}` 幂等，重复删除或不存在的记录返回 `deleted:false`。
- `ChatInput.message` 通过 `toMessageText` 收敛：数组递归拼接，对象依次读取 `text`、`content`、`message`、`value`。
- 列表接口默认 `limit=20`；知识检索默认 `topN=5`。

### 附件归属

附件归属通过 `ownerUserId` 判断。旧附件与历史附件采用受控兼容策略，详细规则见 `DEPLOY.md` 和 OpenAPI 文档。

接口实现与 `tests/docs-contract.test.js` 保持同步；完整路径、参数和响应结构见 `docs/openapi.yaml`。

## 文档

- [本地部署说明](DEPLOY.md)
- [OpenAPI 接口文档](docs/openapi.yaml)
- [项目文档](docs/项目文档.md)
- [演示流程](docs/演示流程.md)
- [自测报告](docs/self-test-report.md)

## 安全说明

- 仓库和交付包均不包含真实 API Key。
- 从 `server/.env.example` 创建本地 `.env`，该文件已被 `.gitignore` 排除。
- `server/data/`、`logs/`、`*.log`、附件和压缩包不进入源码仓库。
- 公网部署时请自行增加身份认证、访问控制和限流，不要直接暴露管理接口。
