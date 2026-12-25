// 意图识别（当前线上链路）：规则 → 上下文改写 → 守卫 → 可选大模型兜底。
// 说明：朴素贝叶斯（modelClassify，字符 n-gram）是 v3.1 之前的历史算法，仅保留用于离线评测对比与状态面板展示，
// 不参与线上意图判断；recognize 不再调用 modelClassify，返回的 modelScores 恒为 {}。
const { TRAIN } = require('./seed/intent-train');
const { normalize, extractSlots, CITY_NAMES } = require('./slots');
const guard = require('./intent-guard');
const llm = require('./llm');
const rules = require('./rules');

const { checkIntent, hasTicketContent } = guard;

const INTENTS = {
  plan_trip: '规划或安排旅行行程',
  adjust_trip: '调整已有行程、询问替代方案',
  generate_packing_list: '生成或检查行李清单',
  query_weather: '查询目的地天气、气温、降雨',
  save_trip: '确认并保存当前行程',
  view_trips: '查看已保存的行程',
  open_trip: '打开某个已保存行程继续编辑',
  cancel_save: '取消保存行程',
  delete_draft: '删除当前未保存的草稿',
  chitchat: '问候、感谢、询问助手能力',
  feedback: '旅行后的感受、偏好与习惯反馈',
  // 「听懂了，但这不是我能做的」——和「没听懂」必须分开。
  // 以前两者都是 unknown，交给大模型后就自由发挥了：
  // 用户说「帮我写一段python代码」，大模型回「当然可以！不过你想实现什么功能呢」，
  // 还列了四类实现方向——完全无视系统边界。
  out_of_scope: '明确超出旅行助手能力范围（写代码、订票、翻译等）',
  unknown: '无法识别这句话的意思',
};

