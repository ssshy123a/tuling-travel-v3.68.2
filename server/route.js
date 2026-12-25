// 智能路线排序：借鉴"最近邻 + 2-opt"思路，用途灵自己的零依赖方式实现。
//
// 内置景点没有经纬度，只有行政区（area）。这里用"同区优先 + 最少跨区次数"
// 作为距离代理：先按区聚类，再让相邻两区尽量接壤（用已知邻接表），
// 最后用 2-opt 交换减少跨区往返。这样不引入外部地图 API，离线也能用。
//
// 该实现是独立重写，未复制任何 AGPL 项目的代码。

// 常见城区邻接关系（无向）。未列出的区按"不同区"处理。
const ADJACENT = {
  '长沙': { '岳麓区': ['开福区', '天心区'], '开福区': ['岳麓区', '芙蓉区'], '芙蓉区': ['开福区', '天心区'], '天心区': ['岳麓区', '芙蓉区'] },
  '北京': { '东城区': ['西城区', '朝阳区'], '西城区': ['东城区', '海淀区'], '朝阳区': ['东城区', '海淀区'], '海淀区': ['西城区', '朝阳区'] },
  '成都': { '成华区': ['锦江区', '青羊区'], '锦江区': ['成华区', '武侯区'], '青羊区': ['成华区', '武侯区'], '武侯区': ['锦江区', '青羊区'] },
  '厦门': { '思明区': ['湖里区'], '湖里区': ['思明区'] },
  '重庆': { '渝中区': ['南岸区', '江北区'], '南岸区': ['渝中区'], '江北区': ['渝中区'] },
  '杭州': { '西湖区': ['上城区', '拱墅区'], '上城区': ['西湖区'], '拱墅区': ['西湖区'] },
  '上海': { '黄浦区': ['静安区', '徐汇区'], '静安区': ['黄浦区'], '徐汇区': ['黄浦区'] },
  '西安': { '雁塔区': ['碑林区', '莲湖区'], '碑林区': ['雁塔区'], '莲湖区': ['碑林区'] },
};

function areaCost(a, b, city) {
  if (!a || !b) return 2;
  if (a === b) return 0;
  const map = ADJACENT[city] || {};
  if ((map[a] || []).includes(b)) return 1;
  return 2;
}

function totalCost(stops, city) {
  let c = 0;
  for (let i = 1; i < stops.length; i += 1) c += areaCost(stops[i - 1].area, stops[i].area, city);
  return c;
}

/**
 * 把一组景点排成"少跨区、不折返"的顺序。
 * 输入：places（含 name/area）
 * 输出：新数组（不改原数组）
 */
function orderStops(places, city = '') {
  const list = Array.isArray(places) ? places.slice() : [];
  if (list.length <= 2) return list;

  // 1) 最近邻：从第一个点开始，每次挑"与本区代价最小、游玩价值高"的点
  const remaining = list.slice();
  const ordered = [remaining.shift()];
  while (remaining.length) {
    const last = ordered[ordered.length - 1];
    let best = 0;
    let bestKey = null;
    for (let i = 0; i < remaining.length; i += 1) {
      const p = remaining[i];
      const key = [areaCost(last.area, p.area, city), -(Number(p.mustSee) || 0), i];
      if (!bestKey || key[0] < bestKey[0] || (key[0] === bestKey[0] && key[1] < bestKey[1])) {
        bestKey = key; best = i;
      }
    }
    ordered.push(remaining.splice(best, 1)[0]);
  }

  // 2) 2-opt：尝试翻转片段，若跨区代价下降则接受（最多 3 轮，防抖）
  let improved = true;
  let rounds = 0;
  while (improved && rounds < 3) {
    improved = false;
    rounds += 1;
    for (let i = 1; i < ordered.length - 1; i += 1) {
      for (let j = i + 1; j < ordered.length; j += 1) {
        const candidate = ordered.slice();
        const seg = candidate.slice(i, j + 1).reverse();
        candidate.splice(i, seg.length, ...seg);
        if (totalCost(candidate, city) < totalCost(ordered, city)) {
          ordered.splice(0, ordered.length, ...candidate);
          improved = true;
        }
      }
    }
  }
  return ordered;
}

module.exports = { orderStops, areaCost, totalCost };
