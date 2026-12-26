'use strict';

/**
 * 网页类确定性技能：打开站点（别名/域名/完整网址）与网页搜索。
 * 只负责把正确 URL 用默认浏览器打开，不读取页面内容。
 */

const { spawnDetached } = require('./util');

// 站点别名（与 Skydive 旧快速通道一致，集中在这里维护）
const SITE_ALIASES = {
  '百度': 'https://www.baidu.com', baidu: 'https://www.baidu.com', '百度一下': 'https://www.baidu.com',
  '淘宝': 'https://www.taobao.com', '天猫': 'https://www.tmall.com', '京东': 'https://www.jd.com',
  '拼多多': 'https://www.pinduoduo.com', '微博': 'https://weibo.com', '知乎': 'https://www.zhihu.com',
  'b站': 'https://www.bilibili.com', '哔哩哔哩': 'https://www.bilibili.com', '小红书': 'https://www.xiaohongshu.com',
  '抖音': 'https://www.douyin.com', '豆瓣': 'https://www.douban.com', '腾讯视频': 'https://v.qq.com',
  '爱奇艺': 'https://www.iqiyi.com', '优酷': 'https://www.youku.com', '美团': 'https://www.meituan.com',
  '携程': 'https://www.ctrip.com', '12306': 'https://www.12306.cn', github: 'https://github.com',
  '谷歌': 'https://www.google.com', google: 'https://www.google.com', '必应': 'https://www.bing.com',
  bing: 'https://www.bing.com', '网易': 'https://www.163.com', 'qq邮箱': 'https://mail.qq.com',
  '阿里云': 'https://www.aliyun.com', '腾讯云': 'https://cloud.tencent.com', '百度地图': 'https://map.baidu.com',
  '高德地图': 'https://www.amap.com', '支付宝': 'https://www.alipay.com',
};

