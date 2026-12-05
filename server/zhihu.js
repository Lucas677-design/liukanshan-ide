'use strict';

/**
 * 知乎开放能力适配层。
 *
 * 官方只发一个凭证：**Access Secret**（知乎数据开放平台里创建）。
 * 这个文件里的"路径表"不是官方配置项，而是适配层自身的映射：
 *  - search 用的是旧版 main.py 里已经跑通的接口（developer.zhihu.com/api/v1/content/zhihu_search）
 *  - 其它能力的路径按官方文档补进 DEFAULT_PATHS，或用环境变量 ZHIHU_PATHS 覆盖，不需要改代码
 *  - 路径缺失/调用失败时自动降级成 mock（界面上会标"示例数据"），不会把功能打断
 *
 * provider：
 *  - off  ：强制走 mock（演示用）
 *  - mock ：走 mock
 *  - http ：真实调用（需要 ZHIHU_ACCESS_SECRET + ZHIHU_API_BASE + 对应能力路径）
 */

const config = require('./config');
const state = require('./state');

/** 按官方文档补齐这里即可，键名就是能力名 */
const DEFAULT_PATHS = {
  // 官方文档：GET /api/v1/content/zhihu_search
  search: '/content/zhihu_search',
  // 官方文档：GET /api/v1/content/hot_list（Limit ≤ 30）
  hot: '/content/hot_list',
  // 官方文档：POST https://developer.zhihu.com/v1/chat/completions（OpenAI 兼容）
  chat: '/v1/chat/completions',
  answer: '',
  'kb.search': '',
  'kb.upload': '',
  favorites: ''
};

/** 官方错误码：https://developer.zhihu.com/api/v1/content/zhihu_search */
const ERROR_TEXT = {
  10001: '参数错误',
  20001: '鉴权失败（检查 ZHIHU_SECRET 是否有效）',
  30001: '频率限制（当日额度可能已用完）',
  90001: '知乎内部错误'
};

/** 最近一次上游失败，/quota 会展示，方便判断"到底是没配还是被限流" */
const lastError = { capability: '', code: 0, message: '', at: 0 };

/** 搜索结果缓存：同一句话反复问不该反复打接口（额度很贵） */
const SEARCH_TTL = 10 * 60 * 1000;
const SEARCH_MAX = 100;
const searchCache = new Map();
/** 被限流（30001）后冷却一段时间，期间直接走缓存/示例，不再打接口 */
const COOLDOWN_MS = 60 * 1000;
let cooldownUntil = 0;

function cacheKey(query, count, sortBy) {
  return String(query || '').trim() + '|' + count + '|' + (sortBy || '');
}

function cacheGet(key) {
  const hit = searchCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > SEARCH_TTL) {
    searchCache.delete(key);
    return null;
  }
  return hit.items;
}

function cacheSet(key, items) {
  if (searchCache.size >= SEARCH_MAX) {
    const oldest = searchCache.keys().next().value;
    searchCache.delete(oldest);
  }
  searchCache.set(key, { at: Date.now(), items: items });
}

/** 测试/运维用：清空所有缓存与限流冷却 */
function resetGate() {
  cooldownUntil = 0;
  searchCache.clear();
  answerCache.clear();
  hotCache.at = 0;
  hotCache.items = [];
}

function cacheInfo() {
  return {
    size: searchCache.size,
    ttlSeconds: Math.floor(SEARCH_TTL / 1000),
    cooldownSeconds: Math.max(0, Math.ceil((cooldownUntil - Date.now()) / 1000)),
    hotCached: hotCache.items.length > 0,
    hotAgeSeconds: hotCache.at ? Math.floor((Date.now() - hotCache.at) / 1000) : 0,
    answerCached: answerCache.size
  };
}

function noteError(capability, code, message) {
  lastError.capability = capability;
  lastError.code = code || 0;
  lastError.message = message || ERROR_TEXT[code] || '';
  lastError.at = Date.now();
  console.warn('[zhihu] ' + capability + ' 失败：' + (code ? 'Code=' + code + ' ' : '') + lastError.message);
}