const RULE_RULES = [
  {
    // 「明确超出范围」要排在所有规则前面：这类请求往往顺带提到旅行
    //（「帮我写个查天气的 python 脚本」），不能让 plan_trip 的「查天气」抢走。
    // 必须比 plan_trip 早，否则会先被当成规划。
    //
    // 具体规则不在这里写死，统一由 rules.LIMITS 提供——
    // 那里同时给了拒绝话术和替代方案，回复层要用同一份定义，
    // 两处各写一份必然走偏（v3.21 之前就是这样）。
    intent: 'out_of_scope',
    confidence: 0.95,
    patterns: require('./rules').LIMITS.flatMap((l) => l.patterns),
  },
  {
    // 「删除草稿」是明确要清空当前草稿——和「取消保存」（不写库但保留草稿）不同。
    // 用户说「删除草稿」时期望草稿真的没了，不能回「草稿还留着」。
    intent: 'delete_draft',
    confidence: 0.97,
    patterns: [
      /(?:删除|删掉|清空|清掉|移除|丢弃|不要了?)\s*(?:当前)?\s*(?:这份)?\s*草稿/,
      /(?:草稿|草稿箱)\s*(?:删除|删掉|清空|清掉|不要了)/,
    ],
  },
  {
    // 「取消保存」「算了不保存了」是明确拒绝，要排在所有规则最前面，
    // 否则会被 adjust_trip 的「改成/算了」或 save_trip 的「保存」抢走。
    // 注意：裸「算了」不能算——「算了还是去重庆吧」是在换目的地，不是取消。
    intent: 'cancel_save',
    confidence: 0.96,
    patterns: [
      /取消(?:保存|存|这次保存)|不(?:用|要|必)?(?:保存|存|记)(?:了|啦|吧)?$|别存|先不存|暂不保存|不要保存|不存了/,
      /^(?:算了|罢了)(?:[，,、\s]*(?:不|别)(?:保存|存|记).*)?$/,
    ],
  },
  {
    intent: 'save_trip',
    confidence: 0.97,
    patterns: [/保存|存下|存到|存成|记到|记下来|写入|就按这个|就这个|不用改了|不改了|确认保存|这版可以|这个方案可以|直接存|就定这版|存起来|保存到账户/],
    // 「算了不保存了」「不用存了」是在拒绝保存，不能当成要保存
    negativePatterns: [/不(?:用|要|必)?(?:保存|存|记)|算了|别存|取消(?:保存)?|先不存|暂不保存/],
  },
  {
    intent: 'generate_packing_list',
    confidence: 0.95,
    patterns: [/行李|带什么|带哪些|要带|清单|打包|收拾|装备|漏带|行李箱|泳衣|充电宝|常备药|多厚的衣服|怎么装|准备.*(什么|哪些)|带.*(衣服|药|装备)|已带好|带好.{0,16}(?:身份证|证件|衣物|物品)|检查.{0,6}行李|行李.{0,6}检查/],
  },
  {
    intent: 'feedback',
    confidence: 0.9,
    patterns: [/下次.*(轻松|早|晚|清淡|控制|少|住得|舒服|别太省)|这次.*(太赶|太累|满意|失望|开心|一般|体验|酒店|住|排队|没睡)|体验.*(不错|一般|不好)|安排得.*(好|不错)|下次还找|下次还来|很累|太赶了|预算.*(超|不够)|以后.*(都|就|不想|不跟)|更喜欢|挺满意|整体.*(满意|不错)/],
  },
  {
    intent: 'adjust_trip',
    confidence: 0.93,
    patterns: [/还去吗|还适合|还能去|要不要改|要不要换|怎么改|调整|改一下|换个|换一个|替代|取消|延误|关门|约不上|约满|临时|少安排|挪到|改到|退票|走不动|降温|太热|改到晚上/],
  },
  {
    // 查看已保存的行程。必须排在 plan_trip 之前：
    // 打开某个已保存行程继续编辑（线上旅行产品常见操作）
    // 必须在 view_trips 之前：「打开行程 #3」是编辑，不是「查看行程列表」。
    intent: 'open_trip',
    confidence: 0.95,
    patterns: [
      /(?:打开|继续编辑|切换到|接着改|编辑)(?:已保存的?)?行程?\s*#?\s*\d+/,
      /(?:打开|继续编辑|切换到|接着改)(?:已保存的?)?(?:成都|上海|北京|广州|重庆|杭州|西安|厦门|长沙|南京|苏州|武汉|深圳|天津|青岛|大连|昆明|大理|丽江|桂林|三亚|哈尔滨|沈阳|济南|郑州|合肥|福州|南昌|贵阳|兰州|银川|西宁|乌鲁木齐|拉萨|呼和浩特|石家庄|太原|长春|海口|无锡|宁波|温州|珠海|中山|佛山|东莞|泉州|洛阳|扬州|镇江|常州|徐州|烟台|威海|淄博|唐山|秦皇岛|邯郸|保定|廊坊|张家口|承德|沧州|衡水|邢台|株洲|湘潭|衡阳|岳阳|常德|张家界|郴州|益阳|邵阳|怀化|娄底|湘西|永州|宜昌|襄阳|荆州|黄冈|孝感|荆门|鄂州|随州|咸宁|黄石|十堰|恩施)[^，。]{0,8}行程/,
    ],
  },
  {
    // plan_trip 的 pattern 里有裸「行程」，会把「我的行程还在吗」当成新建规划，
    // 于是用户刚保存完行程来问一句，反而被要求重新提供目的地。
    intent: 'view_trips',
    confidence: 0.92,
    patterns: [
      /(?:还作数|还算数|还算吗|还管用|还靠谱|还生效|还做数|算数|还有效|还作准|算不算|作数吗)|(?:下周|这周|上次|那个).{0,10}(?:行程|旅行|计划).{0,6}(?:还作数|算数|还有效|还在|在吗)/,
      /(?:我的|我|查看|看看|看下|看一下|列出|列一下|显示)?\s*(?:已保存的?|保存的|之前的?|刚才的?|我的)\s*(?:行程|旅行|计划)(?:还在|在吗|呢|是什么|有哪些|在哪|多少|几个|列表|记录)/,
      /(?:我的|我|查看|看看|看下|看一下|列出|列一下|显示)\s*(?:行程|旅行|计划)(?:列表|记录|列表吗)?$/,
      /(?:行程|旅行|计划)\s*(?:还在|在吗|呢|保存了|存了吗|存上了|有没有保存|有吗)/,
      /(?:我|我的)\s*(?:有|存了|保存了|订了)?\s*(?:哪些|几个|多少)\s*(?:行程|旅行|计划)/,
      /(?:查看|看看|看下|看一下|显示)\s*(?:我的)?\s*(?:行程|旅行|计划)(?:库|列表|记录)?$/,
    ],
  },
  {
    // 修改行程天数/预算/人数 → 重新规划（让草稿同步更新，保持信息连贯）
    intent: 'plan_trip',
    confidence: 0.9,
    patterns: [/改成\s*\d+\s*天|改成\s*[一二两三四五六七八九十]+\s*天|改为\s*\d+\s*天|改成.{0,4}天|多待.*天|少待.*天|增加一天|减少一天|预算改成|预算改为|改成.{0,6}元|人数改成|改成\d+人|(?:再)?多(?:加|来|带)\s*(?:\d+|[一二两三四五六七八九十]+)\s*(?:个)?人|少(?:去|来|带)\s*(?:\d+|[一二两三四五六七八九十]+)\s*(?:个)?人|加一个人|减一个人/],
  },
  {
    intent: 'query_weather',
    confidence: 0.94,
    patterns: [/天气|下雨|降雨|气温|温度|多少度|几度|冷不冷|热不热|刮风|风大|台风|晴天|阴天|紫外线|适合爬山/],
  },
  {
    intent: 'chitchat',
    confidence: 0.9,
    patterns: [
      /^(你好|您好|hi|hello|hey|在吗|在不在|嗨|哈喽|早上好|上午好|中午好|下午好|晚上好|晚安|谢谢|谢谢啦|感谢|辛苦了|再见|拜拜|goodbye)[!！。,.，~～\s呀啊哦]*$/i,
      /你是谁|你都能干什么|你能做什么|你会什么|介绍.*自己|真人|机器人|你是\s*ai|是不是\s*ai/i,
      /聊.*旅行|旅行.*聊/,
    ],
  },
  {
    intent: 'plan_trip',
    confidence: 0.88,
    patterns: [/规划|行程|攻略|路线|安排|几天|两日游|三日游|四日游|怎么玩|去哪里玩|去.*玩|旅行|旅游|出游|预算.*(够|多少|够不够)|帮我.*(计划|安排)|(?:待|住|玩)\s*(?:\d+|[一二两三四五六七八九十]+)\s*天|找个.*地方.*(?:玩|待|住)|(?:估算|算算|算一下|核算|估一下).{0,4}预算|预算.{0,4}(?:估算|算算|核算|估一下)/],
  },
];

