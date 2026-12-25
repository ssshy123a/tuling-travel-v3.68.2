// 全局规则：能力边界与对外承诺的唯一事实来源
//
// 为什么需要这个文件：
//
// 这个项目反复出现同一类问题——系统声称能做某件事，实际做不到，或者
// 做的方式与用户预期不符。举几个真实发生过的：
//
//   1. 「帮我写一段python代码」→ 大模型回「当然可以！你想实现什么功能？」，
//      列了四类实现方向。系统根本没有写代码的能力，但没人告诉大模型。
//   2. 助手问「需要我帮你转成打印版PDF吗」→ 用户答「需要」→ 列了一遍清单。
//      系统不能生成 PDF，但提议里没写清楚。
//   3. aiTools() 默认把 trip.commit 暴露给大模型，只靠 agent.js 调用时
//      记得传 exclude。任何新调用点忘了传，大模型就能绕过确认直接写库。
//
// 共同根因：**能力边界只写在提示词里，或者散落在各调用点，没有一处是强制的。**
//
// 这个文件的职责：
//   CAPABILITIES  —— 声明系统真正能做什么（与 tools.catalog() 对齐，有测试校验）
//   LIMITS        —— 声明系统明确不做什么，以及为什么、替代方案是什么
//   FORBIDDEN_AI_TOOLS —— 绝不允许大模型直接调用的工具（写库类）
//   describeLimits / isOutOfScope —— 供意图层与回复层使用
//
// 规矩：**新增能力先改这里，再改实现。** 能力清单与工具表不一致时测试会失败。

/**
 * 系统真正能做的事。
 *
 * 每项必须对应一个真实实现：tool 为工具名（须存在于 tools.catalog()），
 * 或 handler 为 'intent' 表示走意图逻辑（如规划、调整）。
 * tests/global-rules.test.js 会校验 tool 字段确实存在。
 */
const CAPABILITIES = [
  {
    key: 'plan',
    label: '规划行程',
    example: '下周末去长沙两天，预算 800，不想太早起',
    handler: 'intent',
  },
  {
    key: 'weather',
    label: '查天气',
    example: '长沙周末下雨吗',
    tool: 'weather.get_forecast',
  },
  {
    key: 'packing',
    label: '行李清单',
    example: '帮我列一下要带什么',
    tool: 'packing.generate',
  },
  {
    key: 'reminder',
    label: '出发提醒',
    example: '帮我做出发提醒',
    tool: 'reminder.build',
  },
  {
    key: 'ticket',
    label: '票据解析',
    example: '解析票据 G1012 11月30日 长沙到广州 08:30-11:05 二等座 314元',
    tool: 'ticket.parse',
  },
  {
    key: 'calendar',
    label: '日历导出',
    example: '把行程导出到日历',
    tool: 'calendar.export',
  },
  {
    key: 'preference',
    label: '偏好合并',
    example: '合并偏好 小王：喜欢早起、美食；小李：不吃辣、不早起',
    tool: 'preference.merge',
  },
  {
    key: 'split_cost',
    label: '费用分摊',
    example: '600元 小王 小李 小张 分摊，小王先垫了600',
    tool: 'cost.split',
  },
  {
    key: 'knowledge',
    label: '知识检索',
    example: '长沙雨天有什么室内景点',
    tool: 'knowledge.search',
  },
  {
    key: 'place',
    label: '景点检索',
    example: '成都有什么好玩的',
    tool: 'map.search_place',
  },
  {
    key: 'webqa',
    label: '旅行知识问答',
    example: '大熊猫基地门票多少钱',
    tool: 'web.answer',
  },
  {
    key: 'budget',
    label: '预算估算',
    example: '帮我估算一下预算',
    tool: 'budget.estimate',
  },
  {
    key: 'adjust',
    label: '调整行程',
    example: '下午下雨，岳麓山还去吗',
    handler: 'intent',
  },
  {
    key: 'save',
    label: '保存行程',
    example: '就按这个保存',
    tool: 'trip.prepare_save',
  },
  {
    key: 'view',
    label: '查看已保存行程',
    example: '我的行程还在吗',
    handler: 'intent',
  },
];

/**
 * 系统明确不做的事。
 *
 * 用户问到时，回复层必须明确说「做不到」，并给出替代方案——
 * 不能让大模型自由发挥。这是 v3.21 定下的规矩，这里把它集中声明。
 *
 * patterns 用于意图层判定 out_of_scope；reply 用于回复层话术。
 */