const CAPABILITY_LABELS = {
  search: '搜索',
  hot: '热榜',
  chat: '直答',
  answer: '直答',
  'kb.search': '知识库检索',
  'kb.upload': '知识库上传',
  favorites: '个人积累（收藏）'
};

const MOCK_POSTS = {
  'I2C': [
    {
      title: 'STM32 HAL 库 I2C 从机收不到数据，最后发现是这点',
      url: 'https://www.zhihu.com/question/0000001',
      excerpt: '用了 HAL_I2C_Slave_Receive_IT 就要在回调里重新开启接收，否则只进一次中断。'
    },
    {
      title: '硬件 I2C 和软件模拟 I2C 到底该选哪个？实测对比',
      url: 'https://www.zhihu.com/question/0000002',
      excerpt: '上拉电阻 4.7k、速率 100k 的情况下两者都稳，但硬件 I2C 的时钟拉伸要留意。'
    }
  ],
  'DMA': [
    {
      title: 'STM32 DMA + 串口空闲中断做不定长接收，实测可用方案',
      url: 'https://www.zhihu.com/question/0000003',
      excerpt: '关键是先把 DMA 循环模式关掉，再用 IDLE 中断取 NDTR 算长度。'
    }
  ],
  'PWM': [
    {
      title: '定时器输出 PWM 频率和占空比怎么算？一张图讲清',
      url: 'https://www.zhihu.com/question/0000004',
      excerpt: '频率 = 时钟 / ((PSC+1)*(ARR+1))，占空比 = CCR/(ARR+1)。'
    }
  ],
  'default': [
    {
      title: '嵌入式新手最容易踩的 10 个坑（时钟、引脚复用、中断优先级）',
      url: 'https://www.zhihu.com/question/0000005',
      excerpt: '排名第一的是忘了开外设时钟，排名第二的是引脚复用没配 AF。'
    },
    {
      title: '从 51 到 STM32：我的第一个月学习路线复盘',
      url: 'https://www.zhihu.com/question/0000006',
      excerpt: '先跑通 GPIO 和串口打印，再上定时器和中断，最后才是 DMA 与 RTOS。'
    }
  ]
};

function envPaths() {
  const raw = process.env.ZHIHU_PATHS;
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (err) {
    console.warn('[zhihu] ZHIHU_PATHS 不是合法 JSON，已忽略');
    return {};
  }
}

function pathFor(capability) {
  const overrides = envPaths();
  if (typeof overrides[capability] === 'string' && overrides[capability]) return overrides[capability];
  return DEFAULT_PATHS[capability] || '';
}

function provider() {
  if (config.zhihu.provider === 'off' || config.zhihu.provider === 'mock') return 'mock';
  return 'http';
}

function isMock() {
  return provider() !== 'http';
}

/** 这个能力现在能不能真的调用 */
function isReady(capability) {
  if (isMock()) return false;
  if (!config.zhihu.accessSecret || !config.zhihu.apiBase) return false;
  return !!pathFor(capability);
}

/** 给 /health、/quota 用的自检信息：哪些能力已接、哪些还在 mock */
function capabilityReport() {
  const report = {};
  Object.keys(CAPABILITY_LABELS).forEach((capability) => {
    report[capability] = {
      label: CAPABILITY_LABELS[capability],
      ready: isReady(capability),
      path: pathFor(capability) || null,
      reason: isReady(capability) ? null : (isMock() ? 'provider=mock' : (!pathFor(capability) ? '未配置接口路径' : '缺少 Access Secret 或 API base'))
    };
  });
  return report;
}

function baseUrl() {
  return String(config.zhihu.apiBase || '').replace(/\/+$/, '');
}

function authHeaders() {
  return {
    Authorization: 'Bearer ' + config.zhihu.accessSecret,
    'X-Request-Timestamp': String(Math.floor(Date.now() / 1000)),
    'Content-Type': 'application/json'
  };
}

