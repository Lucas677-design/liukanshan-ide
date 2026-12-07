'use strict';

/**
 * 知乎 OAuth（账号登录）+ 个人积累（关注 / 创作 / 收藏）。
 *
 * ⚠️ 接口地址是占位的：官方指南要求"用 zhihu cli 获取接口地址"。
 *    拿到真实地址后，只需要改下面的 DEFAULT_PATHS（或用环境变量 ZHIHU_OAUTH_PATHS 覆盖），
 *    其它代码（会话、分页、收藏归档、前端）都不用动。
 *
 * 没配 oauthAppID/AppKey 时进入 mock：整套登录流程、用户页、收藏归档都能点通，
 * 只是数据是内置的，方便先看效果、也给评审在没有凭证时体验。
 *
 * 会话：Cookie（HttpOnly）给 Web 端；同一串 sid 也可以放 X-LKS-Session 头给桌面端用。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const state = require('./state');
const tree = require('./tree');

const COOKIE = 'lks_sid';
const SESSION_TTL = 7 * 24 * 60 * 60 * 1000;

/** 占位路径：按官方文档补齐即可 */
// 官方文档：授权页与换 token 都在 openapi.zhihu.com 域
const DEFAULT_PATHS = {
  authorize: '/authorize',
  token: '/access_token',
  // openapi 域：GET /user，只带 OAuth Bearer
  profile: '/user'
};

/**
 * 用户数据接口（官方 user-api）：在 developer.zhihu.com/api/v1 下，
 * 鉴权要 Access Secret + X-OAuth-Token 双凭证。
 */
const USER_PATHS = {
  creations: '/user/contents',
  following: '/user/followees',
  favorites: '/user/collections'
};

/** 去掉末尾斜杠（不用正则，避免补丁脚本转义踩坑） */
function trimSlash(value) {
  var s = String(value || '');
  while (s.length > 1 && s.charAt(s.length - 1) === '/') s = s.slice(0, -1);
  return s;
}

function oauthConfig() {
  return config.zhihu;
}

function isConfigured() {
  return !!(oauthConfig().oauthAppId && oauthConfig().oauthAppKey);
}

function isMock() {
  if (oauthConfig().provider === 'mock') return true;
  return !isConfigured();
}

function pathFor(name) {
  const raw = process.env.ZHIHU_OAUTH_PATHS;
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed[name] === 'string' && parsed[name]) return parsed[name];
    } catch (err) {
      console.warn('[oauth] ZHIHU_OAUTH_PATHS 不是合法 JSON，已忽略');
    }
  }
  return DEFAULT_PATHS[name] || '';
}

function status() {
  return {
    configured: isConfigured(),
    mock: isMock(),
    appId: oauthConfig().oauthAppId ? String(oauthConfig().oauthAppId).slice(0, 4) + '****' : '',
    authorizeBase: oauthConfig().oauthAuthorizeBase,
    apiBase: oauthConfig().apiBase,
    paths: Object.keys(DEFAULT_PATHS).reduce((acc, key) => {
      acc[key] = pathFor(key) || null;
      return acc;
    }, {})
  };
}

/* ------------------------------------------------------------------ *
 * 会话持久化（data/sessions.json）
 * ------------------------------------------------------------------ */

let store = { sessions: {}, devices: {} };
let storeFile = '';

function storePath() {
  return path.join(config.dataDir, 'sessions.json');
}

function loadStore() {
  if (storeFile) return;
  storeFile = storePath();
  try {
    const raw = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
    store = {
      sessions: raw && typeof raw.sessions === 'object' ? raw.sessions : {},
      devices: raw && typeof raw.devices === 'object' ? raw.devices : {}
    };
  } catch (err) {
    store = { sessions: {}, devices: {} };
  }
  prune();
}

function saveStore() {
  if (!storeFile) return;
  try {
    fs.mkdirSync(path.dirname(storeFile), { recursive: true });
    const tmp = storeFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(store), 'utf8');
    fs.renameSync(tmp, storeFile);
  } catch (err) {
    console.warn('[oauth] 保存会话失败:', err && err.message);
  }
}

function prune() {
  const now = Date.now();
  Object.keys(store.sessions).forEach((id) => {
    if (!store.sessions[id] || now - (store.sessions[id].createdAt || 0) > SESSION_TTL) delete store.sessions[id];
  });
  Object.keys(store.devices).forEach((code) => {
    if (!store.devices[code] || now - (store.devices[code].createdAt || 0) > 10 * 60 * 1000) delete store.devices[code];
  });
}