const LIMITS = [
  {
    key: 'code',
    label: '写代码',
    patterns: [
      /写.{0,6}(?:代码|程序|脚本|函数|爬虫)/,
      /(?:python|java|javascript|typescript|sql|html|css|c\+\+|golang|rust|php|node\.?js)\b/i,
      /编程|debug|调试.{0,4}代码|正则表达式/i,
    ],
    reply: '我是旅行助手，不写代码。',
    alternative: '如果你在准备旅行，告诉我目的地和天数，我帮你排行程。',
  },
  {
    key: 'booking',
    label: '订票或退改签',
    patterns: [
      // 「帮我订一张明天去长沙的票」——动词和「票」之间可能隔很多字，
      // 用较宽的距离，别要求紧邻。
      /帮我.{0,6}(?:订|买|抢|退|改签)[^。？?\n]{0,16}(?:票|机票|车票|火车票|门票|酒店|房间|座位|座)/,
      /(?:订|买|抢|退|改签)[^。？?\n]{0,10}(?:机票|车票|火车票|门票|酒店|房间)/,
    ],
    reply: '我不能代订或退改签票务。',
    alternative: '你可以把已有票据的原文贴给我，我帮你解析出车次、时刻和座位；也能把行程导出成日历提醒你。',
  },
  {
    key: 'writing',
    label: '写作或翻译',
    patterns: [
      /翻译|(?:中译英|英译中|translate)/i,
      /写.{0,4}(?:作文|诗|小说|文案|简历|报告|论文)/,
      /做.{0,4}(?:作业|题目)/,
    ],
    reply: '我不写作文、简历这类内容，也不做翻译。',
    alternative: '如果是旅行相关的文案（比如行程说明），我可以帮你整理行程要点。',
  },
  {
    // 「大熊猫基地明天开门吗」「那家店周二休息吗」「排队要多久」
    // 这类问题问的是按小时变化的活信息，系统不可能知道。
    // 以前一律回「抱歉，我暂时没太理解这句话」——用户会觉得笨，
    // 但这其实不是「没听懂」，而是「听懂了但查不到」。
    // 诚实的回答必须包含三件事：明说查不到、给出核实渠道、说明后果。
    key: 'realtime',
    label: '实时信息',
    patterns: [
      /(?:开门|开放|营业|闭馆|闭园|休息)(?:吗|么|不)/,
      /(?:几点|什么时候)(?:开门|开园|开始|结束|关)/,
      /排队(?:要|得|需要)?(?:多久|多长时间|几分钟)/,
      /(?:人|游客)(?:多|少)(?:吗|不多|很多)/,
      /(?:需要|要|得)(?:提前)?(?:预约|订票|买票|抢票)(?:吗|么|不)/,
      /预约(?:吗|么|不)/,
      /有(?:没有)?(?:停车场|停车位)/,
      /(?:余票|还有票)(?:吗|么)/,
    ],
    reply: '景区的实时开放状态、排队时长、余票和停车情况我查不到——这些按小时变，我给出的任何数字都可能是错的。',
    alternative: '出发前一天看景区官方公众号或官网，或直接打景区电话确认；排队和停车看地图 App 的实时客流。这类信息一旦弄错，代价是白跑一趟。',
  },
  {
    // 「帮我叫个外卖」「明天股票会涨吗」「帮我查快递」「附近的银行在哪」
    // 这些和旅行毫无关系。以前没有规则覆盖，全靠大模型兜底判对；
    // 一旦没有 API Key（离线运行），就全部落到 unknown，
    // 用户看到的是「抱歉，我暂时没太理解这句话」——其实系统完全听得懂。
    key: 'unrelated',
    label: '与旅行无关的事',
    patterns: [
      /外卖|叫个?餐|点个?饭|送餐/,
      /股票|基金|理财|币价|汇率|黄金价/,
      /快递|包裹|物流单号/,
      /银行|办卡|贷款|转账|汇款/,
      /查一下(?:天气以外)/,
      /(?:点|叫|订)个?(?:外卖|车|出租|网约车)/,
    ],
    reply: '我是旅行助手，不管点外卖、股票、快递这些事。',
    alternative: '如果你在准备旅行，告诉我目的地和天数就行。',
  },
  {
    key: 'office',
    label: '生成文件',
    patterns: [/帮我.{0,4}(?:做|写|生成).{0,6}(?:ppt|excel|表格|海报|设计图)/i],
    reply: '我不能直接生成 PPT、Excel 或图片文件。',
    alternative: '行程可以导出成日历文件（.ics）导入手机；其他内容你可以复制对话内容自行排版。',
  },
  {
    key: 'export_file',
    label: '导出成 PDF/Word',
    patterns: [
      /(?:转成|导出成|生成|做成|保存成)[^？?。]{0,12}(?:pdf|word|excel|图片)/i,
      /(?:pdf|word|excel)[^？?。]{0,8}(?:吗|呢|？)/i,
    ],
    reply: '我只能把内容写在对话里，没法直接生成 PDF 或导出成文件。',
    alternative: '你可以复制内容到 Word 或备忘录里打印；行程也能导出成日历（.ics）导入手机。',
  },
];