async function httpGet(pathname, query) {
  const url = new URL(baseUrl() + pathname);
  Object.keys(query || {}).forEach((key) => url.searchParams.set(key, String(query[key])));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(url, { method: 'GET', headers: authHeaders(), signal: controller.signal });
    const text = await response.text();
    if (!response.ok) throw new Error('HTTP ' + response.status + ' ' + text.slice(0, 160));
    return text ? JSON.parse(text) : {};
  } finally {
    clearTimeout(timer);
  }
}

async function httpPost(pathname, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const response = await fetch(baseUrl() + pathname, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify(body || {}),
      signal: controller.signal
    });
    const text = await response.text();
    if (!response.ok) throw new Error('HTTP ' + response.status + ' ' + text.slice(0, 160));
    return text ? JSON.parse(text) : {};
  } finally {
    clearTimeout(timer);
  }
}

function mockPosts(query) {
  const key = Object.keys(MOCK_POSTS).find((item) => item !== 'default' && String(query).toUpperCase().includes(item.toUpperCase()));
  return (MOCK_POSTS[key || 'default']).map((item) => Object.assign({}, item, { source: 'zhihu-mock' }));
}

/** 把知乎返回的帖子归一化成前端要的形状（字段名以官方文档为准，兼容 sizes 差异） */
function normalizeItems(payload, limit) {
  const data = payload && (payload.Data || payload.data);
  const items = (data && (data.Items || data.items || data.results)) || payload.items || payload.results || [];
  if (!Array.isArray(items)) return [];
  return items.slice(0, limit).map((item) => ({
    title: String(item.Title || item.title || '').slice(0, 120),
    url: String(item.Url || item.url || ''),
    excerpt: String(item.ContentText || item.excerpt || item.summary || '').slice(0, 300),
    author: String(item.AuthorName || item.author || '').slice(0, 40),
    votes: Number(item.VoteUpCount) || 0,
    comments: Number(item.CommentCount) || 0,
    contentType: String(item.ContentType || ''),
    source: 'zhihu'
  })).filter((item) => item.title);
}

/** 文档：Count 默认 10、最大 10、<=0 取默认 */
function clampCount(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return 10;
  return Math.max(1, Math.min(10, Math.round(number)));
}

/* ------------------------------------------------------------------ *
 * 对外能力
 * ------------------------------------------------------------------ */

/**
 * 搜索：返回 [{title,url,excerpt,author,votes,source}]
 * @param {string} query
 * @param {number} count 1..10（超出会被截断）
 * @param {string} [sortBy] 例如 'VoteUpCount:desc'、'VoteUpCount:none:(10,)'
 */
async function search(query, count, sortBy, meta) {
  const want = clampCount(count);
  const info = meta || {};
  const key = cacheKey(query, want, sortBy);

  const cached = cacheGet(key);
  if (cached) {
    info.fromCache = true;
    return cached;
  }

  if (!isReady('search')) return mockPosts(query);

  // 后台自动检索（聊天里顺带查）额外受日上限约束；用户主动搜索 / 点节点资料不受限
  if (info.background) {
    const used = state.quotaSnapshot().counts.search || 0;
    if (used >= config.zhihu.dailyCap) {
      console.warn('[zhihu] 今日后台检索已达上限 ' + config.zhihu.dailyCap + ' 次，改用示例数据');
      info.capped = true;
      return mockPosts(query);
    }
  }

  // 正在冷却：不打接口，直接给示例数据，避免继续撞限流
  if (Date.now() < cooldownUntil) {
    info.cooldown = true;
    console.warn('[zhihu] 限流冷却中，暂用示例数据（' + cacheInfo().cooldownSeconds + 's）');
    return mockPosts(query);
  }

  state.bumpQuota('search');

  const attempt = async (withSort) => {
    const params = { Query: query, Count: want };
    if (withSort) params.SortBy = withSort;
    return httpGet(pathFor('search'), params);
  };

  try {
    let payload;
    try {
      payload = await attempt(sortBy);
    } catch (err) {
      noteError('search', 0, err && err.message);
      return mockPosts(query);
    }

    // 文档：参数不合法（10001）。带了 SortBy 就退回不带 SortBy 重试一次
    if (payload && payload.Code === 10001 && sortBy) {
      console.warn('[zhihu] SortBy 被拒绝，去掉后重试');
      try {
        payload = await attempt('');
      } catch (err) {
        noteError('search', 0, err && err.message);
        return mockPosts(query);
      }
    }

    if (payload && typeof payload.Code === 'number' && payload.Code !== 0) {
      noteError('search', payload.Code, payload.Message);
      if (payload.Code === 30001) {
        cooldownUntil = Date.now() + COOLDOWN_MS;
        console.warn('[zhihu] 触发限流，冷却 ' + Math.floor(COOLDOWN_MS / 1000) + 's');
      }
      return mockPosts(query);
    }

    const list = normalizeItems(payload, want);
    if (!list.length) {
      const reason = (payload && payload.Data && payload.Data.EmptyReason) || '无结果';
      console.warn('[zhihu] 搜索为空：' + reason);
      return mockPosts(query);
    }
    cacheSet(key, list);
    return list;
  } catch (err) {
    noteError('search', 0, err && err.message);
    return mockPosts(query);
  }
}