// ---------- 历史算法（仅离线评测对比 / 状态面板展示，不参与线上判断）：字符 n-gram 朴素贝叶斯 ----------
function tokenize(text) {
  const t = normalize(text).toLowerCase();
  const tokens = [];
  const latin = t.match(/[a-z0-9]+/g) || [];
  tokens.push(...latin);
  const segs = t.match(/[\u4e00-\u9fa5]+/g) || [];
  for (const seg of segs) {
    if (seg.length <= 4) tokens.push(`W:${seg}`);
    for (let i = 0; i < seg.length - 1; i += 1) tokens.push(seg.slice(i, i + 2));
    for (let i = 0; i < seg.length - 2; i += 1) tokens.push(`3:${seg.slice(i, i + 3)}`);
  }
  return tokens;
}

function buildModel(samples) {
  const classes = Object.keys(INTENTS);
  const docs = classes.reduce((acc, c) => { acc[c] = 0; return acc; }, {});
  const tokenTotals = {};
  const counts = {};
  const vocab = new Set();
  classes.forEach((c) => { counts[c] = new Map(); tokenTotals[c] = 0; });

  for (const sample of samples) {
    if (!counts[sample.intent]) continue;
    docs[sample.intent] += 1;
    for (const token of tokenize(sample.text)) {
      vocab.add(token);
      const map = counts[sample.intent];
      map.set(token, (map.get(token) || 0) + 1);
      tokenTotals[sample.intent] += 1;
    }
  }
  return { classes, docs, counts, tokenTotals, vocabSize: vocab.size, totalDocs: samples.length };
}

const MODEL = buildModel(TRAIN);

function modelClassify(text) {
  const tokens = tokenize(text);
  if (!tokens.length) return { intent: 'unknown', confidence: 0.2, scores: {} };
  const V = MODEL.vocabSize;
  const logScores = {};
  for (const c of MODEL.classes) {
    const prior = Math.log((MODEL.docs[c] + 1) / (MODEL.totalDocs + MODEL.classes.length));
    const denom = MODEL.tokenTotals[c] + V;
    let ll = prior;
    for (const token of tokens) {
      const count = MODEL.counts[c].get(token) || 0;
      ll += Math.log((count + 1) / denom);
    }
    // 按 token 数归一，避免长句过度自信
    logScores[c] = ll / Math.max(tokens.length, 1);
  }

  const values = Object.values(logScores);
  const max = Math.max(...values);
  const T = 0.14;
  let sum = 0;
  const probs = {};
  for (const c of MODEL.classes) {
    probs[c] = Math.exp((logScores[c] - max) / T);
    sum += probs[c];
  }
  for (const c of MODEL.classes) probs[c] /= sum;
  const sorted = Object.entries(probs).sort((a, b) => b[1] - a[1]);
  return { intent: sorted[0][0], confidence: Number(sorted[0][1].toFixed(4)), scores: probs };
}

// 行程微调表达：已有草稿时优先当作“在原行程上改”，而不是重新规划。
// 注意「第N天」单独出现是“询问某天安排”，不是修改，必须带修改动词才算微调。
const REVISE_PATTERN = /改成\s*\d+\s*天|改成\s*[一二两三四五六七八九十]+\s*天|改为\s*\d+\s*天|多待.*天|少待.*天|增加一天|减少一天|预算\s*(?:改成|改为|调到)|改成\s*\d+\s*元|人数改成|换一天|挪到|改到|推迟|提前|改成.{0,3}\d{1,2}\s*[月/-]|改到.{0,3}\d{1,2}\s*[月/-]|改到(?:下周|下周末|这周末|明天|后天|今天)|改期|换个时间|换个日期|第[一二三四五六七八九十\d]+\s*天[^，。]{0,10}(?:换成|改成|改到|挪到|不要|去掉|调整|不去)|(?:换|改|挪|删|去掉)[^，。]{0,8}第[一二三四五六七八九十\d]+\s*天/;

