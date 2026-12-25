// 行程生成阶段的景点抵达建议（没有浏览器定位时的轻量回退）。
const MODE_META = {
  walking: { label: '步行', icon: '步' },
  transit: { label: '公交 / 地铁', icon: '公' },
  rail: { label: '火车 / 高铁', icon: '铁' },
};

function modeMeta(mode) {
  return MODE_META[mode] || MODE_META.transit;
}

/** 行程生成阶段没有当前定位时，用景点片区和郊区标签给出轻量抵达建议。 */
function recommendArrivalMode(previousPlace, place, isFirst = false) {
  if (!place) return null;
  const tags = Array.isArray(place.tags) ? place.tags : [];
  const far = tags.some((tag) => /远郊|机场/.test(String(tag)));
  const near = tags.some((tag) => /近郊/.test(String(tag)));
  let mode = 'transit';
  let reason = '当天首站，建议公共交通衔接市区行程';
  if (far) {
    mode = 'rail';
    reason = '景点位于远郊，优先铁路或景区专线衔接';
  } else if (near) {
    mode = 'transit';
    reason = '景点位于近郊，建议公交或地铁接驳';
  } else if (!isFirst && previousPlace && previousPlace.area && previousPlace.area === place.area) {
    mode = 'walking';
    reason = `与上一站同属${place.area}，建议步行衔接`;
  } else if (!isFirst) {
    mode = 'transit';
    reason = '跨片区移动，建议公交或地铁衔接';
  }
  const meta = modeMeta(mode);
  return {
    mode,
    label: meta.label,
    icon: meta.icon,
    reason,
  };
}

module.exports = {
  MODE_META,
  recommendArrivalMode,
};