/** 给技能树节点找资料：用赞同数过滤噪音，但保留相关性顺序 */
async function answersForNode(nodeName) {
  const list = await search(nodeName + ' 嵌入式 教程', 3, 'VoteUpCount:none:(5,)');
  return list.map((item) => ({
    title: item.title,
    url: item.url,
    excerpt: item.excerpt,
    author: item.author,
    votes: item.votes,
    source: item.source
  }));
}

/** 热榜额度极少（官方额度页只有个位数），缓存 5 分钟 */
const HOT_TTL = 5 * 60 * 1000;
const hotCache = { at: 0, items: [] };

/** 直答按问题缓存，重复点同一个节点不再消耗额度 */
const ANSWER_TTL = 30 * 60 * 1000;
const ANSWER_MAX = 50;
const answerCache = new Map();

function answerKey(question, model) {
  return String(model || '') + '|' + String(question || '').trim();
}

const MOCK_HOT = [
  { title: '为什么单片机公司都在做 AI 加速单元', url: '', summary: '' },
  { title: '嵌入式还值得学吗？2026 年的真实就业情况', url: '', summary: '' }
];

/** 热榜：GET /content/hot_list?Limit=N（文档：默认 30，最大 30，越界回退 30） */
function clampHotLimit(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0 || number > 30) return 30;
  return Math.round(number);
}

async function hotTopics(limit) {
  const want = clampHotLimit(limit);
  if (!isReady('hot')) return MOCK_HOT.slice();

  // 缓存优先：热榜额度通常只有个位数
  if (hotCache.at && Date.now() - hotCache.at < HOT_TTL && hotCache.items.length) {
    return hotCache.items.slice(0, want);
  }
  if (Date.now() < cooldownUntil) {
    console.warn('[zhihu] 限流冷却中，热榜改用缓存/示例数据');
    return (hotCache.items.length ? hotCache.items : MOCK_HOT).slice(0, want);
  }

  state.bumpQuota('hot');
  try {
    const payload = await httpGet(pathFor('hot'), { Limit: want });
    if (payload && typeof payload.Code === 'number' && payload.Code !== 0) {
      noteError('hot', payload.Code, payload.Message);
      if (payload.Code === 30001) {
        cooldownUntil = Date.now() + COOLDOWN_MS;
        console.warn('[zhihu] 热榜触发限流，冷却 ' + Math.floor(COOLDOWN_MS / 1000) + 's');
      }
      return (hotCache.items.length ? hotCache.items : MOCK_HOT).slice(0, want);
    }
    const data = (payload && payload.Data) || {};
    const items = Array.isArray(data.Items) ? data.Items : [];
    const list = items.slice(0, want).map((item) => ({
      title: String(item.Title || '').slice(0, 120),
      url: String(item.Url || ''),
      thumbnail: String(item.ThumbnailUrl || ''),
      summary: String(item.Summary || '').slice(0, 200)
    })).filter((item) => item.title);
    if (list.length) {
      hotCache.at = Date.now();
      hotCache.items = list;
      return list;
    }
    return MOCK_HOT.slice();
  } catch (err) {
    noteError('hot', 0, err && err.message);
    return (hotCache.items.length ? hotCache.items : MOCK_HOT).slice(0, want);
  }
}