// 纯查询当前行程（不改动）：第几天去哪、当天怎么安排
const ITINERARY_QUERY_PATTERN = /第\s*(?:\d+|[一二三四五六七八九十]+)\s*天|Day\s*\d+|当天|那几天|这几天|行程怎么|怎么安排的|几点出发|几点到/;

// 明确指向行程中的某一天：属于在原行程上微调/查看，不是重新规划
const DAY_REF_PATTERN = /第\s*(?:\d+|[一二三四五六七八九十]+)\s*天|Day\s*\d+/i;

// 在询问「已有的行程」，而不是要新建一份。
// 「我的行程还在吗」「我有哪些行程」「之前那个行程呢」都属此类。
// 这类说法命中 plan_trip 的裸「行程」后会被当成新建规划，反过来问目的地。
const ASK_EXISTING_TRIP_PATTERN = /还作数|还算数|还算吗|还管用|还靠谱|还生效|还做数|算数|还有效|还作准|算不算|作数吗|(?:我的|我|已保存|保存的|之前|刚才|之前那个|下周|这周|上次|那个).{0,10}(?:行程|旅行|计划)(?=.{0,8}(?:还作数|算数|还有效|还在|在吗|呢|有哪些|几个|保存了|存了吗))|(?:行程|旅行|计划)(?:还在|在吗|呢|保存了|存了吗|有哪些|有几个)/;

// 已有行程时的“征求意见/确认”句式：在讨论而不是重排整条行程
const CONSULT_PATTERN = /还作数|算数|还有效|还作准|算不算|可以吗|行吗|可行吗|来得及|赶得上|合适吗|好不好|怎么样|要不要|能不能|是否可以|会不会|那天|当天|这个点/;

// 行程中断/提前返程：用户不是要订票，而是告诉你要改变已有行程。
// 例如「我走错飞机票了明天就得回去」「改签了明天就得回去」「行程要提前结束」
// 这类说法含“机票/票”字样，若按票据解析会答非所问，必须优先判为 adjust_trip。
// 注意：「改签/退票」本身可能只是在问费用（“退票要多少钱”），那是超范围问题，
// 不能算行程变更。所以这类词必须和“得回去/提前结束”这种变更语义同时出现才算数。
// 「提前一天返程」「提前两天回去」这类中间带数量的说法也要认——
// 以前只认「提前返程」，用户在中间加了「一天」，整条规则失配，
// 于是只给建议不改草稿，回复说"2天1晚"、工作台还是3天。
const TRIP_DISRUPT_PATTERN = /(?![\s\S]*(?:建议|攻略|推荐|意见|怎么安排|怎么玩|合适吗|值不值))(?:(?:得|要|必须|只能|只好|需要)\s*(?:提前)?\s*(?:回去|返回|回来|回家|返程|结束)|提前\s*(?:\d+|[一二两三四五六七八九十]+)?\s*天?\s*(?:回去|返回|回来|返程|结束|走|回)|行程\s*(?:要|得)?\s*(?:提前|缩短|压缩|取消|结束)|(?:走错|买错|订错|弄错|改签|误机|赶不上|来不及|临时有事|突然有事|有急事)[^。！？]{0,12}(?:回去|返回|回来|返程|结束|提前))/;