/**
 * 绝不允许大模型直接调用的工具。
 *
 * 这些工具会写数据库。让大模型自己决定何时写库，等于把「用户确认」
 * 这一步交给模型判断——用户没点确认，行程就进库了。
 *
 * 关键：这个约束在 tools.aiTools() 内部强制生效，不依赖调用方传参。
 */
const FORBIDDEN_AI_TOOLS = ['trip.commit', 'trip.prepare_save'];

/**
 * 判断一句话是否落在「明确做不到」的范围内。
 *
 * @returns {{limit: object, reply: string, alternative: string}|null}
 */
function isOutOfScope(text) {
  const t = String(text || '');
  if (!t) return null;
  for (const limit of LIMITS) {
    if (limit.patterns.some((re) => re.test(t))) {
      return { limit, reply: limit.reply, alternative: limit.alternative };
    }
  }
  return null;
}

/** 生成「我能做的是这些」的清单文案 */
function describeCapabilities(prefix = '- ') {
  return CAPABILITIES.map((c) => `${prefix}${c.label}：${c.example}`);
}

/** 生成拒绝话术：明确说做不到 + 给替代方案 + 列能力清单 */
function refusalReply(text) {
  const hit = isOutOfScope(text);
  const lines = [];
  if (hit) {
    lines.push(`这个我帮不上忙——${hit.reply}`);
    lines.push(hit.alternative);
  } else {
    lines.push('这个我帮不上忙——我是旅行规划助手，只处理旅行相关的事。');
    lines.push('如果你在准备旅行，告诉我目的地和天数就行。');
  }
  lines.push('');
  lines.push('我能做的是这些：');
  lines.push(...describeCapabilities());
  return lines.join('\n');
}

/** 供测试与自检：返回能力清单里引用了但实际不存在的工具 */
function missingTools(catalogNames) {
  const set = new Set(catalogNames);
  return CAPABILITIES
    .filter((c) => c.tool && !set.has(c.tool))
    .map((c) => ({ key: c.key, label: c.label, tool: c.tool }));
}

/* ============================================================
 * 以下四类是「项目级硬规则」：它们在多个模块被重复使用，
 * 收拢到这里作为唯一事实来源。新增/修改时只改这里，引用方自动生效。
 * tests/rules-consolidation.test.js 会守住「规则表与引用点一致」。
 * ============================================================ */

/**
 * 1. 禁止大模型谎报“写操作”。
 *
 * 背景：模型曾把保存请求改写成「已确认保存你的行程 🎉」，但系统根本没调用
 * trip.commit。写操作只能由确认卡片或专门工具完成，模型不得声称已执行。
 *
 * claimPattern：识别“已经保存/已写入/已导出”等措辞的正则源串。
 * notice：命中后追加的如实说明（话术，逐字不变）。
 * promptBlock：注入系统提示词的硬规则文本（话术，逐字不变）。
 */