/** 去掉末尾斜杠（不用正则，避免模板字符串转义踩坑） */
function trimSlash(value) {
  var s = String(value || '');
  while (s.length > 1 && s.charAt(s.length - 1) === '/') s = s.slice(0, -1);
  return s;
}

/** 读完整 JSON 响应（带鉴权头） */
async function chatJson(body) {
  const url = trimSlash(config.zhihu.chatBase || 'https://developer.zhihu.com') + pathFor('chat');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);
  try {
    const response = await fetch(url, { method: 'POST', headers: authHeaders(), body: JSON.stringify(body), signal: controller.signal });
    const text = await response.text();
    if (!response.ok) throw new Error('HTTP ' + response.status + ' ' + text.slice(0, 200));
    return text ? JSON.parse(text) : {};
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 直答：POST /v1/chat/completions（OpenAI 兼容）
 * model 三档：zhida-fast-1p5 / zhida-thinking-1p5 / zhida-agent
 * 流式会先吐 reasoning_content（思考过程），再吐 content（正文）；两者都忽略心跳注释 : keep-alive
 */
async function directAnswer(question, onDelta, options) {
  const opts = options || {};
  const model = opts.model || config.zhihu.zidaModel || 'zhida-thinking-1p5';
  const wantsStream = typeof onDelta === 'function';

  if (!isReady('chat')) {
    const posts = mockPosts(question);
    const text = [
      '这是演示模式下的综合回答（知乎直答接口尚未配置）：',
      '',
      '1. **先确认时钟与引脚复用** —— 外设不工作十有八九是 RCC 没开或 AF 编号不对。',
      '2. **用最小例程验证** —— 把问题从项目里剥出来，20 行内能跑通再往回加。',
      '3. **看现象而不是猜** —— 串口打印、示波器、调试器打断点，三选一先看到现象。'
    ].join('\n');
    await emitChunks(text, onDelta);
    return { text: text, references: posts, mock: true };
  }

  const cacheKey = answerKey(question, model);
  const cachedAnswer = answerCache.get(cacheKey);
  if (cachedAnswer && Date.now() - cachedAnswer.at < ANSWER_TTL) {
    if (wantsStream) await emitChunks(cachedAnswer.text, onDelta);
    return { text: cachedAnswer.text, references: [], mock: false, model: model, cached: true };
  }
  if (Date.now() < cooldownUntil) {
    console.warn('[zhihu] 限流冷却中，直答改用缓存/示例数据');
    if (cachedAnswer) {
      if (wantsStream) await emitChunks(cachedAnswer.text, onDelta);
      return { text: cachedAnswer.text, references: [], mock: false, model: model, cached: true };
    }
    const fallback = '知乎直答正在限流冷却中，稍后再试（额度宝贵，请勿连续点击）。';
    if (wantsStream) await emitChunks(fallback, onDelta);
    return { text: fallback, references: [], mock: true, model: model };
  }

  state.bumpQuota('answer');
  const body = { model: model, messages: [{ role: 'user', content: String(question || '') }], stream: wantsStream };

  try {
    if (!wantsStream) {
      const payload = await chatJson(body);
      if (payload && payload.error) throw new Error(payload.error.message || '直答返回错误');
      const choice = payload && payload.choices && payload.choices[0];
      const text = String((choice && choice.message && choice.message.content) || '');
      if (text) {
        if (answerCache.size >= ANSWER_MAX) answerCache.delete(answerCache.keys().next().value);
        answerCache.set(cacheKey, { at: Date.now(), text: text });
      }
      return { text: text || '（知乎直答没有返回内容）', references: [], mock: false, model: model };
    }

    const url = trimSlash(config.zhihu.chatBase || 'https://developer.zhihu.com') + pathFor('chat');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120000);
    try {
      const response = await fetch(url, { method: 'POST', headers: authHeaders(), body: JSON.stringify(body), signal: controller.signal });
      if (!response.ok || !response.body) {
        const detail = await response.text().catch(() => '');
        throw new Error('HTTP ' + response.status + ' ' + detail.slice(0, 160));
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      let text = '';
      let streamError = '';
      let done = false;

      while (!done) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });

        let index = buffer.indexOf('\n');
        while (index !== -1) {
          const line = buffer.slice(0, index).trim();
          buffer = buffer.slice(index + 1);
          index = buffer.indexOf('\n');
          if (!line || line.charAt(0) === ':') continue;          // 心跳
          if (line.indexOf('data:') !== 0) continue;
          const payloadText = line.slice(5).trim();
          if (payloadText === '[DONE]') { done = true; break; }
          try {
            const parsed = JSON.parse(payloadText);
            if (parsed.error) streamError = parsed.error.message || 'stream error';
            const choice = parsed.choices && parsed.choices[0];
            if (choice && choice.finish_reason === 'error') streamError = streamError || 'stream error';
            const delta = choice && choice.delta;
            if (delta && delta.content) {
              text += delta.content;
              onDelta(delta.content);
            }
          } catch (err) {
            /* 单条事件解析失败就跳过 */
          }
        }
      }

      if (streamError && !text) throw new Error(streamError);
      if (text && !streamError) {
        if (answerCache.size >= ANSWER_MAX) answerCache.delete(answerCache.keys().next().value);
        answerCache.set(cacheKey, { at: Date.now(), text: text });
      }
      return { text: text, references: [], mock: false, model: model, error: streamError || undefined };
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    console.warn('[zhihu] 直答失败，降级为 mock：', err && err.message);
    noteError('answer', 0, err && err.message);
    return { text: '知乎直答暂时不可用：' + (err && err.message), references: [], mock: true };
  }
}