// 只补充/修改单个字段的表达：已有草稿时应就地更新，而不是重排整条行程。
// 例如「我坐飞机去」「我们是2个人」「从北京出发」「预算4000」「喜欢拍照」
const SLOT_ONLY_PATTERN = new RegExp([
  // 交通方式
  '^\\s*(?:我|我们)?\\s*(?:打算|准备|想)?\\s*(?:坐|乘|搭|走)?\\s*(?:高铁|动车|飞机|机票|火车|自驾|开车|大巴|客车)\\s*(?:去|走|出发|过去)?\\s*(?:吧|了)?\\s*$',
  // 人数（允许“我们是2个人”“一共3位”）
  '^\\s*(?:我们|我)?\\s*(?:一共|总共|是|有)?\\s*(?:\\d+|[一二两三四五六七八九十]+)\\s*(?:个|位)?\\s*人\\s*(?:一起|出行|同行|去)?\\s*(?:吧|了)?\\s*$',
  '^\\s*(?:一共|总共|我们)?\\s*(?:\\d+|[一二两三四五六七八九十]+)\\s*(?:个|位)\\s*(?:人|成人|大人)?\\s*(?:吧|了)?\\s*$',
  // 出发地
  '^\\s*(?:我|我们)?\\s*(?:打算|准备|想)?\\s*从\\s*[\\u4e00-\\u9fa5]{2,8}\\s*(?:出发|走|过去|飞|坐)\\s*(?:吧|了)?\\s*$',
  '^\\s*出发地\\s*[:：]?\\s*[\\u4e00-\\u9fa5]{2,8}\\s*$',
  // 目的地变更（允许中间有逗号/语气词）
  '^\\s*(?:算了|不如|要不|还是|那|就)?\\s*[，,、]?\\s*(?:我们|我)?\\s*(?:还是|就|不如)?\\s*(?:改|换|转)(?:成|去|到|为|回)\\s*[\\u4e00-\\u9fa5]{2,8}\\s*(?:吧|了)?\\s*$',
  '^\\s*(?:行|好|好的|嗯|可以|对|那|算了|不如|要不|还是)[，,、\\s]*\\s*(?:算了|不如|要不|还是|那)?\\s*[，,、]?\\s*(?:我们|我)?\\s*(?:还是|就|不如)?\\s*(?:去|到|回)\\s*[\\u4e00-\\u9fa5]{2,8}\\s*(?:吧|了)?\\s*$',
  // 同行人（「我老婆也去」「加上我妈」「爸妈一起去」「孩子也一起」）
  // 真实用户不说「再加1个人」，而是直接说谁也要去。
  // 不认这类说法的话，它们会落到 chitchat，草稿里的人数永远不变。
  '^\\s*(?:对了|另外|还有|再)?\\s*(?:我|我们)?\\s*(?:的)?\\s*(?:老婆|妻子|媳妇|太太|老公|丈夫|先生|孩子|儿子|女儿|娃|小孩|爸爸|妈妈|爸|妈|父亲|母亲|爸妈|父母|爹妈|双亲|朋友|同事|同学)\\s*(?:也|都|一起|跟着)?\\s*(?:要|会|想)?\\s*(?:去|来|一起|同行|随行)\\s*(?:吧|了)?\\s*$',
  // 「对了还有我老婆」这类省略动词的说法：引导词 + 人物词即可。
  // 必须含人物词，否则「还有别的吗」这种追问会被误判成加人。
  // 允许「对了」后面再跟一个「还有/另外」。
  '^\\s*(?:对了|另外|还有|再加|加上|带上|还要带)\\s*(?:对了|另外|还有|再加|加上|带上)?\\s*(?:我|我们)?\\s*(?:的)?\\s*(?:老婆|妻子|媳妇|太太|老公|丈夫|先生|孩子|儿子|女儿|娃|小孩|爸爸|妈妈|爸|妈|父亲|母亲|爸妈|父母|爹妈|双亲|朋友|同事|同学)\\s*(?:也去|也要去|一起去|去|一起)?\\s*(?:吧|了)?\\s*$',
  '^\\s*(?:加上|带上|再加|还要带)\\s*(?:我|我们)?\\s*(?:的)?\\s*[\\u4e00-\\u9fa5]{1,4}\\s*(?:吧|了)?\\s*$',
  // 预算
  '^\\s*(?:预算|花费|钱)\\s*(?:改成|改为|调到|是|大概|约|有)?\\s*(?:\\d+|[一二两三四五六七八九十]+)\\s*(?:元|块|千|万|k|K)?\\s*$',
  '^\\s*(?:预算|花费)\\s*(?:\\d+|[一二两三四五六七八九十]+)\\s*(?:元|块|千|万|k|K)?\\s*(?:吧|了)?\\s*$',
  // 纯偏好陈述（“我不吃辣”“喜欢拍照和美食”“不想太早起”）
  '^\\s*(?:我|我们)?\\s*(?:比较|很|挺|特别|有点)?\\s*(?:不|别)?\\s*(?:喜欢|偏好|爱|想要|想|吃|要)\\s*[\\u4e00-\\u9fa5、，,]{2,16}\\s*$',
  '^\\s*(?:我|我们)?\\s*(?:不想|不要|不爱|不吃|不喝|不能吃)\\s*[\\u4e00-\\u9fa5、，,]{1,12}\\s*$',
].join('|'), 'i');

// 已有草稿时的偏好改写/否定：哪怕句子不是“喜欢X”的严格形状，也要进入调整流程。
const PREFERENCE_CHANGE_PATTERN = /(?:我现在|现在|以后|从今天起).{0,8}(?:不(?:再)?吃|不吃|不(?:再)?喜欢|改成|改为|喜欢|偏好)|(?:改成|改为|换成).{0,4}(?:喜欢|偏好|清淡|自然|慢)|(?:节奏|口味|偏好).{0,4}(?:改|变|慢|清淡|辣)/;

function ruleClassify(text) {
  const t = normalize(text);
  for (const rule of RULE_RULES) {
    // 否定表达优先：命中了 negativePatterns 就跳过这条规则，
    // 「算了不保存了」不能被 save_trip 的「保存」命中。
    if (Array.isArray(rule.negativePatterns) && rule.negativePatterns.some((re) => re.test(t))) continue;
    if (rule.patterns.some((re) => re.test(t))) {
      return { intent: rule.intent, confidence: rule.confidence, source: 'rule' };
    }
  }
  return null;
}

function validateLlmIntent(data) {
  if (!data || typeof data !== 'object') return null;
  const intent = String(data.intent || '').trim();
  if (!INTENTS[intent]) return null;
  const confidence = Number(data.confidence);
  return {
    intent,
    confidence: Number.isFinite(confidence) ? Math.max(0.3, Math.min(0.99, confidence)) : 0.6,
    source: 'llm',
  };
}

