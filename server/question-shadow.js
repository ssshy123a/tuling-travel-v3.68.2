// A2a：shadow 问句分类器（只记录，不参与路由/不改行为）。
//
// 给每条消息打一个粗粒度标签，便于后续（A2b）把 unknown 疑问句切到
// 「不落槽位 + web.answer/knowledge」时对照；同时保留混淆集回归（tests/intent-confusion.test.js）。
//
// kind：
//   fact_question      旅行/事实问句（门票/开放时间/在哪/多久/好吃…）
//   question           其它疑问句（无旅行事实词）
//   chitchat_question  寒暄类问句（你好吗/在吗/你是谁…）
//   command            规划/调整/保存/清单等操作指令（含「我想去X玩N天」）
//   statement          陈述（偏好/描述等）
//   empty              空消息

const CHITCHAT_Q = /^(?:你好吗|在吗|在不在|你是谁|你叫什么|你几岁|你多大了|你会什么|你能做什么|你吃了吗|你睡了吗|hi|hello|嗨|哈喽)[?？!！。.\s]*$/i;
const COMMAND = /(?:改成|改为|换成|换为|加一天|少一天|多一天|提前|推迟|延后|取消|删除|删掉|清空|保存|存起来|导出|提醒|调整|帮我(?:规划|安排|列|查|做|订|写|生成|看)|生成|预算\s*(?:改成|改为|是|为)?\s*\d|人数\s*(?:改成|改为))/;
const PLANNING = /(?:(?:我|我们)?(?:想|要|打算|准备)?\s*(?:去|到)\s*[\u4e00-\u9fa5]{2,8}\s*(?:玩|待|住|游|旅行|旅游))|(?:我想去|我要去|帮我规划|帮我安排|规划.*行程|行程.*安排)/;
const QUESTION_HINT = /[?？]|吗|呢|多少|几(?:号|点|天|个|月|岁|年|时)?|怎么|哪里|哪儿|在哪儿|什么|哪家|哪个|是否|能否|能不能|可不可以|有没有|多久|多长时间|要不要|是不是|为什么/;
const FACT_HINT = /(?:门票|多少钱|票价|价格|必吃|美食|好吃|小吃|风俗|习俗|文化|禁忌|值得|推荐|好玩|怎么玩|攻略|注意什么|注意事项|交通怎么|怎么去|怎么走|几点|开放时间|营业时间|预约|停车|开门|在哪里|在哪儿|哪里|哪儿|多久|多远)/;
const TRAVEL_NOUN = /(?:景点|景区|基地|博物馆|公园|古城|古镇|寺|庙|塔|街|巷|高铁|火车|机场|酒店|民宿|成都|西安|长沙|重庆|杭州|上海|北京|广州|南京|苏州|武汉|天津|厦门|青岛|大理|丽江|三亚|桂林)/;

function classify(message) {
  const t = String(message || '').trim();
  if (!t) return { isQuestion: false, kind: 'empty', reason: '空消息' };
  if (CHITCHAT_Q.test(t)) return { isQuestion: true, kind: 'chitchat_question', reason: '寒暄问句' };
  if (COMMAND.test(t) || PLANNING.test(t)) return { isQuestion: false, kind: 'command', reason: '操作/规划指令' };
  const isQuestion = QUESTION_HINT.test(t);
  if (isQuestion) {
    if (FACT_HINT.test(t) || TRAVEL_NOUN.test(t)) {
      return { isQuestion: true, kind: 'fact_question', reason: '疑问句 + 旅行/事实词' };
    }
    return { isQuestion: true, kind: 'question', reason: '疑问句（无旅行事实词）' };
  }
  return { isQuestion: false, kind: 'statement', reason: '陈述句' };
}

const records = [];

function record(entry) {
  if (!entry || typeof entry !== 'object') return null;
  records.push({ ts: Date.now(), ...entry });
  if (records.length > 200) records.shift();
  return entry;
}

function getRecords() { return records.slice(); }
function clearRecords() { records.length = 0; }

module.exports = { classify, record, getRecords, clearRecords };