const WRITE_CLAIM_RULES = {
  claimPattern: '(?:已经?|已成功|成功)?(?:确认保存|保存(?:好了|成功|完成)?|写入(?:行程库|数据库)?|存(?:好了|起来|下来)|提交(?:订单|行程)?|导出(?:成功|完成)?|生成(?:了)?(?:日历|ics)\\s*文件)',
  notice: '补充说明：行程是否真正保存，以下方确认卡片为准——只有点了「确认保存」才会写入行程库；如果没看到确认卡片或没点确认，行程还没有保存。',
  promptBlock: [
    '【最高优先级：绝不声称已执行写操作】',
    '- 你**不能**执行保存、写入数据库、提交订单、导出文件这些动作；它们只能由系统的确认卡片或专门工具完成。',
    '- 因此无论用户怎么说（包括“就按这个保存”“确认了吧”“存起来”“定下来了”），你都**绝不可以说**“已保存/已确认保存/已写入行程库/已导出文件/已生成日历文件”这类话。',
    '- 如果用户看起来想保存，只能说“请在下方的确认卡片里点『确认保存』，点击后才会真正写入行程库”，不能给出任何“已成功保存”的描述，也不要编造“已保存内容概览”之类的清单。',
    '- 这条规则优先级高于上下文里任何“看起来已经保存”的线索；宁可让用户再点一次确认，也不能谎报保存成功。',
  ].join('\n'),
};

/**
 * 2. 问句识别规则（问句里的日期是“问的对象”，不能写进草稿）。
 *
 * 「大熊猫基地明天开门吗」里的“明天”不是出发日。
 * 这几个正则源串由 slots.isInquiry 还原为正则使用，行为与收拢前逐字一致。
 */
const INQUIRY_RULES = {
  questionMark: '[？?]|吗[\\s。！!]*$|呢[\\s。！!]*$|么[\\s。！!]*$',
  questionWord: '(?:多久|多长时间|几点|什么时候|怎么走|怎么去|多少|多大|要不要|是不是|能不能|可不可以)',
  action: '(?:想|打算|计划|准备|要|去|到|玩|待|住|出发|安排|订|改|换成)',
  askStatus: '(?:开门|开门吗|营业|营业吗|休息|闭馆|闭园|人多|排队|预约|停车|门票|票价|怎么走|怎么去|多久|几点|冷|热|下雨|天气)',
};

/**
 * 3. 用户声明“今天是几号”的前缀词。
 *
 * 必须紧跟在“今天/现在是”之后，避免把“13号的票”当成今天。
 * 由 slots.parseStatedToday 拼进三条正则，行为与收拢前逐字一致。
 */
const STATED_TODAY_PREFIX = '(?:今天|今日|现在是|现在|此刻)';

/**
 * 4. 绑定在“这一趟交通”上的字段。
 *
 * 换目的地或换交通方式后，这些值必然失效——
 * 「G1012 长沙到成都 08:30 到达 11:05」不能拿去当另一趟的信息。
 *
 * 不清 origin（出发地是常住地）与 destination/transport（偏好/目的地本身）。
 */
const TRIP_BOUND_FIELDS = ['ticketCode', 'departTime', 'arriveTime', 'seat', 'ticketPrice'];

/* ============================================================
 * 4b. 切换类变更的清理字段（单一事实来源）
 *
 * 用户换目的地、换交通方式、改出发日时，绑定在旧行程上的信息必须失效。
 * 这三处清理逻辑过去散在 workbench.applyPatch 与 agent.js 的重排分支，
 * 改一处漏一处——「换城市不清票」「改出发日还挂着旧票」都是这么来的。
 * 这里统一声明每类切换要清哪些字段，两个模块共用。
 *
 * 注意：origin（出发地）与 people（人数）是"人"的属性，任何切换都不清。
 * ============================================================ */
const SWITCH_CLEAR = {
  // 换目的地：票、派生数据（按旧城市算的景点天气日程行李）都作废
  destination: [
    ...TRIP_BOUND_FIELDS,
    'places', 'weather', 'itinerary', 'packItems', 'estimate',
    'timeWindows', 'dayTimes', 'dayPart', 'calendarReady', 'reminderReady',
  ],
  // 换交通方式：只作废那趟车的票，不清派生数据（去哪玩并不变）
  transport: [...TRIP_BOUND_FIELDS],
  // 改出发日（有票）：票作废，交通方式也要重选；派生数据保留
  startDate: [...TRIP_BOUND_FIELDS, 'transport'],
};

/**
 * 生成某类切换的清理补丁（字段 → 空值），供 applyPatch 与 nearbyChanges 共用。
 * 数值类 ticketPrice 清成 null，数组类清成 []，布尔标记清成 false，
 * 其余（含 transport）清成 null。
 *
 * @param {'destination'|'transport'|'startDate'} kind 切换类型
 * @returns {object} 可直接合并进草稿或 nearbyChanges 的补丁
 */