async function llmClassify(text, ruleSlots) {
  if (!llm.isEnabled()) return null;
  const messages = [
    {
      role: 'system',
      content: `你是旅行助手的意图分类器。可选意图：${Object.entries(INTENTS).map(([k, v]) => `${k}=${v}`).join('；')}。
只输出 JSON，不要输出解释。格式：{"intent":"plan_trip","confidence":0.0,"reason":"简短原因"}。
判断原则：用户想规划/安排/改期旅行→plan_trip；行程中因天气或突发情况要替代/调整→adjust_trip；问天气→query_weather；问带什么→generate_packing_list；明确要保存→save_trip；旅行后的感受或偏好→feedback；问候/能力→chitchat；订票、退票、写代码等超出范围→unknown。

${rules.modelSystemRules('intent')}`,
    },
    { role: 'user', content: `用户输入：${text}\n规则已抽取槽位：${JSON.stringify(ruleSlots || {})}` },
  ];
  try {
    const res = await llm.chatJSON(messages, { maxTokens: 300, temperature: 0.1 });
    return validateLlmIntent(res.data);
  } catch (e) {
    return null;
  }
}

function needClarifyFor(intent, slots) {
  if (intent === 'plan_trip' && !slots.destination) return true;
  if (intent === 'query_weather' && !slots.destination) return true;
  if (intent === 'generate_packing_list' && !slots.destination && !slots.days) return true;
  return false;
}

function slotPlanOverride(text, slots, chosen, hasRule) {
  const ticketWords = /机票|车票|火车票|酒店|民宿|门票预订|订[^，。]{0,20}票|买[^，。]{0,20}票|退[^，。]{0,20}票/;
  // 票据词只在“确实在说票”时才算数：
  //   - 「我走错飞机票了明天就得回去」是行程中断的叙述
  //   - 「帮我规划一下，也可以上传票务截图」是在描述功能/问能力，句里没有票据内容
  // 这两种都不能因此放弃槽位提升、也不能交给票据解析。
  const talksAboutTicket = ticketWords.test(text)
    && !TRIP_DISRUPT_PATTERN.test(text)
    && !(/(?:可以|支持|也能|还能|能够|能|可).{0,6}(?:上传|传|发|贴|粘贴|识别|解析).{0,6}(?:票|截图|图)/.test(text)
      || /(?:上传|传|发|贴|粘贴|识别|解析).{0,4}(?:票|截图).{0,4}(?:吗|呢|？|\?)/.test(text)
      || /(?:能不能|可不可以|是否|支持不支持).{0,8}(?:票|截图)/.test(text));
  const travelVerb = /去|到|飞|前往|出发/;
  if (hasRule || !slots.destination || talksAboutTicket) return chosen;
  if (chosen.intent !== 'unknown') return chosen;
  const strongPlan = slots.days || slots.budget;
  const weakPlan = slots.startDate && travelVerb.test(text);
  if ((strongPlan || weakPlan) && !['query_weather', 'adjust_trip', 'save_trip', 'generate_packing_list'].includes(chosen.intent)) {
    return { intent: 'plan_trip', confidence: strongPlan ? 0.86 : 0.78, source: 'slot-rule' };
  }
  return chosen;
}

