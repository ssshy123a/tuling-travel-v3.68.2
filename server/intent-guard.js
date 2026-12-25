// 意图守卫：把「规则命中 ≠ 意图成立」变成统一的前置校验
//
// 背景：这个项目修过多次同类缺陷，模式完全一致——
//   规则命中了一个关键词，但用户真正想做的不是那件事。
//
//   1. 「帮我规划一下，也可以上传票务截图」→ 命中「票」→ 要求粘贴车票原文
//   2. 「我走错飞机票了明天就得回去」      → 命中「机票」→ 走票据解析，答非所问
//   3. 「第一天上午10点去熊猫基地」        → 命中「去X」→ 目的地写成「熊猫基地」
//   4. 「我的行程还在吗」                  → 命中「行程」→ 当成新建规划，反问目的地
//   5. 「少去一个人」                      → 命中「去X」→ 目的地写成「一个人」
//   6. 「算了不保存了」                    → 命中「保存」→ 弹保存确认卡片
//   7. 「去成都玩100天」                   → 命中「N天」→ 按 100 天生成，工作台写 1 天
//
// 以前每发现一个就补一条正则/一个 if，散落在 intent.js、agent.js、slots.js 五处，
// 互相不知道对方存在。这里收拢成一层：每个意图声明自己的「成立条件」，
// 命中后必须过条件才生效，不过就降级——要么落到别的意图，要么交给大模型，要么追问。
//
// 判定顺序（重要）：先看否定，再看内容，最后看上下文。
//   否定优先级最高，因为「不保存」里也含「保存」。

/**
 * 意图成立条件表。
 *
 * 每个条目：
 *   intent   意图名
 *   requires 必须满足的条件（全部满足才成立）；返回 false/字符串（字符串=不成立的原因）
 *   fallback 不成立时降级到哪个意图（null = 交给下游/大模型判断）
 */
