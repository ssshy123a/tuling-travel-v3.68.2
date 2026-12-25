// 内置景点库（离线可用的结构化数据，供地图工具与行程编排使用）
// indoor: 是否室内；duration: 建议游玩小时；ticket: 参考门票（元）；mustSee: 是否首次到访优先
const PLACES = [
  // 长沙
  { name: '橘子洲', city: '长沙', area: '岳麓区', indoor: false, duration: 2.5, ticket: 0, mustSee: true, tags: ['地标', '户外', '夜景', '免费'] },
  { name: '岳麓山', city: '长沙', area: '岳麓区', indoor: false, duration: 3, ticket: 0, mustSee: true, tags: ['爬山', '户外', '徒步', '免费'] },
  { name: '湖南博物院', city: '长沙', area: '开福区', indoor: true, duration: 3, ticket: 0, mustSee: true, tags: ['博物馆', '室内', '免费', '预约'] },
  { name: '五一广场', city: '长沙', area: '芙蓉区', indoor: false, duration: 1.5, ticket: 0, mustSee: true, tags: ['商圈', '美食', '夜景', '免费'] },
  { name: '太平老街', city: '长沙', area: '天心区', indoor: false, duration: 2, ticket: 0, mustSee: false, tags: ['美食', '老街', '小吃', '免费'] },
  { name: '岳麓书院', city: '长沙', area: '岳麓区', indoor: false, duration: 1.5, ticket: 40, mustSee: false, tags: ['人文', '书院', '历史'] },
  { name: '谢子龙影像艺术馆', city: '长沙', area: '岳麓区', indoor: true, duration: 2, ticket: 0, mustSee: false, tags: ['美术馆', '室内', '拍照', '免费'] },

  // 北京
  { name: '故宫博物院', city: '北京', area: '东城区', indoor: false, duration: 4, ticket: 60, mustSee: true, tags: ['历史', '博物馆', '预约', '地标'] },
  { name: '天安门广场', city: '北京', area: '东城区', indoor: false, duration: 1.5, ticket: 0, mustSee: true, tags: ['地标', '户外', '免费', '预约'] },
  { name: '颐和园', city: '北京', area: '海淀区', indoor: false, duration: 3.5, ticket: 30, mustSee: true, tags: ['园林', '户外', '历史'] },
  { name: '八达岭长城', city: '北京', area: '延庆区', indoor: false, duration: 5, ticket: 40, mustSee: true, tags: ['长城', '户外', '徒步', '远郊'] },
  { name: '南锣鼓巷', city: '北京', area: '东城区', indoor: false, duration: 2, ticket: 0, mustSee: false, tags: ['胡同', '美食', '免费'] },
  { name: '中国国家博物馆', city: '北京', area: '东城区', indoor: true, duration: 3, ticket: 0, mustSee: false, tags: ['博物馆', '室内', '免费', '预约'] },

  // 厦门
  { name: '鼓浪屿', city: '厦门', area: '思明区', indoor: false, duration: 4, ticket: 35, mustSee: true, tags: ['海岛', '户外', '拍照', '船票'] },
  { name: '环岛路', city: '厦门', area: '思明区', indoor: false, duration: 2.5, ticket: 0, mustSee: true, tags: ['海边', '骑行', '免费', '户外'] },
  { name: '南普陀寺', city: '厦门', area: '思明区', indoor: false, duration: 1.5, ticket: 0, mustSee: false, tags: ['人文', '寺庙', '免费'] },
  { name: '曾厝垵', city: '厦门', area: '思明区', indoor: false, duration: 2, ticket: 0, mustSee: false, tags: ['美食', '小吃', '免费'] },
  { name: '厦门大学', city: '厦门', area: '思明区', indoor: false, duration: 2, ticket: 0, mustSee: false, tags: ['校园', '拍照', '预约'] },
  { name: '沙坡尾', city: '厦门', area: '思明区', indoor: false, duration: 1.5, ticket: 0, mustSee: false, tags: ['文艺', '咖啡', '免费'] },

  // 成都
  { name: '成都大熊猫繁育研究基地', city: '成都', area: '成华区', indoor: false, duration: 3, ticket: 55, mustSee: true, tags: ['熊猫', '户外', '早去'] },
  { name: '宽窄巷子', city: '成都', area: '青羊区', indoor: false, duration: 2, ticket: 0, mustSee: true, tags: ['老街', '美食', '免费'] },
  { name: '武侯祠', city: '成都', area: '武侯区', indoor: false, duration: 1.5, ticket: 50, mustSee: false, tags: ['历史', '人文'] },
  { name: '锦里', city: '成都', area: '武侯区', indoor: false, duration: 2, ticket: 0, mustSee: false, tags: ['美食', '夜景', '免费'] },
  { name: '春熙路', city: '成都', area: '锦江区', indoor: false, duration: 1.5, ticket: 0, mustSee: false, tags: ['商圈', '购物', '免费'] },
  { name: '都江堰', city: '成都', area: '都江堰市', indoor: false, duration: 4, ticket: 80, mustSee: false, tags: ['水利', '历史', '近郊'] },

  // 西安
  { name: '秦始皇兵马俑', city: '西安', area: '临潼区', indoor: true, duration: 4, ticket: 120, mustSee: true, tags: ['历史', '博物馆', '远郊'] },
  { name: '大雁塔', city: '西安', area: '雁塔区', indoor: false, duration: 2, ticket: 50, mustSee: true, tags: ['地标', '历史', '夜景'] },
  { name: '西安城墙', city: '西安', area: '碑林区', indoor: false, duration: 2.5, ticket: 54, mustSee: true, tags: ['城墙', '骑行', '地标'] },
  { name: '回民街', city: '西安', area: '莲湖区', indoor: false, duration: 2, ticket: 0, mustSee: false, tags: ['美食', '小吃', '免费'] },
  { name: '陕西历史博物馆', city: '西安', area: '雁塔区', indoor: true, duration: 3, ticket: 0, mustSee: false, tags: ['博物馆', '室内', '免费', '预约'] },
  { name: '大唐不夜城', city: '西安', area: '雁塔区', indoor: false, duration: 2, ticket: 0, mustSee: false, tags: ['夜景', '步行街', '免费'] },

  // 杭州
  { name: '西湖', city: '杭州', area: '西湖区', indoor: false, duration: 4, ticket: 0, mustSee: true, tags: ['湖泊', '户外', '免费', '骑行'] },
  { name: '灵隐寺', city: '杭州', area: '西湖区', indoor: false, duration: 2, ticket: 75, mustSee: true, tags: ['寺庙', '人文', '户外'] },
  { name: '河坊街', city: '杭州', area: '上城区', indoor: false, duration: 1.5, ticket: 0, mustSee: false, tags: ['老街', '美食', '免费'] },
  { name: '西溪湿地', city: '杭州', area: '西湖区', indoor: false, duration: 3.5, ticket: 80, mustSee: false, tags: ['湿地', '户外', '自然'] },
  { name: '浙江省博物馆', city: '杭州', area: '西湖区', indoor: true, duration: 2, ticket: 0, mustSee: false, tags: ['博物馆', '室内', '免费'] },

  // 上海
  { name: '外滩', city: '上海', area: '黄浦区', indoor: false, duration: 2, ticket: 0, mustSee: true, tags: ['地标', '夜景', '免费', '户外'] },
  { name: '豫园', city: '上海', area: '黄浦区', indoor: false, duration: 2, ticket: 40, mustSee: true, tags: ['园林', '老街', '美食'] },
  { name: '上海博物馆', city: '上海', area: '黄浦区', indoor: true, duration: 3, ticket: 0, mustSee: false, tags: ['博物馆', '室内', '免费', '预约'] },
  { name: '武康路', city: '上海', area: '徐汇区', indoor: false, duration: 1.5, ticket: 0, mustSee: false, tags: ['街区', '拍照', '咖啡', '免费'] },
  { name: '上海迪士尼', city: '上海', area: '浦东新区', indoor: false, duration: 8, ticket: 475, mustSee: false, tags: ['乐园', '亲子', '全天'] },

  // 广州
  { name: '广州塔', city: '广州', area: '海珠区', indoor: true, duration: 2, ticket: 150, mustSee: true, tags: ['地标', '夜景', '观景'] },
  { name: '沙面', city: '广州', area: '荔湾区', indoor: false, duration: 1.5, ticket: 0, mustSee: true, tags: ['建筑', '拍照', '免费'] },
  { name: '陈家祠', city: '广州', area: '荔湾区', indoor: true, duration: 1.5, ticket: 10, mustSee: false, tags: ['人文', '建筑', '室内'] },
  { name: '北京路', city: '广州', area: '越秀区', indoor: false, duration: 1.5, ticket: 0, mustSee: false, tags: ['商圈', '美食', '免费'] },
  { name: '广东省博物馆', city: '广州', area: '天河区', indoor: true, duration: 2.5, ticket: 0, mustSee: false, tags: ['博物馆', '室内', '免费', '预约'] },

  // 重庆
  { name: '洪崖洞', city: '重庆', area: '渝中区', indoor: false, duration: 2, ticket: 0, mustSee: true, tags: ['夜景', '地标', '免费'] },
  { name: '解放碑', city: '重庆', area: '渝中区', indoor: false, duration: 1.5, ticket: 0, mustSee: true, tags: ['商圈', '地标', '免费'] },
  { name: '磁器口', city: '重庆', area: '沙坪坝区', indoor: false, duration: 2, ticket: 0, mustSee: false, tags: ['老街', '美食', '免费'] },
  { name: '李子坝', city: '重庆', area: '渝中区', indoor: false, duration: 1, ticket: 0, mustSee: false, tags: ['打卡', '轻轨', '免费'] },
  { name: '重庆中国三峡博物馆', city: '重庆', area: '渝中区', indoor: true, duration: 2.5, ticket: 0, mustSee: false, tags: ['博物馆', '室内', '免费'] },

  // 南京
  { name: '中山陵', city: '南京', area: '玄武区', indoor: false, duration: 3, ticket: 0, mustSee: true, tags: ['历史', '户外', '免费', '预约'] },
  { name: '夫子庙', city: '南京', area: '秦淮区', indoor: false, duration: 2, ticket: 0, mustSee: true, tags: ['老街', '夜景', '美食', '免费'] },
  { name: '南京博物院', city: '南京', area: '玄武区', indoor: true, duration: 3, ticket: 0, mustSee: false, tags: ['博物馆', '室内', '免费', '预约'] },
  { name: '总统府', city: '南京', area: '玄武区', indoor: false, duration: 2, ticket: 35, mustSee: false, tags: ['历史', '人文'] },

  // 武汉
  { name: '黄鹤楼', city: '武汉', area: '武昌区', indoor: false, duration: 2, ticket: 70, mustSee: true, tags: ['地标', '历史', '户外'] },
  { name: '东湖', city: '武汉', area: '武昌区', indoor: false, duration: 4, ticket: 0, mustSee: true, tags: ['湖泊', '骑行', '免费', '户外'] },
  { name: '湖北省博物馆', city: '武汉', area: '武昌区', indoor: true, duration: 3, ticket: 0, mustSee: false, tags: ['博物馆', '室内', '免费', '预约'] },
  { name: '户部巷', city: '武汉', area: '武昌区', indoor: false, duration: 1.5, ticket: 0, mustSee: false, tags: ['美食', '小吃', '免费'] },
];