async function recognize(text, options = {}) {
  const slots = extractSlots(text);
  const rule = ruleClassify(text);

  let chosen;
  if (rule) {
    chosen = { intent: rule.intent, confidence: rule.confidence, source: 'rule' };
  } else {
    // 规则未命中时不再用本地朴素贝叶斯乱猜：
    // 有真实大模型就交给它判断，没有则标记 unknown 让上层追问。
    chosen = { intent: 'unknown', confidence: 0.3, source: 'no-rule' };
  }

  // 槽位规则兜底：目的地 + 天数/预算/出发动词，通常是在提规划需求
  chosen = slotPlanOverride(text, slots, chosen, Boolean(rule));

  // 已有行程时的偏好改写/否定（“我现在不吃辣了”“改成喜欢自然风景”“节奏改慢一点”）
  // 不是新建规划，也不能落到 unknown 丢给用户追问。
  if (options.hasDraft && Array.isArray(slots.preferences) && slots.preferences.length
      && !['save_trip', 'query_weather', 'generate_packing_list', 'feedback', 'delete_draft', 'cancel_save'].includes(chosen.intent)
      && (chosen.intent === 'unknown' || PREFERENCE_CHANGE_PATTERN.test(normalize(text)))) {
    chosen = { intent: 'adjust_trip', confidence: Math.max(chosen.confidence, 0.85), source: 'preference-adjust' };
  }

  // 已有行程时，“改成N天/预算改成/换一天”属于在原行程上微调，
  // 归到 adjust_trip 才能接上上一版安排、给出改动最小的相近方案。
  if (options.hasDraft && REVISE_PATTERN.test(normalize(text))) {
    chosen = { intent: 'adjust_trip', confidence: Math.max(chosen.confidence, 0.9), source: 'revise-rule' };
  }
  // 已有行程时，“第三天去哪/第2天下午干什么/第三天安排室内”是在说某一天，
  // 属于在原行程上微调或查看，不是重排整条行程。
  // 这里不看 rule 是否命中：「安排」这类词很容易把“第三天安排室内”判成规划。
  if (options.hasDraft && DAY_REF_PATTERN.test(normalize(text))
    && chosen.intent !== 'adjust_trip') {
    chosen = { intent: 'adjust_trip', confidence: Math.max(chosen.confidence, 0.8), source: 'itinerary-query' };
  }
  // 其余查询当前行程的说法（几点出发/行程怎么安排）只在规则没给出其它明确意图时生效
  if (options.hasDraft && !rule && ITINERARY_QUERY_PATTERN.test(normalize(text))
    && chosen.intent !== 'adjust_trip') {
    chosen = { intent: 'adjust_trip', confidence: Math.max(chosen.confidence, 0.8), source: 'itinerary-query' };
  }
  // 已有行程时的“询问/征求意见”句式（…可以吗/来得及吗/行不行）：属于讨论而不是重排行程。
  // 例如“今晚8点出发可以吗”含日期/时段槽位，会被当成规划并重写整条行程。
  // 「把交通改成高铁」「交通方式换成飞机」是调整交通（A4）
  if (options.hasDraft && /^(?:把)?(?:交通|交通方式|出行方式)\s*(?:改成|换成|改为|换为|改为)/.test(normalize(text))) {
    return { intent: 'adjust_trip', confidence: 0.9, source: 'transport-adjust' };
  }
  // 「加一天/少一天/再加一天/减少一天/加两天」归入调整意图（配合 slots.daysDelta 做增量调整）。
  // 必须带上 slots：下游 agent 依赖 slots.daysDelta 把「2 天 +1」换算成 3 天，缺了它会变成空补丁。
  // 只在已有草稿时生效；无草稿时维持原行为（继续走规划/追问）。
  if (options.hasDraft && /^(?:再|又)?\s*(?:增加|减少|加|多|减|少)\s*(?:[1-9]\d*|[一两二三四五六七八九十]+)\s*天$/.test(normalize(text))) {
    return {
      intent: 'adjust_trip',
      confidence: 0.9,
      source: 'days-delta',
      slots,
      needClarify: needClarifyFor('adjust_trip', slots),
      modelScores: {},
      ruleHit: Boolean(rule),
      guardRejected: [],
      intents: INTENTS,
      cityCount: CITY_NAMES.length,
    };
  }
  // 「时间改成明天」「日期改到X」是在调整已有行程的时间（A3）
  if (options.hasDraft && /^(?:时间|日期|出发时间|出发日)\s*(?:改成|改为|改到|调到)/.test(normalize(text))) {
    return { intent: 'adjust_trip', confidence: 0.9, source: 'time-adjust' };
  }
  // 天气语境下「改成后天呢」是在调整查询日期，不是改行程（A2）
  const WEATHER_CONTEXT = /天气|气温|下雨|多少度|冷不冷|热不热/;
  // 仅当整句确实是「问天气」（如「明天成都天气改成后天呢」）才短路；
  // 若同时含改行程/保存等其它动作，不能吞掉——让后续规则处理主意图（混合意图）。
  const OTHER_ACTION = /保存|存一下|行程改成|天数改成|预算改成|改成\d+天|导出|提醒|清单/;
  if (WEATHER_CONTEXT.test(normalize(text)) && /改成|换成|改到/.test(normalize(text))
      && !OTHER_ACTION.test(normalize(text))) {
    return { intent: 'query_weather', confidence: 0.9, source: 'weather-context' };
  }
  if (options.hasDraft && !rule && CONSULT_PATTERN.test(normalize(text))
    && ['plan_trip', 'unknown'].includes(chosen.intent)) {
    chosen = { intent: 'adjust_trip', confidence: Math.max(chosen.confidence, 0.75), source: 'consult-rule' };
  }
  // 已有行程时的“单字段补充”：我坐飞机 / 我们是2个人 / 从北京出发 / 预算4000 / 喜欢拍照。
  // 这类表达此前的下场是 plan_trip 整条重建（冲掉预算）或 unknown（什么都不写）。
  if (options.hasDraft && SLOT_ONLY_PATTERN.test(normalize(text))
    && !['save_trip', 'query_weather', 'generate_packing_list', 'feedback'].includes(chosen.intent)) {
    chosen = { intent: 'adjust_trip', confidence: Math.max(chosen.confidence, 0.85), source: 'slot-only' };
  }
  // 行程中断/提前返程：必须压过票据意图。
  // 「我走错飞机票了明天就得回去」含“机票”，旧逻辑会走票据解析并回
  // “这段文字里没有识别出车次/航班”，答非所问。用户真正要的是改行程。
  // 行程中断/提前返程在有"可用行程"时就该按调整处理。
  // 可用行程 = 当前草稿，或已保存的行程（新会话会从最近行程回填成草稿）。
  // 以前只看 hasDraft（原始草稿），新会话里为空，于是「我成都的行程，
  // 定错机票了，要提前一天返程」被判成 plan_trip，不走 adjust 分支，
  // 草稿保持旧的3天，保存确认卡片也是3天。
  if ((options.hasDraft || options.hasSavedTrip) && TRIP_DISRUPT_PATTERN.test(normalize(text))) {
    chosen = { intent: 'adjust_trip', confidence: Math.max(chosen.confidence, 0.9), source: 'disrupt-rule' };
  }

  // 统一守卫：规则命中不等于意图成立。
  // 每个意图在 intent-guard.js 里声明成立条件，不成立就降级。
  // 这是把以前散落在五处的补丁收拢成一层的唯一入口。
  const guardCtx = buildGuardContext(text, slots, options);
  const verdict = guard.resolve(chosen.intent, guardCtx);
  if (verdict.intent && verdict.intent !== chosen.intent) {
    chosen = {
      intent: verdict.intent,
      confidence: Math.max(chosen.confidence, 0.8),
      source: 'guard',
    };
  } else if (!verdict.intent) {
    // 所有候选意图都被拦下：交给大模型，没有大模型就标 unknown 让上层追问
    let rescued = null;
    if (options.useLlm !== false && llm.isEnabled()) {
      rescued = await llmClassify(text, slots);
      if (rescued && !checkIntent(rescued.intent, guardCtx).ok) rescued = null;
    }
    chosen = rescued || { intent: 'unknown', confidence: 0.3, source: 'guard-rejected' };
  }

  // 低置信 / 未知时，用真实大模型兜底判断（不再回退本地模型）
  if (options.useLlm !== false && llm.isEnabled() && (chosen.intent === 'unknown' || chosen.confidence < 0.55)) {
    const llmResult = await llmClassify(text, slots);
    if (llmResult && llmResult.confidence >= 0.5) {
      // 大模型的结论同样要过守卫
      if (checkIntent(llmResult.intent, guardCtx).ok) chosen = llmResult;
    }
  }

  return {
    intent: chosen.intent,
    confidence: chosen.confidence,
    source: chosen.source,
    slots,
    needClarify: needClarifyFor(chosen.intent, slots),
    modelScores: {},
    ruleHit: Boolean(rule),
    guardRejected: verdict.rejected,
    intents: INTENTS,
    cityCount: CITY_NAMES.length,
  };
}