function newId() {
  return crypto.randomBytes(18).toString('hex');
}

/* ------------------------------------------------------------------ *
 * mock 数据
 * ------------------------------------------------------------------ */

const MOCK_USER = {
  id: 'mock-user-001',
  name: '刘看山体验号',
  headline: '嵌入式在读 · 正在啃 STM32',
  avatar: '',
  url: 'https://www.zhihu.com/people/liu-kan-shan-demo',
  counts: { following: 12, followers: 3, creations: 6, favorites: 9 }
};

const MOCK_FOLLOWING = [
  { name: '老张搞硬件', headline: '十年嵌入式，专治各种时序问题', url: 'https://www.zhihu.com/people/1' },
  { name: '电机小王子', headline: 'FOC / 无刷驱动 / 控制算法', url: 'https://www.zhihu.com/people/2' },
  { name: 'FPGA 阿甘', headline: '从 Verilog 到时序收敛', url: 'https://www.zhihu.com/people/3' },
  { name: '单片机劝退师', headline: '反鸡汤，只讲踩过的坑', url: 'https://www.zhihu.com/people/4' },
  { name: 'RTOS 女侠', headline: 'FreeRTOS 任务调度与内存', url: 'https://www.zhihu.com/people/5' }
];

const MOCK_CREATIONS = [
  { title: 'STM32 外部中断进不去的 7 个原因（附排查清单）', url: 'https://www.zhihu.com/p/1001', excerpt: '从 NVIC 使能到 EXTI 屏蔽位，逐条对一遍。', votes: 128 },
  { title: '用 DMA + 空闲中断做不定长串口接收', url: 'https://www.zhihu.com/p/1002', excerpt: 'NDTR 算长度的细节。', votes: 96 },
  { title: '为什么你的 I2C 从机只回一次数据', url: 'https://www.zhihu.com/p/1003', excerpt: 'HAL 回调里要重新开启接收。', votes: 74 },
  { title: '从 0 写一个状态机框架（C 语言）', url: 'https://www.zhihu.com/p/1004', excerpt: '函数指针表 + 事件驱动。', votes: 61 }
];

const MOCK_FAVORITES = [
  { title: 'GPIO 推挽与开漏到底怎么选', url: 'https://www.zhihu.com/p/2001', excerpt: '上拉电阻与驱动能力的关系。' },
  { title: '外部中断 EXTI 的边沿检测与消抖', url: 'https://www.zhihu.com/p/2002', excerpt: '硬件消抖与软件消抖的取舍。' },
  { title: 'STM32 时钟树一次讲清（HSE/PLL/APB）', url: 'https://www.zhihu.com/p/2003', excerpt: '外设不工作时先查这里。' },
  { title: 'I2C 上拉电阻计算与时钟拉伸', url: 'https://www.zhihu.com/p/2004', excerpt: '4.7k 不是万能值。' },
  { title: 'FreeRTOS 任务优先级翻转怎么破', url: 'https://www.zhihu.com/p/2005', excerpt: '互斥量继承机制。' },
  { title: '嵌入式新人第一年该学什么（路线版）', url: 'https://www.zhihu.com/p/2006', excerpt: '先跑通再深入。' }
];

/* ------------------------------------------------------------------ *
 * 上游调用
 * ------------------------------------------------------------------ */

function randomState() {
  return crypto.randomBytes(12).toString('hex');
}

function authorizeUrl(redirectUri, stateValue, extra) {
  const cfg = oauthConfig();
  const url = new URL(pathFor('authorize'), trimSlash(cfg.oauthAuthorizeBase) + '/');
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('app_id', String(cfg.oauthAppId || ''));
  url.searchParams.set('response_type', 'code');
  // 官方文档只列了三个参数；state 用于防 CSRF，若对方拒收未知参数可用 ZHIHU_OAUTH_SEND_STATE=0 关掉
  if (cfg.oauthSendState !== false && stateValue) url.searchParams.set('state', stateValue);
  if (extra && extra.scope) url.searchParams.set('scope', extra.scope);
  return url.toString();
}

async function httpJson(url, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(url, Object.assign({ signal: controller.signal }, options || {}));
    const text = await response.text();
    if (!response.ok) throw new Error('HTTP ' + response.status + ' ' + text.slice(0, 160));
    return text ? JSON.parse(text) : {};
  } finally {
    clearTimeout(timer);
  }
}