const INTENT_GUARDS = {
  // ---------- 保存 / 取消保存 ----------
  cancel_save: {
    // 「算了还是去重庆吧」含「算了」，但那是换城市，不是取消保存。
    // 只有整句就是在说不保存，才算取消。
    requires: (ctx) => {
      const t = ctx.text;
      if (/(?:改|换|去|到)\s*[\u4e00-\u9fa5]{2,8}/.test(t) && !/(?:保存|存|记)/.test(t)) {
        return '句子里在换目的地，不是要取消保存';
      }
      return true;
    },
    fallback: 'adjust_trip',
  },
  save_trip: {
    requires: (ctx) => {
      // 「不用改了」「不改了」是在说「就这样」，不是保存——但项目里一直当保存用，
      // 这里只挡明确的否定。
      if (/(?:不|别|无需|不用)(?:保存|存|记)/.test(ctx.text)) return '明确表示不保存';
      return true;
    },
    fallback: 'cancel_save',
  },

  // ---------- 票据 ----------
  ticket: {
    requires: (ctx) => {
      const t = ctx.text;
      // 1. 订/买/退/改签票 → 超出能力或行程变更，不是解析
      //    注意「订一张去北京的机票」里「订」和「票」隔得远，不能用相邻匹配
      if (/(?:订|买|退|改签|抢)/.test(t) && /(?:票|机票|车票|火车票|门票)/.test(t)) {
        return '在说订票/退票，不是解析已有票据';
      }
      // 2. 行程中断的叙述
      if (ctx.tripDisrupted) return '在说行程要中断，不是解析票据';
      // 3. 描述功能/问能力：「可以上传票务截图吗」
      if (/(?:可以|支持|也能|还能|能够|能|可).{0,6}(?:上传|传|发|贴|粘贴|识别|解析).{0,6}(?:票|截图|图)/.test(t)) {
        return '在描述上传功能，不是给票据内容';
      }
      if (/(?:上传|传|发|贴|粘贴|识别|解析).{0,4}(?:票|截图).{0,4}(?:吗|呢|？|\?)/.test(t)) {
        return '在问能不能上传，不是给票据内容';
      }
      if (/(?:能不能|可不可以|是否|支持不支持).{0,8}(?:票|截图)/.test(t)) {
        return '在问是否支持票据，不是给票据内容';
      }
      // 4. 最关键：句子里必须有票据的硬特征（车次/航班号/日期/时刻/站点/座位/票价）
      if (!ctx.hasTicketContent) return '句子里没有车次、日期、时刻、站点等票据内容';
      return true;
    },
    fallback: null, // 交给其它意图或大模型
  },

  // ---------- 行程规划 ----------
  plan_trip: {
    requires: (ctx) => {
      // 「我的行程还在吗」命中裸「行程」，但这是在问已有行程，不是新建。
      if (ctx.asksExistingTrip) return '在询问已有的行程';
      return true;
    },
    fallback: 'view_trips',
  },

  // ---------- 查看行程 ----------
  view_trips: {
    requires: (ctx) => {
      // 满足其一即可：
      //   a) 有指代（我的/已保存/之前的…）
      //   b) 有询问「还在不在」的语气（行程还在吗）
      //   c) 有明确的查看动词（查看/看看/列出…）
      // 只写「行程怎么安排」这种没有指代也没有询问语气的，不算查看。
      const hasRef = /(?:我的|我|已保存|保存的|之前|刚才|之前那个)/.test(ctx.text);
      const hasAsk = /(?:还在|在吗|呢|保存了|存了吗|有哪些|有几个|在哪|是什么|还作数|还算数|还算吗|还管用|还靠谱|还生效|还做数|算数|还有效|还作准|算不算|作数吗)/.test(ctx.text);
      const hasVerb = /(?:查看|看看|看下|看一下|列出|列一下|显示|打开)/.test(ctx.text);
      if (!hasRef && !hasAsk && !hasVerb) return '没有指向已有行程的表述';
      return true;
    },
    fallback: 'plan_trip',
  },

  // ---------- 天气 ----------
  query_weather: {
    requires: (ctx) => {
      // 「天气」出现在别的语境里（「下雨天去哪玩」是知识检索）不算天气查询
      if (/下雨天.{0,6}(?:去哪|室内|景点|活动|玩什么)/.test(ctx.text)) {
        return '在问雨天去哪玩，属于攻略检索';
      }
      return true;
    },
    fallback: 'knowledge_search',
  },

  // ---------- 日历导出 ----------
  calendar_export: {
    requires: (ctx) => {
      // 要有行程才能导出
      if (!ctx.hasDraft && !ctx.hasSavedTrip) return '还没有行程可以导出';
      return true;
    },
    fallback: null,
  },

  // ---------- 提醒 ----------
  reminder: {
    requires: (ctx) => {
      if (!ctx.hasDraft && !ctx.hasSavedTrip) return '还没有行程可以做提醒';
      return true;
    },
    fallback: null,
  },
};

/**
 * 校验一个意图是否真的成立。
 *
 * @returns {{ok: true} | {ok: false, reason: string, fallback: string|null}}
 */
function checkIntent(intent, ctx) {
  const guard = INTENT_GUARDS[intent];
  if (!guard) return { ok: true };
  let result;
  try {
    result = guard.requires(ctx);
  } catch (err) {
    // 守卫自身出错不应阻断主流程，按「成立」放行并留痕
    return { ok: true, guardError: err.message };
  }
  if (result === true) return { ok: true };
  return {
    ok: false,
    reason: typeof result === 'string' ? result : '条件不满足',
    fallback: guard.fallback || null,
  };
}

/**
 * 统一入口：给一个候选意图，返回最终应该采用的意图。
 *
 * 规则：
 *   1. 不成立 → 尝试 fallback
 *   2. fallback 也不成立（或没有 fallback）→ 返回 null，交给下游（大模型/追问）
 *   3. 成立 → 原样返回
 *
 * 任何一步出错都按「成立」放行：守卫是为了减少误判，
 * 不能因为守卫自己有 bug 就把用户的话丢掉。
 *
 * @param {string} intent 候选意图
 * @param {object} ctx 判定上下文
 * @returns {{intent: string|null, rejected: Array<{intent, reason}>}}
 */