const CITY_META = {
  长沙: { province: '湖南', tier: 2, lat: 28.2282, lon: 112.9388, food: '湘菜偏辣，口味虾、臭豆腐、茶颜悦色是常见选择' },
  北京: { province: '北京', tier: 1, lat: 39.9042, lon: 116.4074, food: '烤鸭、炸酱面、涮羊肉；景区周边餐饮溢价明显' },
  厦门: { province: '福建', tier: 2, lat: 24.4798, lon: 118.0894, food: '沙茶面、海蛎煎、土笋冻；海鲜排档先问价' },
  成都: { province: '四川', tier: 2, lat: 30.5728, lon: 104.0668, food: '火锅、串串、担担面；微辣也可能偏辣' },
  西安: { province: '陕西', tier: 2, lat: 34.3416, lon: 108.9398, food: '肉夹馍、羊肉泡馍、凉皮；回民街注意清真习俗' },
  杭州: { province: '浙江', tier: 1, lat: 30.2741, lon: 120.1551, food: '杭帮菜偏甜，西湖醋鱼、片儿川可尝试' },
  上海: { province: '上海', tier: 1, lat: 31.2304, lon: 121.4737, food: '本帮菜偏甜，生煎、小笼；商圈餐饮价格跨度大' },
  广州: { province: '广东', tier: 1, lat: 23.1291, lon: 113.2644, food: '早茶、烧腊、糖水；夏季湿热注意补水' },
  重庆: { province: '重庆', tier: 2, lat: 29.5630, lon: 106.5516, food: '火锅、小面；地形起伏大，导航距离不等于步行时间' },
  南京: { province: '江苏', tier: 2, lat: 32.0603, lon: 118.7969, food: '盐水鸭、鸭血粉丝汤、汤包' },
  武汉: { province: '湖北', tier: 2, lat: 30.5928, lon: 114.3055, food: '热干面、豆皮、小龙虾；夏季闷热' },
  青岛: { province: '山东', tier: 2, lat: 36.0671, lon: 120.3826, food: '海鲜、啤酒；海边风大注意保暖' },
  三亚: { province: '海南', tier: 3, lat: 18.2528, lon: 109.5119, food: '海鲜、椰子鸡；防晒和补水是重点' },
  丽江: { province: '云南', tier: 3, lat: 26.8721, lon: 100.2299, food: '腊排骨、纳西菜；海拔较高，避免剧烈运动' },
  大理: { province: '云南', tier: 3, lat: 25.6065, lon: 100.2676, food: '乳扇、酸辣鱼；环洱海建议包车或骑行' },
  哈尔滨: { province: '黑龙江', tier: 3, lat: 45.8038, lon: 126.5349, food: '锅包肉、红肠；冬季极冷，保暖优先' },
  昆明: { province: '云南', tier: 3, lat: 25.0389, lon: 102.7183, food: '过桥米线、鲜花饼；昼夜温差大' },
  苏州: { province: '江苏', tier: 2, lat: 31.2989, lon: 120.5853, food: '苏帮菜偏甜，松鼠桂鱼、汤面' },
  天津: { province: '天津', tier: 2, lat: 39.0842, lon: 117.2009, food: '煎饼果子、狗不理；相声茶馆可安排晚上' },
};

function placesOf(city) {
  return PLACES.filter((p) => p.city === city);
}

module.exports = { PLACES, CITY_META, placesOf };