async function exchangeToken(code, redirectUri) {
  const cfg = oauthConfig();
  // 文档：POST /access_token，application/x-www-form-urlencoded
  const url = trimSlash(cfg.oauthApiBase) + pathFor('token');
  const form = new URLSearchParams();
  form.set('app_id', String(cfg.oauthAppId || ''));
  form.set('app_key', cfg.oauthAppKey || '');
  form.set('grant_type', 'authorization_code');
  form.set('redirect_uri', redirectUri);
  form.set('code', code);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      signal: controller.signal
    });
    const raw = await response.text();
    if (!response.ok) throw new Error('HTTP ' + response.status + ' ' + raw.slice(0, 160));

    const parsed = raw ? JSON.parse(raw) : {};
    /* 知乎用 HTTP 200 + {code:20001,data:"..."} 表达失败，必须自己判 */
    const bizCode = Number(parsed.code !== undefined ? parsed.code : parsed.Code);
    if (!Number.isNaN(bizCode) && bizCode !== 0 && bizCode !== 20000) {
      const detail = typeof parsed.data === 'string' ? parsed.data : (parsed.message || '');
      throw new Error('换 token 失败 code=' + bizCode + ' ' + String(detail).slice(0, 140));
    }
    const token = parsed.access_token || parsed.accessToken || (parsed.data && parsed.data.access_token) || '';
    if (!token) throw new Error('换 token 没有拿到 access_token：' + raw.slice(0, 120));
    return parsed;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchProfile(token) {
  const cfg = oauthConfig();
  const url = trimSlash(cfg.oauthApiBase) + pathFor('profile');

  // 官方文档：该接口只需 OAuth Bearer，不需要 Access Secret 或开放平台时间戳
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  let raw = '';
  try {
    const response = await fetch(url, { headers: { Authorization: 'Bearer ' + token }, signal: controller.signal });
    raw = await response.text();
    if (!response.ok) throw new Error('HTTP ' + response.status + ' ' + raw.slice(0, 160));
  } finally {
    clearTimeout(timer);
  }

  // uid 是 int64，超出 JS 安全整数范围：先从原文取数字串，再解析其余字段
  const uidPattern = new RegExp('"uid"' + String.fromCharCode(92) + 's*:' + String.fromCharCode(92) + 's*([0-9]+)');
  const uidMatch = raw.match(uidPattern);
  const data = raw ? JSON.parse(raw) : {};
  const record = (data && data.data && typeof data.data === 'object' && !Array.isArray(data.data)) ? data.data : data;

  // 官方说明：code 20000 也可能是成功；HTTP 200 但 code=404 表示用户不存在
  const code = data && (data.code !== undefined ? data.code : data.Code);
  if (code !== undefined && code !== null && code !== 0 && code !== 20000) {
    throw new Error('用户信息失败 code=' + code + ' ' + (data.message || data.Message || ''));
  }

  const uid = uidMatch ? uidMatch[1] : (record && record.uid !== undefined ? String(record.uid) : '');
  const hashId = String((record && (record.hash_id || record.hashId)) || '');
  if (!uid && !hashId) throw new Error('用户信息缺少 uid/hash_id，不建立会话');

  const rawName = String((record && (record.fullname || record.name)) || '').trim();

  return {
    id: hashId || uid,
    uid: uid,
    hashId: hashId,
    name: rawName || ('知乎用户' + (hashId || uid).slice(-4)),
    avatar: String((record && (record.avatar_path || record.avatar)) || ''),
    headline: String((record && record.headline) || ''),
    description: String((record && record.description) || ''),
    gender: String((record && record.gender) || ''),
    url: String((record && record.url) || ''),
    email: String((record && record.email) || ''),
    phoneNo: String((record && (record.phone_no || record.phone)) || '')
  };
}