/** 知识库 RAG 检索 */
async function knowledgeQuery(question) {
  if (!isReady('kb.search')) return { chunks: [], mock: true };
  state.bumpQuota('kb.search');
  try {
    const payload = await httpPost(pathFor('kb.search'), { query: question });
    const chunks = normalizeItems(payload, 5).map((item) => ({ title: item.title, excerpt: item.excerpt, url: item.url }));
    return { chunks: chunks, mock: false };
  } catch (err) {
    console.warn('[zhihu] 知识库检索失败：', err && err.message);
    return { chunks: [], mock: true };
  }
}

async function emitChunks(text, onDelta) {
  if (typeof onDelta !== 'function') return;
  const pieces = String(text).match(/[^。！？\n]+[。！？\n]?/g) || [text];
  for (let i = 0; i < pieces.length; i += 1) {
    onDelta(pieces[i]);
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
}

function quota() {
  const snapshot = state.quotaSnapshot();
  return {
    date: snapshot.date,
    counts: snapshot.counts,
    provider: provider(),
    mock: isMock(),
    accessSecret: config.zhihu.accessSecret ? '已配置' : '未配置',
    apiBase: config.zhihu.apiBase || '',
    capabilities: capabilityReport(),
    lastError: lastError.at ? Object.assign({}, lastError) : null,
    cache: cacheInfo()
  };
}

module.exports = {
  DEFAULT_PATHS,
  CAPABILITY_LABELS,
  provider,
  isMock,
  isReady,
  capabilityReport,
  pathFor,
  search,
  answersForNode,
  hotTopics,
  clampHotLimit,
  directAnswer,
  knowledgeQuery,
  quota,
  mockPosts,
  normalizeItems,
  clampCount,
  noteError,
  cacheInfo,
  resetGate,
  ERROR_TEXT
};