/**
 * 组装守卫判定上下文。
 *
 * 守卫需要的不只是这句话，还有「现在有没有行程」「这句话里有没有票据硬内容」等。
 * 这些以前散在各处现算，现在统一在这里算一次。
 */
function buildGuardContext(text, slots, options = {}) {
  const t = normalize(text);
  return {
    text: t,
    raw: String(text || ''),
    slots: slots || {},
    hasDraft: Boolean(options.hasDraft),
    hasSavedTrip: Boolean(options.hasSavedTrip),
    // 票据硬特征：车次/航班号/日期/时刻/站点/座位/票价，缺一不可算「有票据内容」
    hasTicketContent: hasTicketContent(t),
    // 行程中断叙述（提前返程、走错票）
    tripDisrupted: TRIP_DISRUPT_PATTERN.test(t),
    // 在问已有行程，而不是要新建
    asksExistingTrip: ASK_EXISTING_TRIP_PATTERN.test(t),
  };
}

function recognizeSync(text) {
  const slots = extractSlots(text);
  const rule = ruleClassify(text);
  // 同步版本只走规则，不再调用本地模型
  let chosen = rule
    ? { intent: rule.intent, confidence: rule.confidence, source: 'rule' }
    : { intent: 'unknown', confidence: 0.3, source: 'no-rule' };
  chosen = slotPlanOverride(text, slots, chosen, Boolean(rule));
  if (Array.isArray(slots.preferences) && slots.preferences.length && chosen.intent === 'unknown') {
    chosen = { intent: 'adjust_trip', confidence: 0.85, source: 'preference-adjust' };
  }
  return { intent: chosen.intent, confidence: chosen.confidence, source: chosen.source, slots, modelScores: {} };
}

function modelInfo() {
  return {
    samples: MODEL.totalDocs,
    classes: MODEL.docs,
    vocabSize: MODEL.vocabSize,
    algorithm: 'char n-gram multinomial naive bayes',
    // v3.1 起本地朴素贝叶斯不再参与意图判断，仅保留统计供状态面板展示与离线评测对比
    enabled: false,
    role: 'display-only',
    online: false,
    note: '展示用（历史算法 / 离线评测基线），不参与线上决策；当前链路：规则 → 上下文改写 → 守卫 → 可选大模型兜底',
  };
}

module.exports = {
  TRIP_DISRUPT_PATTERN,
  INTENTS, recognize, recognizeSync, modelInfo, modelClassify, ruleClassify, tokenize, needClarifyFor,
};