/** 分页拉列表：真实接口 + mock 共用一套返回结构 */
async function fetchList(kind, token, offset, limit, opts) {
  const size = Math.max(1, Math.min(20, Number(limit) || 5));
  const from = Math.max(0, Number(offset) || 0);

  if (isMock() || token === 'mock-token') {
    const source = kind === 'following' ? MOCK_FOLLOWING : (kind === 'creations' ? MOCK_CREATIONS : MOCK_FAVORITES);
    const slice = source.slice(from, from + size);
    return {
      items: slice,
      offset: from,
      limit: size,
      total: source.length,
      hasMore: from + size < source.length,
      mock: true
    };
  }

  const cfg = oauthConfig();
  const target = USER_PATHS[kind] || USER_PATHS.creations;

  /* 官方文档：/user/contents 的 ContentType 必填；近期收藏（/user/collections）没有 Offset */
  const makeUrl = (withOffset) => {
    const built = new URL(trimSlash(cfg.apiBase) + target);
    built.searchParams.set('Limit', String(size));
    if (kind === 'creations') built.searchParams.set('ContentType', 'all');
    if (withOffset && kind !== 'favorites') built.searchParams.set('Offset', String(from));
    return built;
  };

  // 官方文档：用户数据接口 = Access Secret(Bearer) + X-OAuth-Token + 时间戳
  const headers = {
    Authorization: 'Bearer ' + (cfg.accessSecret || ''),
    'X-OAuth-Token': token,
    'X-Request-Timestamp': String(Math.floor(Date.now() / 1000))
  };

  let data;
  try {
    data = await httpJson(makeUrl(true), { headers: headers });
  } catch (first) {
    /* 个别部署对 Offset 敏感：退一步只带 Limit 再试一次，并把两条错误都带出来 */
    console.warn('[oauth] ' + kind + ' 首次失败（' + (first && first.message) + '），去掉 Offset 重试');
    try {
      data = await httpJson(makeUrl(false), { headers: headers });
    } catch (second) {
      throw new Error(String((second && second.message) || second) + ' ｜ 首次：' + String(first && first.message));
    }
  }

  const payload = (data && (data.Data || data.data)) || {};
  const code = data && (data.Code !== undefined ? data.Code : data.code);
  const shape = (opts && opts.shape) ? describeJson(data) : undefined;
  if (code !== undefined && code !== null && code !== 0 && code !== 20000) {
    const error = new Error('用户数据失败 code=' + code + ' ' + (data.Message || data.message || ''));
    error.shape = shape;
    throw error;
  }

  const rawItems = extractItems(data);
  if (opts && opts.shape && !rawItems.length) {
    console.warn('[oauth] 列表解析为 0 条，返回结构：' + JSON.stringify(shape));
  }
  const items = rawItems.slice(0, size).map(normalizeUserItem);
  const paging = payload.Paging || payload.paging || {};
  return {
    items: items,
    offset: from,
    limit: size,
    total: Number(paging.Totals || paging.totals) || items.length,
    hasMore: paging.IsEnd === false || items.length >= size,
    mock: false,
    shape: shape
  };
}

/** 官方用户数据字段 → 前端统一结构 */
/** 只描述 JSON 结构（不含内容），用于诊断返回形状 */
function describeJson(value, depth) {
  const level = depth || 0;
  if (level > 3) return '…';
  if (Array.isArray(value)) {
    if (!value.length) return '<array x0>';
    return ['<array x' + value.length + '>', describeJson(value[0], level + 1)];
  }
  if (value && typeof value === 'object') {
    const out = {};
    Object.keys(value).slice(0, 12).forEach((key) => { out[key] = describeJson(value[key], level + 1); });
    return out;
  }
  if (typeof value === 'string') return '<string len=' + value.length + '>';
  return value;
}

/** 宽容地从各种包裹里取出数组：Data.Items / data.items / Data(数组) / data(数组) / items / list / results / 顶层数组 */
function extractItems(data) {
  if (!data) return [];
  if (Array.isArray(data)) return data;
  const wrappers = [data.Data, data.data];
  for (const wrap of wrappers) {
    if (Array.isArray(wrap)) return wrap;
    if (wrap && typeof wrap === 'object') {
      for (const key of ['Items', 'items', 'list', 'List', 'results', 'Results', 'data']) {
        if (Array.isArray(wrap[key])) return wrap[key];
      }
    }
  }
  for (const key of ['Items', 'items', 'list', 'List', 'results', 'Results']) {
    if (Array.isArray(data[key])) return data[key];
  }
  return [];
}

