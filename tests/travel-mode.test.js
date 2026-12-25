const test = require('node:test');
const assert = require('node:assert/strict');

const {
  recommendArrivalMode,
} = require('../server/travel-mode');

test('景点到达建议：相邻同片区步行，远郊优先铁路', () => {
  const walk = recommendArrivalMode(
    { area: '武侯区' },
    { area: '武侯区', tags: ['老街'] },
    false,
  );
  assert.equal(walk.mode, 'walking');
  assert.match(walk.reason, /同属武侯区/);

  const far = recommendArrivalMode(null, { area: '延庆区', tags: ['远郊'] }, true);
  assert.equal(far.mode, 'rail');
});