function resolve(intent, ctx) {
  const rejected = [];
  let current = intent;
  const seen = new Set();

  while (current && !seen.has(current)) {
    seen.add(current);
    let check;
    try {
      check = checkIntent(current, ctx);
    } catch (err) {
      return { intent: current, rejected, guardError: err.message };
    }
    if (check.ok) return { intent: current, rejected, guardError: check.guardError };
    rejected.push({ intent: current, reason: check.reason });
    current = check.fallback;
  }
  // 全都不过 → 没有可信意图
  return { intent: null, rejected };
}

/**
 * 判断这段文字里有没有「票据的硬特征」。
 *
 * 这是票据意图成立与否的关键依据：只提到「票」不算，
 * 必须有车次、航班号、日期、时刻、站点、座位、票价中的至少一项。
 * 以前这个函数在 agent.js 里，票据守卫另写一份，两边容易走偏；现在统一在这里。
 */
function hasTicketContent(text) {
  const t = String(text || '');
  // 车次/航班号：G1012、D2288、CA1234、MU5678、9C8888
  if (/\b[GDCKTZ]\d{1,4}\b/i.test(t)) return true;
  if (/\b(?:CA|MU|CZ|HU|ZH|MF|SC|3U|9C|HO|GS|KN|PN|EU|G5)\s?\d{3,4}\b/i.test(t)) return true;
  // 日期可以是票据证据（用户贴票据时可能只给「11月30日 出发」）。
  // 但如果整句是在描述/确认行程（有行程动词 + 目的地/天数/预算/偏好），
  // 那日期是行程日期，不是票据——例如点「下一步：出发提醒」后用户的确认消息
  // 「请确认已带好身份证、车票信息…12月25日出发去成都玩3天，偏好美食」，
  // 以及行李确认消息「请检查行李清单：…准备前往成都（12月26日出发，5天行程）」。
  // 以前把它判成票据，工作台卡住，还会把已有行程天数改成 2 天。
  const isTripDescription = /(?:去|到|前往|抵达|飞往|玩|游)\s*[\u4e00-\u9fa5]{2,8}/.test(t)
    || /(?:玩|待|住|行程)\s*\d+\s*天/.test(t)
    || /\d+\s*天\s*(?:行程|之旅|旅行|游)/.test(t)
    || /(?:行李清单|行前清单|行前提醒|出发提醒|已带好|带好.{0,12}(?:身份证|证件|衣物|物品))/.test(t)
    || /偏好|预算\s*\d/.test(t);
  if (!isTripDescription) {
    if (/\d{1,2}\s*月\s*\d{1,2}\s*[日号]/.test(t)) return true;
    if (/\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(t)) return true;
    if (/\d{1,2}[-/]\d{1,2}\s*(?:出发|到达|开|发车|起飞)/.test(t)) return true;
  }
  // 时刻：08:30、8:30、08：30
  if (/\d{1,2}\s*[:：]\s*\d{2}/.test(t)) return true;
  // 站点：长沙到广州、北京南—上海虹桥、出发站/到达站
  if (/[\u4e00-\u9fa5]{2,6}\s*(?:到|至|—|－|-|→)\s*[\u4e00-\u9fa5]{2,6}/.test(t)
    && /站|机场|南|北|东|西|虹桥|浦东|首都|大兴|白云|宝安|双流|天府|咸阳|萧山|禄口|新郑|天河/.test(t)) return true;
  if (/(?:出发站|到达站|始发|终到|检票口|登机口|航站楼)/.test(t)) return true;
  // 座位/票价/里程：二等座、硬卧、314元、¥314
  if (/(?:一等座|二等座|三等座|商务座|硬座|硬卧|软卧|无座|经济舱|公务舱|头等舱)/.test(t)) return true;
  if (/(?:票价|金额|合计|实付|支付)\s*[:：]?\s*[¥￥]?\s*\d+/.test(t)) return true;
  if (/[¥￥]\s*\d+|\d+\s*元/.test(t)) return true;
  return false;
}

module.exports = { INTENT_GUARDS, checkIntent, resolve, hasTicketContent };