function normalizeUserItem(item) {
  const author = item.Author || item.author || {};
  return {
    /* 关注列表的字段是 Fullname/AvatarUrl（官方文档），创作/收藏是 Title */
    name: String(item.Name || item.Fullname || item.fullname || item.Title || item.title || ''),
    title: String(item.Title || item.title || item.Name || item.Fullname || item.fullname || ''),
    headline: String(item.Headline || item.headline || author.Headline || author.headline || ''),
    excerpt: String(item.Summary || item.summary || item.excerpt || ''),
    url: String(item.Url || item.url || ''),
    avatar: String(item.AvatarUrl || item.avatar_url || author.AvatarUrl || ''),
    contentType: String(item.ContentType || ''),
    votes: Number(item.LikeCount || item.VoteUpCount || item.voteup_count) || 0,
    comments: Number(item.CommentCount) || 0,
    favorites: Number(item.FavoriteCount) || 0,
    followers: Number(item.FollowerCount) || 0,
    favTime: Number(item.FavTime) || 0,
    author: String(author.Name || author.Fullname || '')
  };
}

/* ------------------------------------------------------------------ *
 * 会话与设备码
 * ------------------------------------------------------------------ */

function createSession(profile, token, meta) {
  loadStore();
  const sid = newId();
  const extras = meta || {};
  store.sessions[sid] = {
    sid: sid,
    profile: profile,
    token: token || '',
    demo: !!extras.demo,
    createdAt: Date.now()
  };
  saveStore();
  return store.sessions[sid];
}

function getSession(sid) {
  loadStore();
  prune();
  const session = sid ? store.sessions[sid] : null;
  if (!session) return null;
  if (Date.now() - session.createdAt > SESSION_TTL) {
    delete store.sessions[sid];
    saveStore();
    return null;
  }
  return session;
}

function destroySession(sid) {
  loadStore();
  if (sid && store.sessions[sid]) {
    delete store.sessions[sid];
    saveStore();
    return true;
  }
  return false;
}

function createDevice() {
  loadStore();
  const code = crypto.randomBytes(6).toString('hex').toUpperCase();
  store.devices[code] = { code: code, status: 'pending', sid: '', createdAt: Date.now() };
  saveStore();
  return store.devices[code];
}

function pollDevice(code) {
  loadStore();
  prune();
  const device = store.devices[String(code || '').toUpperCase()];
  if (!device) return { status: 'unknown' };
  if (device.status === 'authorized') return { status: 'authorized', sid: device.sid };
  return { status: 'pending' };
}

function authorizeDevice(code, sid) {
  loadStore();
  const device = store.devices[String(code || '').toUpperCase()];
  if (!device) return false;
  device.status = 'authorized';
  device.sid = sid;
  saveStore();
  return true;
}