function stripQuote(t) {
  return String(t || '').trim().replace(/^["'“”‘’「」]+|["'“”‘’「」]+$/g, '');
}

function normalizeUrl(raw) {
  let target = stripQuote(raw).replace(/^(?:https?:\/\/)/i, '').replace(/^www\./i, '').replace(/[\/。]+$/g, '').trim();
  if (!target) return '';
  const lower = target.toLowerCase();
  if (SITE_ALIASES[target]) return SITE_ALIASES[target];
  if (SITE_ALIASES[lower]) return SITE_ALIASES[lower];
  if (/^(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?(?:\/.*)?$/i.test(target)) return 'https://' + target;
  return '';
}

async function openInBrowser(url) {
  let r;
  if (process.platform === 'darwin') r = spawnDetached('open', [url]);
  else if (process.platform === 'win32') r = spawnDetached('cmd', ['/c', 'start', '', url]);
  else r = spawnDetached('xdg-open', [url]);
  if (r && r.error) return { error: '打开浏览器失败：' + r.error };
  return { ok: true };
}

const webOpenSkill = {
  name: 'web.open',
  title: '打开网站',
  description: '按站点别名或域名用默认浏览器打开网站（如「打开百度」「打开 github.com」）',
  platforms: ['darwin', 'win32', 'linux'],
  risk: 'confirm',
  priority: 90,
  match(text) {
    const m = text.match(/^(?:请|帮我|帮忙|麻烦|给我)?\s*(?:浏览器|网页|站点|网站|浏览器里)?\s*(?:打开|访问|浏览|进入|open)\s*(?:一下)?\s*(?:网站|网页)?\s*([^\s，,。]+?)\s*(?:网站|网页|首页)?[。！!]?$/i);
    if (!m || !m[1]) return null;
    const url = normalizeUrl(m[1]);
    if (!url) return null;
    return { url, name: stripQuote(m[1]) };
  },
  async run(params) {
    const r = await openInBrowser(params.url);
    if (r.error) return { ok: false, fallback: true, summary: r.error };
    return { ok: true, summary: `已请求用默认浏览器打开${params.name || '网站'}：${params.url}（未复核）`, verified: false, data: { url: params.url } };
  },
};

const SEARCH_ENGINES = [
  { name: '百度', keys: ['百度', 'baidu'], build: (q) => 'https://www.baidu.com/s?wd=' + encodeURIComponent(q) },
  { name: '谷歌', keys: ['谷歌', 'google'], build: (q) => 'https://www.google.com/search?q=' + encodeURIComponent(q) },
  { name: '必应', keys: ['必应', 'bing'], build: (q) => 'https://www.bing.com/search?q=' + encodeURIComponent(q) },
  { name: '知乎', keys: ['知乎'], build: (q) => 'https://www.zhihu.com/search?type=content&q=' + encodeURIComponent(q) },
  { name: '哔哩哔哩', keys: ['b站', '哔哩哔哩', 'bilibili'], build: (q) => 'https://search.bilibili.com/all?keyword=' + encodeURIComponent(q) },
  { name: '淘宝', keys: ['淘宝', '天猫'], build: (q) => 'https://s.taobao.com/search?q=' + encodeURIComponent(q) },
  { name: '京东', keys: ['京东'], build: (q) => 'https://search.jd.com/Search?keyword=' + encodeURIComponent(q) },
  { name: '微博', keys: ['微博'], build: (q) => 'https://s.weibo.com/weibo?q=' + encodeURIComponent(q) },
];

function findEngine(raw) {
  if (!raw) return SEARCH_ENGINES[0];
  const k = String(raw).toLowerCase();
  return SEARCH_ENGINES.find((e) => e.keys.some((x) => k === x.toLowerCase())) || SEARCH_ENGINES[0];
}

const ENGINE_WORDS = '百度|谷歌|必应|bing|google|baidu|知乎|b站|哔哩哔哩|bilibili|淘宝|天猫|京东|微博';

function searchQueryOk(query) {
  if (!query) return false;
  if (/然后|接着|之后|并且|点击|打开|输入/.test(query)) return false;
  // 逗号后若为补充动作（对比/比较/看看/查一下/介绍/说明），视为复合指令，不接管
  const tail = query.split(/[，,]/).slice(1).join(' ');
  if (/对比|比较|看看|查一下|介绍|说明|怎么样|如何/.test(tail)) return false;
  return true;
}

function matchWebSearch(text) {
  const t = text;
  let m;
  // 1) 引擎 + 动作 + 关键词：「百度一下 西安天气」「用百度搜索 西安天气」「知乎搜索 xxx」
  m = t.match(new RegExp('^(?:请|帮我|帮忙|麻烦|给我)?\\s*(?:用|在|通过)?\\s*(' + ENGINE_WORDS + ')\\s*(?:搜索一下|搜索|搜一下|搜|查一下|查询|一下)\\s*[：: ]?\\s*(.+?)\\s*[。！!]?$', 'i'));
  if (m && m[2]) {
    const engine = findEngine(m[1]);
    const query = stripQuote(m[2]);
    if (searchQueryOk(query)) return { engine: engine.name, query, url: engine.build(query) };
  }
  // 2) 无引擎动作 + 关键词：「搜索一下 西安天气」「搜一下 xxx」
  m = t.match(/^(?:请|帮我|帮忙|麻烦|给我)?\s*(?:搜索一下|搜一下|搜索|帮我搜|搜)\s*[：: ]?\s*(.+?)\s*[。！!]?$/);
  if (m && m[1]) {
    const query = stripQuote(m[1]);
    if (searchQueryOk(query)) return { engine: '百度', query, url: SEARCH_ENGINES[0].build(query) };
  }
  return null;
}

const webSearchSkill = {
  name: 'web.search',
  title: '网页搜索',
  description: '用百度/谷歌/必应/知乎/B站等打开搜索结果页（如「百度一下 天气」「搜索一下 西安天气」）',
  platforms: ['darwin', 'win32', 'linux'],
  risk: 'confirm',
  priority: 89,
  match: matchWebSearch,
  async run(params) {
    const r = await openInBrowser(params.url);
    if (r.error) return { ok: false, fallback: true, summary: r.error };
    return { ok: true, summary: `已请求在${params.engine}搜索「${params.query}」：${params.url}（未复核）`, verified: false, data: { url: params.url, engine: params.engine, query: params.query } };
  },
};

module.exports = [webOpenSkill, webSearchSkill];
module.exports.SITE_ALIASES = SITE_ALIASES;
module.exports.normalizeUrl = normalizeUrl;