function switchClearPatch(kind) {
  const fields = SWITCH_CLEAR[kind] || [];
  const patch = {};
  // 数组类字段清成 []（原逻辑如此，不能改成 null，否则测试与前端都会出问题）
  const ARRAY_CLEAR = ['places', 'timeWindows', 'dayTimes', 'itinerary', 'packItems'];
  for (const key of fields) {
    if (ARRAY_CLEAR.includes(key)) patch[key] = [];
    else if (key === 'calendarReady' || key === 'reminderReady') patch[key] = false;
    else patch[key] = null;
  }
  return patch;
}

/* ============================================================
 * 5. 接入模型的全局规则
 *
 * 项目里共有五处调用大模型：主对话、工具路由、意图分类、下一步建议、OCR。
 * 它们过去各自写提示词，通用硬规则（不谎报写操作、不编造事实、不用 Markdown
 * 标题）散在各处——新加的调用点很容易漏掉，于是出现「模型谎报已保存」
 * 「编造开放时间」这类问题。
 *
 * 这里把这些通用硬规则集中声明，任何模型提示词都通过 modelSystemRules()
 * 注入，规则只定义一次。各调用点仍可保留自己的场景专属说明（比如主对话的
 * 「理解上下文」、意图分类的意图清单），但通用规则统一从此处来。
 * ============================================================ */
const MODEL_GLOBAL_RULES = {
  // 写操作规则复用 WRITE_CLAIM_RULES.promptBlock，绝不重复定义第二份。
  noFalseWriteClaim: WRITE_CLAIM_RULES.promptBlock,

  // 事实纪律：只按工具/上下文给的事实回答，不编数字；查不到就明说。
  factDiscipline: [
    '【事实纪律：不编造】',
    '- 事实中的数字、日期、金额、车次必须原样保留，不得编造或篡改；天气、票价、营业时间、预约状态若事实中未给出，不要断言，标注为建议或提醒核实。',
    '- 对按小时变化的实时信息（开放状态、排队、余票、库存），如实说“查不到”，并给出官方核实渠道——给一个错的数字比说“不知道”更危险。',
    '- 往返交通费高度依赖出发地：用户没说从哪里出发时，绝不能编一个固定交通费（如“高铁往返400元”）；应说明交通费未计入，并询问出发地。只有用户明确说过出发地，才据此估算交通费。',
    '- 用你自己的知识（训练数据）回答旅行问题时，不要说“我已联网查询/刚查到”——你没有联网。信息来源由系统统一标注；涉及营业时间、票价、是否开放等会变的信息，提醒用户以官方渠道核实。',
    '- 不要主动提议"需要我帮你查高铁/航班时刻、票价、余票吗"这类事——这些实时信息你查不到。用户真问了就如实说明查不到并给官方核实渠道，不要先答应再让用户失望。',
  ].join('\n'),

  // 输出里不要用 Markdown 标题符号（前端会把 ### 当字面量显示）。
  noMarkdownHeading: '【输出格式】不要用 ### 等 Markdown 标题符号；用自然语言小标题或短句即可。',
};

/**
 * 按模型场景返回应注入的全局规则文本块。
 *
 * 默认所有场景都注入全部三条通用规则，包括“禁止谎报写操作”。
 * 例外：OCR 只做文字识别，不会保存/导出，且要求纯 JSON 输出，
 * 因此只注入事实纪律，不注入写操作规则与 Markdown 规则（避免污染 JSON）。
 *
 * @param {string} scene 场景：chat | tool_route | intent | suggest | ocr
 * @returns {string} 可直接拼进 system 提示词的规则块（空行分隔）
 */
function modelSystemRules(scene = 'chat') {
  if (scene === 'ocr') return MODEL_GLOBAL_RULES.factDiscipline;
  return [
    MODEL_GLOBAL_RULES.noFalseWriteClaim,
    MODEL_GLOBAL_RULES.factDiscipline,
    MODEL_GLOBAL_RULES.noMarkdownHeading,
  ].join('\n\n');
}

module.exports = {
  CAPABILITIES,
  LIMITS,
  FORBIDDEN_AI_TOOLS,
  WRITE_CLAIM_RULES,
  MODEL_GLOBAL_RULES,
  modelSystemRules,
  INQUIRY_RULES,
  STATED_TODAY_PREFIX,
  TRIP_BOUND_FIELDS,
  SWITCH_CLEAR,
  switchClearPatch,
  isOutOfScope,
  describeCapabilities,
  refusalReply,
  missingTools,
};