function parseCookies(header) {
  const result = {};
  String(header || '').split(';').forEach((part) => {
    const index = part.indexOf('=');
    if (index <= 0) return;
    result[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
  });
  return result;
}

function sessionFromRequest(req) {
  const header = req.headers['x-lks-session'];
  if (typeof header === 'string' && header) {
    const byHeader = getSession(header);
    if (byHeader) return byHeader;
  }
  const cookies = parseCookies(req.headers.cookie);
  return getSession(cookies[COOKIE]);
}

function cookieHeader(sid) {
  return COOKIE + '=' + encodeURIComponent(sid) + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + Math.floor(SESSION_TTL / 1000);
}

function clearCookieHeader() {
  return COOKIE + '=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0';
}

const pendingStates = new Map();

function beginFlow(redirectUri, deviceCode) {
  const stateValue = randomState();
  pendingStates.set(stateValue, { redirectUri: redirectUri, device: deviceCode || '', createdAt: Date.now() });
  return stateValue;
}

function consumeFlow(stateValue) {
  const ttl = 10 * 60 * 1000;

  if (stateValue) {
    const entry = pendingStates.get(stateValue);
    pendingStates.delete(stateValue);
    if (!entry) return null;
    if (Date.now() - entry.createdAt > ttl) return null;
    return entry;
  }

  /* 官方文档：实测授权回调可能不返 state。
     没有 state 时，只有"恰好一次未过期的发起记录"才放行，避免串号。 */
  const fresh = [];
  pendingStates.forEach((entry, key) => {
    if (entry && Date.now() - entry.createdAt <= ttl) fresh.push({ key: key, entry: entry });
  });
  if (!fresh.length) {
    console.warn('[oauth] 回调既没有 state，也没有未过期的发起记录，无法完成登录');
    return null;
  }
  fresh.sort((a, b) => (b.entry.createdAt || 0) - (a.entry.createdAt || 0));
  pendingStates.delete(fresh[0].key);
  console.warn('[oauth] 回调未带 state，按最近一次发起记录处理（候选 ' + fresh.length + ' 个，仅供联调）');
  return fresh[0].entry;
}

/** mock 模式：直接造一个"已登录"的会话，跳过真实跳转 */
function mockLogin(deviceCode) {
  const session = createSession(MOCK_USER, 'mock-token', { demo: true });
  if (deviceCode) authorizeDevice(deviceCode, session.sid);
  return session;
}

function mockSession() {
  return getSession(MOCK_USER.id) || null;
}

/* ------------------------------------------------------------------ *
 * 收藏归档：个人积累 → 技能树
 * ------------------------------------------------------------------ */

const KEYWORDS = ['GPIO', 'EXTI', '中断', 'I2C', 'SPI', 'DMA', 'UART', 'USART', '串口', '时钟', 'PWM', 'ADC', 'CAN', 'RTOS', 'FreeRTOS', '状态机', 'C语言', '指针', '定时器'];

function scoreNode(nodeName, title) {
  const name = String(nodeName || '').toUpperCase();
  const text = String(title || '').toUpperCase();
  let score = 0;
  if (name && text.indexOf(name) !== -1) score += 5;
  for (const keyword of KEYWORDS) {
    if (name.indexOf(keyword.toUpperCase()) !== -1 && text.indexOf(keyword.toUpperCase()) !== -1) score += 2;
  }
  // 名字里的字被标题命中越多，分数越高（粗糙但够用）
  const chars = Array.from(new Set(name.split('')));
  const hits = chars.filter((ch) => ch.length && text.indexOf(ch) !== -1).length;
  score += Math.min(3, Math.floor(hits / 3));
  return score;
}

function buildProposals(favorites) {
  const active = state.getActiveTree();
  if (!active) return { treeId: '', proposals: [] };

  const nodes = [];
  tree.walk(active.data, (node) => {
    if (node !== active.data) {
      nodes.push({ id: node.id, name: node.name, project: node.project || '', answers: (node.answers || []).length });
    }
  });

  const buckets = new Map();
  const unmatched = [];

  favorites.forEach((item) => {
    let best = null;
    let bestScore = 0;
    nodes.forEach((node) => {
      const score = scoreNode(node.name, item.title);
      if (score > bestScore) { bestScore = score; best = node; }
    });
    if (best && bestScore >= 2) {
      if (!buckets.has(best.id)) buckets.set(best.id, { nodeId: best.id, nodeName: best.name, items: [] });
      buckets.get(best.id).items.push({ title: item.title, url: item.url || '', excerpt: item.excerpt || '', source: 'zhihu' });
    } else {
      unmatched.push({ title: item.title, url: item.url || '' });
    }
  });

  const proposals = Array.from(buckets.values());
  return { treeId: active.id, treeName: active.name, proposals: proposals, unmatched: unmatched, total: favorites.length };
}

function applyProposals(treeId, proposals) {
  const list = Array.isArray(proposals) ? proposals : [];
  let attached = 0;
  let nodes = 0;
  for (const proposal of list) {
    if (!proposal || !proposal.nodeId || !Array.isArray(proposal.items) || !proposal.items.length) continue;
    const node = state.addAnswers(treeId, proposal.nodeId, proposal.items);
    if (node) { attached += proposal.items.length; nodes += 1; }
  }
  if (nodes) state.publish('tree_changed', { treeId: treeId, name: '', changes: ['收藏归档：' + attached + ' 条资料挂到 ' + nodes + ' 个节点'] });
  return { attached: attached, nodes: nodes };
}

module.exports = {
  DEFAULT_PATHS,
  trimSlash,
  USER_PATHS,
  normalizeUserItem,
  MOCK_USER,
  status,
  isConfigured,
  isMock,
  pathFor,
  authorizeUrl,
  exchangeToken,
  fetchProfile,
  extractItems,
  describeJson,
  fetchList,
  createSession,
  getSession,
  destroySession,
  createDevice,
  pollDevice,
  authorizeDevice,
  sessionFromRequest,
  cookieHeader,
  clearCookieHeader,
  beginFlow,
  consumeFlow,
  mockLogin,
  mockSession,
  buildProposals,
  applyProposals,
  MOCK_FAVORITES,
  MOCK_FOLLOWING,
  MOCK_CREATIONS,
  COOKIE
};
