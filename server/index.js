'use strict';

/**
 * 刘看山后端（唯一后端）：桌面端、Web 端、VS Code 插件都连这里。
 * 端口默认 8000，路径与旧 Python 版保持兼容，另外新增树/进度/SSE 接口。
 *
 * 启动：node server/index.js      （或 npm run server）
 */

const http = require('http');
const crypto = require('crypto');
const config = require('./config');
const state = require('./state');
const tree = require('./tree');
const prompt = require('./prompt');
const llm = require('./llm');
const zhihu = require('./zhihu');
const oauth = require('./oauth');
const util = require('./http-util');

const MAX = config.limits;

/**
 * 路由清单：/routes 与启动日志都会用它，方便一眼确认"这份后端有没有某个接口"。
 * 新增路由时记得同步这里。
 */
const ROUTE_LIST = [
    'GET /',
    'GET /health',
    'GET /api/tenant',
    'GET /routes',
    'GET /quota',
    'GET /trees',
    'POST /trees',
    'GET /trees/:id',
    'PATCH /trees/:id',
    'DELETE /trees/:id',
    'POST /trees/:id/active',
    'POST /trees/:id/progress',
    'POST /trees/:id/answers',
    'POST /chat',
    'POST /chat/stream',
    'POST /chat/auto',
    'POST /review',
    'POST /update_code',
    'GET /code',
    'GET /reviews',
    'GET /events',
    'GET /get_event',
    'POST /search',
    'POST /update_progress',
    'GET /get_progress',
    'POST /generate_tree',
    'POST /zhihu/answer',
    'GET /zhihu/hot',
    'GET /api/oauth/status',
    'GET /oauth/start',
    'GET /oauth/callback',
    'GET /auth/callback',
    'POST /api/login/device',
    'GET /api/login/device/:code',
    'GET /api/me',
    'POST /api/login/demo',
    'POST /api/logout',
    'GET /api/oauth/last-error',
    'GET /api/me/health',
    'GET /api/me/:kind',
    'POST /api/me/import-favorites',
    'POST /api/me/import-favorites/apply'
];

/* ------------------------------------------------------------------ *
 * 小工具
 * ------------------------------------------------------------------ */

function clampText(value, max) {
  return String(value == null ? '' : value).slice(0, max);
}

/** 从请求里推出对外的 origin（OAuth 回调地址要用它，部署在反代后面也成立） */
/** 读 cookie */
function readCookie(req, name) {
  const raw = String((req.headers && req.headers.cookie) || '');
  for (const part of raw.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    if (part.slice(0, index).trim() === name) return decodeURIComponent(part.slice(index + 1).trim());
  }
  return '';
}

/**
 * 解析本次请求的租户：
 * shared（体验号，任何人可显式进入） / user:<id>（已登录） / anon:<uuid>（匿名访客）
 */
function resolveTenant(req, url) {
  const explicit = String((req.headers['x-lks-tenant'] || url.searchParams.get('tenant') || '')).toLowerCase();
  if (explicit === 'shared' || explicit === 'demo') return { id: 'shared', reason: 'explicit' };

  let session = null;
  try { session = oauth.sessionFromRequest(req); } catch (err) { session = null; }
  if (session && session.profile && session.profile.id) {
    return { id: 'user:' + session.profile.id, reason: 'session' };
  }

  /* 插件没有 cookie，用稳定的安装 ID 作为匿名身份 */
  const anonHeader = String(req.headers['x-lks-anon'] || '').trim();
  if (/^[a-z0-9-]{8,64}$/i.test(anonHeader)) return { id: 'anon:' + anonHeader, reason: 'anon-header' };

  const cached = readCookie(req, 'lks_anon');
  if (cached && /^[a-z0-9-]{8,64}$/i.test(cached)) return { id: 'anon:' + cached, reason: 'anon-cookie' };

  return { id: 'anon:' + crypto.randomBytes(8).toString('hex'), reason: 'anon-new' };
}

/** 限流守卫：超限直接回 429 并返回 true */
function rateLimited(res, req, kind) {
  const limit = Number((config.rateLimit && config.rateLimit[kind]) || 0);
  if (!limit) return false;
  const gate = state.hitRate(kind, limit);
  if (gate.allowed) return false;
  const message = {
    chat: '今天的 AI 对话次数用完了',
    tree: '今天生成的学习路线太多了',
    search: '今天的知乎搜索次数用完了',
    hot: '今天刷新热榜的次数用完了',
    answer: '今天的知乎直答次数用完了',
    review: '今天的代码巡检次数用完了'
  }[kind] || '调用太频繁了';
  res.setHeader('X-RateLimit-Limit', String(limit));
  res.setHeader('X-RateLimit-Remaining', '0');
  util.sendJson(res, 429, {
    error: message + '（每个空间每天 ' + limit + ' 次），明天再来，或切到「体验号」看示例',
    code: 'RATE_LIMIT',
    kind: kind,
    limit: limit
  });
  return true;
}

/** 计算授权回调：显式参数 > 固定配置（可拼分享码）> 按请求来源推导 */
function buildRedirectUri(req, url) {
  const explicit = url.searchParams.get('redirect_uri');
  if (explicit) return explicit;

  /* 固定配置原样发送：知乎按"不带 query"校验，多一个参数就会被判无效。
     分享码只用于登录成功后的落回地址（loginOkPath）。 */
  const fixed = String(config.zhihu.oauthRedirectUri || '').trim();
  if (fixed) return fixed;
  return originOf(req) + '/oauth/callback';
}

/** 登录成功后落回的地址：带分享码（有些部署平台没它会把页面拦掉） */
/** 把会话 id 拼进跳转地址：某些代理会丢掉 302 上的 Set-Cookie，前端用 localStorage 兜底 */
function withSid(pathname, sid) {
  if (!pathname || !sid) return pathname;
  return pathname + (pathname.indexOf('?') === -1 ? '?' : '&') + 'sid=' + encodeURIComponent(sid);
}

function loginOkPath() {
  const share = String(config.zhihu.oauthShareCode || '').trim();
  return share ? '/?sharecode=' + encodeURIComponent(share) + '&login=ok' : '/?login=ok';
}

let lastOAuthError = null;

function noteOAuthError(message) {
  lastOAuthError = { message: String(message || '').slice(0, 300), at: Date.now() };
  console.error('[oauth] 登录失败:', lastOAuthError.message);
}

function originOf(req) {
  const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || ('127.0.0.1:' + config.port)).split(',')[0].trim();
  return proto + '://' + host;
}

function validateHistory(history) {
  if (!Array.isArray(history)) return [];
  return history
    .slice(-MAX.historyEntries)
    .filter((item) => item && (item.role === 'user' || item.role === 'assistant') && typeof item.content === 'string' && item.content.trim())
    .map((item) => ({ role: item.role, content: item.content.slice(0, MAX.historyChars) }));
}

function resolveTree(body) {
  if (body && typeof body.treeId === 'string' && body.treeId) {
    const found = state.getTree(body.treeId);
    if (found) return found;
  }
  if (body && typeof body.tree_id === 'string' && body.tree_id) {
    const found = state.getTree(body.tree_id);
    if (found) return found;
  }
  const active = state.getActiveTree();
  if (!active) return null;
  const name = body && (body.active_tree || body.activeTree);
  if (typeof name === 'string' && name.trim()) {
    const list = state.listTrees();
    const hit = list.find((item) => item.name === name.trim());
    if (hit) {
      const found = state.getTree(hit.id);
      if (found) return found;
    }
  }
  return active;
}

function selectedNodeInfo(treeItem, selectedId, selectedName) {
  if (!treeItem) return null;
  if (selectedId) {
    const byId = tree.findById(treeItem.data, selectedId);
    if (byId) return byId;
  }
  if (selectedName) return tree.findByName(treeItem.data, selectedName);
  return null;
}

/** 流式输出时先压住尾巴，避免 [NEW_NODE: …] 半截指令闪到界面上 */
function createTailHold(hold, onText) {
  let buffer = '';
  let sent = 0;
  return {
    push(chunk) {
      buffer += chunk;
      const limit = buffer.length - hold;
      if (limit > sent) {
        onText(buffer.slice(sent, limit));
        sent = limit;
      }
    },
    finish() {
      if (buffer.length > sent) {
        onText(buffer.slice(sent));
        sent = buffer.length;
      }
    },
    get text() { return buffer; }
  };
}

/* ------------------------------------------------------------------ *
 * 核心对话
 * ------------------------------------------------------------------ */

async function buildChatContext(body) {
  const treeItem = resolveTree(body);
  const message = clampText(body.message, MAX.messageChars);
  const selectedName = clampText(body.selected_node || body.selectedNode, 60);
  const node = selectedNodeInfo(treeItem, clampText(body.selected_tree_node_id, 80), selectedName);

  const stored = state.getCode();
  const codeContext = clampText(body.code_context || body.codeContext || '', MAX.codeChars) || stored.text;
  const codeStyle = tree.isPlainObject(body.code_style) ? body.code_style : null;
  const due = state.dueReviews(3);

  // 参考资料：只有"像问题"的消息才去查，避免每句"嗯"都消耗知乎额度
  let references = [];
  let searchQuery = '';
  const wantsKnowledge = !body.image && message.length >= 6 && /[?？吗呢怎么如何为什么]|教程|区别|原理|报错|错误/.test(message);
  if (wantsKnowledge) {
    /* B 方案：用树名当领域词，禁用写死"嵌入式" */
    const treeName = treeItem ? treeItem.name : '';
    const nodeName = node ? node.name : selectedName;
    searchQuery = zhihu.buildSearchQuery([nodeName, treeName, message.replace(/[?？!！。，,]/g, ' ')], 60);
    try {
      const raw = await zhihu.search(searchQuery, 6, '', { background: true });
      references = zhihu.filterRelevant(raw, [treeName, nodeName, message], 0.1);
      if (!references.length) console.log('[chat] 参考资料无高相关结果，已丢弃（query=' + searchQuery + '）');
    } catch (err) {
      console.warn('[chat] 知乎检索失败:', err && err.message);
    }
  }

  /* 树指纹校验：前端传了 tree_id 但当前空间没有它 → 明确报错，绝不悄悄换一棵树 */
  const requestedTreeId = clampText(body.tree_id || body.treeId || '', 80);
  if (requestedTreeId && (!treeItem || treeItem.id !== requestedTreeId)) {
    return {
      error: '当前空间里没有这条学习路线（可能刚切换了路线，或身份/分区不一致），请刷新页面后再试',
      requestedTreeId: requestedTreeId,
      resolvedTreeId: treeItem ? treeItem.id : ''
    };
  }
  const clientNodeCount = Number(body.node_count || body.nodeCount || 0);
  if (clientNodeCount > 0 && treeItem) {
    const serverCount = tree.stats(treeItem.data).total;
    if (serverCount !== clientNodeCount) {
      console.log('[chat] 节点数不一致（前端 ' + clientNodeCount + ' / 服务端 ' + serverCount + '），以服务端为准');
    }
  }
  const outlineText = treeItem ? tree.outline(treeItem.data, MAX.treeContextChars) : '';
  const treeTotal = treeItem ? tree.stats(treeItem.data).total : 0;

  const systemPrompt = prompt.buildChatPrompt({
    activeTree: treeItem ? treeItem.name : '',
    treeContext: outlineText,
    treeTotal: treeTotal,
    treeTruncated: outlineText.indexOf('此处只列') !== -1,
    selectedNode: node ? node.name : selectedName,
    selectedNodeInfo: node,
    codeStyle: codeStyle,
    references: references,
    dueReviews: due,
    codeContext: codeContext
  });

  /* 历史只属于"发起时的那条树"：和当前树不一致就整段丢弃，避免串话题 */
  let history = validateHistory(body.history);
  const historyTreeId = clampText(body.history_tree_id || body.historyTreeId || '', 80);
  if (history.length && historyTreeId && treeItem && historyTreeId !== treeItem.id) {
    console.log('[chat] 历史属于其它路线（' + historyTreeId + ' ≠ ' + treeItem.id + '），已丢弃 ' + history.length + ' 条');
    history = [];
  }

  const messages = [{ role: 'system', content: systemPrompt }]
    .concat(history)
    .concat([{ role: 'user', content: message || '（用户没有输入内容）' }]);

  return { treeItem: treeItem, node: node, message: message, references: references, messages: messages, codeContext: codeContext, due: due };
}

/** 正文里真正标注了 [n] 才追加引用区（避免"参考资料"张冠李戴） */
function appendCitationsIfUsed(text, references) {
  const list = Array.isArray(references) ? references : [];
  if (!list.length || !text) return text;
  const cited = [];
  list.forEach((item, index) => {
    const mark = '[' + (index + 1) + ']';
    if (text.indexOf(mark) !== -1) cited.push({ index: index + 1, item: item });
  });
  if (!cited.length) return text;
  const lines = cited.map((entry) => {
    const title = String(entry.item.title || '').slice(0, 80);
    const url = String(entry.item.url || '');
    return '[' + entry.index + '] ' + title + (url ? ' —— ' + url : '');
  });
  return text + '\n\n参考资料（来自知乎）\n' + lines.join('\n');
}

function finalizeReply(rawText, treeItem) {
  const parsed = tree.parseAndStripCommands(rawText);
  let changes = [];
  let updated = null;

  if (parsed.commands.length) {
    if (!treeItem) {
      changes = ['当前没有选中的学习路线，已忽略节点指令'];
    } else {
      const applied = state.applyCommands(treeItem.id, parsed.commands);
      changes = applied.changes;
      if (applied.changed && applied.tree) {
        updated = applied.tree;
        state.publish('tree_changed', {
          treeId: applied.tree.id,
          name: applied.tree.name,
          changes: applied.changes,
          stats: tree.stats(applied.tree.data)
        });
      }
    }
  }
  return { text: parsed.text, changes: changes, tree: updated };
}

async function chatJson(body) {
  const ctx = await buildChatContext(body);
  if (ctx.error) throw Object.assign(new Error(ctx.error), { status: 409 });
  let result;
  if (body.image && String(body.image).length > 64) {
    result = await llm.visionChat({ message: ctx.message, image: body.image });
  } else {
    result = await llm.textChat({ messages: ctx.messages, temperature: 0.3, demoContext: {
      userMessage: ctx.message,
      activeTree: ctx.treeItem ? ctx.treeItem.name : '',
      selectedNode: ctx.node ? ctx.node.name : '',
      dueReviews: ctx.due
    } });
  }

  const finalized = finalizeReply(result.text || '', ctx.treeItem);
  const reply = appendCitationsIfUsed(finalized.text, ctx.references);

  return {
    reply: reply,
    changes: finalized.changes,
    tree: finalized.tree ? finalized.tree.data : (ctx.treeItem ? ctx.treeItem.data : null),
    treeId: ctx.treeItem ? ctx.treeItem.id : '',
    references: ctx.references,
    demo: !!result.demo,
    error: false
  };
}

async function chatStream(body, sse) {
  const ctx = await buildChatContext(body);
  if (ctx.error) {
    sse.send('error', { message: ctx.error });
    sse.close();
    return;
  }
  sse.send('meta', {
    treeId: ctx.treeItem ? ctx.treeItem.id : '',
    treeName: ctx.treeItem ? ctx.treeItem.name : '',
    selectedNode: ctx.node ? ctx.node.name : '',
    references: ctx.references,
    demo: llm.isDemo(),
    zhihuMock: zhihu.isMock()
  });

  const hold = createTailHold(120, (text) => sse.send('delta', { t: text }));
  let result;
  try {
    if (body.image && String(body.image).length > 64) {
      result = await llm.visionChat({ message: ctx.message, image: body.image });
      hold.push(result.text || '');
    } else {
      result = await llm.streamChat({
        messages: ctx.messages,
        temperature: 0.3,
        onDelta: (chunk) => hold.push(chunk),
        demoContext: {
          userMessage: ctx.message,
          activeTree: ctx.treeItem ? ctx.treeItem.name : '',
          selectedNode: ctx.node ? ctx.node.name : '',
          dueReviews: ctx.due
        }
      });
    }
  } catch (err) {
    sse.send('error', { message: '模型调用失败：' + clampText(err && err.message, 200) });
    sse.close();
    return;
  }

  hold.finish();
  const finalized = finalizeReply(hold.text || result.text || '', ctx.treeItem);
  const reply = appendCitationsIfUsed(finalized.text, ctx.references);

  sse.send('done', {
    reply: reply,
    changes: finalized.changes,
    tree: finalized.tree ? finalized.tree.data : (ctx.treeItem ? ctx.treeItem.data : null),
    treeId: ctx.treeItem ? ctx.treeItem.id : '',
    references: ctx.references,
    demo: !!(result && result.demo)
  });
  sse.close();
}

async function autoCheck(body) {
  const code = clampText(body.code || body.code_context || state.getCode().text, 6000);
  const file = clampText(body.file || state.getCode().file, 120);
  if (!code.trim()) return { reply: '没有收到代码内容，跳过这次巡检。', error: false };

  const result = await llm.textChat({
    messages: [
      { role: 'system', content: prompt.buildAutoCheckPrompt({ code: code, file: file }) },
      { role: 'user', content: '帮我看看这段代码。' }
    ],
    temperature: 0.4,
    demoContext: { userMessage: '保存了代码', activeTree: '', selectedNode: '' }
  });

  const reply = String(result.text || '').trim();
  if (reply) state.publish('system_check', { reply: reply, file: file });
  return { reply: reply, error: false, demo: !!result.demo };
}

async function generateTree(body) {
  const topic = clampText(body.topic, 40).trim();
  if (!topic) return { status: 'error', message: '路线名不能为空', tree: null };

  let context = '';
  try {
    const posts = await zhihu.search(topic + ' 学习路线', 2);
    context = posts.map((item) => item.title).join('；');
  } catch (err) { /* 检索失败不影响生成 */ }

  try {
    const result = await llm.textChat({
      messages: [{ role: 'user', content: prompt.buildTreePrompt({ topic: topic, context: context }) }],
      temperature: 0.2,
      demoContext: { userMessage: topic, activeTree: '', selectedNode: '' }
    });
    const parsed = parseLooseJson(result.text);
    const normalized = tree.normalizeTree({ id: tree.newId('tree_'), name: topic, data: parsed });

    if (!normalized || !normalized.data.children || !normalized.data.children.length) {
      // 演示模式 / 模型没按格式返回：给一条可用的示例路线，保证体验不断
      const created = state.createTree({ name: topic, data: demoTree(topic).data });
      return { status: 'ok', tree: created, demo: true, message: '演示模式：已生成示例路线' };
    }

    const created = state.createTree({ name: normalized.name, data: normalized.data });
    return { status: 'ok', tree: created, demo: !!result.demo };
  } catch (err) {
    console.error('[generate_tree] 失败:', err && err.message);
    return { status: 'error', message: '生成失败：' + clampText(err && err.message, 160), tree: fallbackTree(topic) };
  }
}

/** 演示模式下的示例路线：结构合理，能立刻上图 */
function demoTree(topic) {
  const name = topic || '新方向';
  return {
    id: tree.newId('tree_'),
    name: name,
    data: {
      name: name,
      status: 'learning',
      mastery: 1,
      children: [
        {
          name: '基础入门',
          status: 'learning',
          mastery: 1,
          project: '跑通第一个 Hello World',
          children: [
            { name: '环境搭建', status: 'learning', mastery: 1, project: '装好工具链并编译通过' },
            { name: '最小例程', status: 'locked', mastery: 0, project: '点亮一个 LED / 打印一行日志' }
          ]
        },
        {
          name: '核心能力',
          status: 'locked',
          mastery: 0,
          project: '完成一个可演示的小项目',
          children: [
            { name: '常用外设/API', status: 'locked', mastery: 0, project: '逐个写最小验证例程' },
            { name: '调试与排错', status: 'locked', mastery: 0, project: '能独立定位一次报错' }
          ]
        },
        {
          name: '综合实战',
          status: 'locked',
          mastery: 0,
          project: '做一个能拿出手的完整作品',
          children: [
            { name: '项目拆解', status: 'locked', mastery: 0, project: '画出模块框图' },
            { name: '联调与优化', status: 'locked', mastery: 0, project: '把稳定性问题收尾' }
          ]
        }
      ]
    }
  };
}

function parseLooseJson(text) {
  const raw = String(text || '').trim().replace(/^```[a-zA-Z]*\s*/, '').replace(/```\s*$/, '').trim();
  try {
    return JSON.parse(raw);
  } catch (err) {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try { return JSON.parse(raw.slice(start, end + 1)); } catch (err2) { return null; }
    }
    return null;
  }
}

function fallbackTree(topic) {
  return {
    id: tree.newId('tree_'),
    name: topic || '新路线',
    data: {
      name: topic || '新路线',
      status: 'learning',
      mastery: 1,
      children: [
        { name: '基础概念', status: 'learning', mastery: 1, project: '跑通第一个示例' },
        { name: '动手实践', status: 'locked', mastery: 0, project: '完成一个小项目' }
      ]
    }
  };
}

/* ------------------------------------------------------------------ *
 * 代码审查：给 VS Code 插件生成可显示为波浪线的结构化问题
 * ------------------------------------------------------------------ */

/** 演示模式下的启发式审查：不调用模型，也能给出真正跟代码相关的问题 */
function heuristicFindings(code) {
  const lines = String(code).split('\n');
  const items = [];
  const push = (line, severity, message, hint) => items.push({ line: line, severity: severity, message: message, hint: hint });

  function braceRange(from) {
    let depth = 0;
    let started = false;
    for (let i = from; i < lines.length; i += 1) {
      const text = lines[i];
      for (let j = 0; j < text.length; j += 1) {
        const ch = text.charAt(j);
        if (ch === '{') { depth += 1; started = true; }
        else if (ch === '}') {
          depth -= 1;
          if (started && depth === 0) return [from, i];
        }
      }
    }
    return [from, lines.length - 1];
  }

  const isrIndex = lines.findIndex((line) => /_IRQHandler\s*\(/.test(line));
  if (isrIndex >= 0 && !/NVIC/i.test(code)) {
    push(isrIndex + 1, 'warning', '定义了中断服务函数，但没看到 NVIC 使能/优先级配置', '调用 HAL_NVIC_SetPriority + HAL_NVIC_EnableIRQ，否则中断不会触发');
  }

  if (isrIndex >= 0) {
    const range = braceRange(isrIndex);
    for (let i = range[0]; i <= range[1]; i += 1) {
      if (/HAL_Delay\s*\(/.test(lines[i])) {
        push(i + 1, 'error', '中断服务函数里调用 HAL_Delay 会阻塞整个中断', '改成置标志位，在主循环里延时处理');
        break;
      }
    }
  }

  const whileIndex = lines.findIndex((line) => /while\s*\(\s*(1|true)\s*\)/.test(line));
  if (whileIndex >= 0 && !/\bvolatile\b/.test(code)) {
    const range = braceRange(whileIndex);
    const body = lines.slice(range[0], range[1] + 1).join('\n');
    if (/if\s*\(\s*[A-Za-z_]\w*\s*\)/.test(body)) {
      push(whileIndex + 1, 'warning', '主循环里用普通变量做标志位，可能被编译器优化掉', '把标志位声明成 volatile，或在中断里配合 __SEV/内存屏障');
    }
  }

  lines.forEach((line, index) => {
    const match = line.match(/if\s*\(\s*[A-Za-z_]\w*\s*=\s*[^=]/);
    if (match) push(index + 1, 'error', 'if 条件里是赋值（=）而不是比较（==）', '确认是否想写 ==；这里几乎一定不是本意');
  });

  if (/printf\s*\(/.test(code) && !/#include\s*<\s*stdio\.h\s*>/.test(code)) {
    const index = lines.findIndex((line) => /printf\s*\(/.test(line));
    push(index + 1, 'warning', '用了 printf 但没有包含 <stdio.h>', '加上 #include <stdio.h>，嵌入式里还需要重定向 _write');
  }

  const opens = (code.match(/\{/g) || []).length;
  const closes = (code.match(/\}/g) || []).length;
  if (opens !== closes) {
    const diff = opens - closes;
    push(lines.length, 'error', '花括号不匹配（' + (diff > 0 ? '多 ' + diff + ' 个 {' : '少 ' + (-diff) + ' 个 }') + '）', '检查函数结尾是否漏了 }');
  }

  const weight = { error: 0, warning: 1, info: 2 };
  return items
    .sort((a, b) => (weight[a.severity] - weight[b.severity]) || (a.line - b.line))
    .slice(0, 3)
    .map((item) => ({
      line: Math.max(1, Math.min(item.line || 1, lines.length)),
      severity: item.severity,
      message: item.message,
      hint: item.hint || ''
    }));
}

function normalizeReviewItems(rawItems, totalLines) {
  const list = Array.isArray(rawItems) ? rawItems : [];
  return list
    .filter((item) => item && typeof item.message === 'string' && item.message.trim())
    .slice(0, 5)
    .map((item) => {
      const severity = ['error', 'warning', 'info'].indexOf(item.severity) !== -1 ? item.severity : 'warning';
      let line = Number(item.line);
      if (!Number.isFinite(line)) line = 1;
      line = Math.max(1, Math.min(Math.round(line), Math.max(1, totalLines)));
      return { line: line, severity: severity, message: item.message.trim().slice(0, 200), hint: typeof item.hint === 'string' ? item.hint.slice(0, 200) : '' };
    });
}

async function reviewCode(body) {
  const code = clampText(body.code, 20000);
  const file = clampText(body.file || 'untitled', 200);
  const language = clampText(body.language || 'c', 20);
  const totalLines = code.split('\n').length;
  if (!code.trim()) return { items: [], demo: llm.isDemo() };

  if (llm.isDemo()) return { items: heuristicFindings(code), demo: true };

  try {
    const result = await llm.textChat({
      messages: [{ role: 'user', content: prompt.buildReviewPrompt({ code: code, file: file, language: language }) }],
      temperature: 0.1
    });
    const parsed = parseLooseJson(result.text);
    let items = normalizeReviewItems(parsed && parsed.items, totalLines);
    if (!items.length) items = heuristicFindings(code);
    return { items: items, demo: !!result.demo };
  } catch (err) {
    console.warn('[review] 模型失败，退回启发式审查:', err && err.message);
    return { items: heuristicFindings(code), demo: true, error: clampText(err && err.message, 120) };
  }
}

/* ------------------------------------------------------------------ *
 * 路由
 * ------------------------------------------------------------------ */

function legacyProgressMap() {
  const active = state.getActiveTree();
  const map = {};
  if (active) tree.walk(active.data, (node) => { map[node.name] = node.status; });
  return map;
}

async function route(req, res) {
  util.applyCors(res);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;

  /* 每个请求先确定租户，后续所有 state.xxx 都读写这个租户的分区 */
  const tenant = resolveTenant(req, url);
  state.use(tenant.id);
  if (tenant.reason === 'anon-new' && req.method === 'GET') {
    const uuid = tenant.id.slice('anon:'.length);
    res.setHeader('Set-Cookie', 'lks_anon=' + uuid + '; Path=/; Max-Age=31536000; SameSite=Lax');
  }

  try {
    /* ---------------- 身份 ---------------- */
    if (req.method === 'GET' && pathname === '/api/tenant') {
      util.sendJson(res, 200, {
        tenant: tenant.id,
        reason: tenant.reason,
        shared: tenant.id === 'shared',
        loggedIn: tenant.reason === 'session',
        trees: state.listTrees().length,
        usage: state.usageSnapshot(),
        limits: config.rateLimit
      });
      return;
    }

    /* ---------------- 健康 / 额度 ---------------- */
    if (req.method === 'GET' && pathname === '/health') {
      const active = state.getActiveTree();
      util.sendJson(res, 200, {
        status: 'ok',
        version: state.STATE_VERSION,
        demo: llm.isDemo(),
        zhihu: { provider: config.zhihu.provider, mock: zhihu.isMock() },
        oauth: { configured: oauth.isConfigured(), mock: oauth.isMock() },
        activeTree: active ? { id: active.id, name: active.name } : null,
        trees: state.listTrees().length,
        tenant: { id: tenant.id, reason: tenant.reason },
        uptime: process.uptime()
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/routes') {
      util.sendJson(res, 200, {
        routes: ROUTE_LIST,
        total: ROUTE_LIST.length,
        hasZhihuHot: ROUTE_LIST.indexOf('GET /zhihu/hot') !== -1,
        demo: llm.isDemo(),
        zhihu: config.zhihu.provider,
        oauth: oauth.isMock() ? 'mock' : 'http'
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/quota') {
      util.sendJson(res, 200, zhihu.quota());
      return;
    }

    /* ---------------- 技能树 ---------------- */
    if (req.method === 'GET' && pathname === '/trees') {
      const active = state.getActiveTree();
      util.sendJson(res, 200, {
        trees: state.listTrees(),
        activeTreeId: active ? active.id : '',
        active: active ? { id: active.id, name: active.name, data: active.data, stats: tree.stats(active.data) } : null
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/trees') {
      const body = await util.readJsonBody(req, MAX.bodyBytes);
      const created = state.createTree({ name: body.name, data: body.data });
      if (!created) {
        util.sendJson(res, 400, { error: '路线结构不合法' });
        return;
      }
      state.publish('trees_changed', { action: 'create', treeId: created.id, name: created.name });
      util.sendJson(res, 200, { tree: created, activeTreeId: created.id });
      return;
    }

    const treeMatch = pathname.match(/^\/trees\/([^/]+)(\/[a-z_]+)?$/);
    if (treeMatch) {
      const treeId = decodeURIComponent(treeMatch[1]);
      const action = treeMatch[2] || '';
      const item = state.getTree(treeId);
      if (!item) {
        util.sendJson(res, 404, { error: '路线不存在' });
        return;
      }

      if (req.method === 'GET' && !action) {
        util.sendJson(res, 200, { tree: item, stats: tree.stats(item.data) });
        return;
      }

      if (req.method === 'PATCH' && !action) {
        const body = await util.readJsonBody(req, MAX.bodyBytes);
        if (body.name) state.renameTree(treeId, body.name);
        if (body.data) state.replaceTreeData(treeId, body.data);
        state.publish('trees_changed', { action: 'update', treeId: treeId });
        util.sendJson(res, 200, { tree: state.getTree(treeId) });
        return;
      }

      if (req.method === 'DELETE' && !action) {
        state.deleteTree(treeId);
        const active = state.getActiveTree();
        state.publish('trees_changed', { action: 'delete', treeId: treeId });
        util.sendJson(res, 200, { ok: true, trees: state.listTrees(), activeTreeId: active ? active.id : '' });
        return;
      }

      if (req.method === 'POST' && action === '/active') {
        state.setActiveTree(treeId);
        util.sendJson(res, 200, { ok: true, activeTreeId: treeId });
        return;
      }

      if (req.method === 'POST' && action === '/progress') {
        const body = await util.readJsonBody(req, 4096);
        const node = state.setNodeProgress(treeId, body.nodeId, body);
        if (!node) {
          util.sendJson(res, 404, { error: '节点不存在' });
          return;
        }
        util.sendJson(res, 200, { node: node, stats: tree.stats(item.data) });
        return;
      }

      if (req.method === 'POST' && action === '/answers') {
      if (rateLimited(res, req, 'search')) return;
        const body = await util.readJsonBody(req, 4096);
        const target = tree.findById(item.data, body.nodeId);
        if (!target) {
          util.sendJson(res, 404, { error: '节点不存在' });
          return;
        }
        const answers = await zhihu.answersForNode(target.name, item.name);
        const node = state.addAnswers(treeId, body.nodeId, answers);
        util.sendJson(res, 200, { node: node, answers: answers, mock: zhihu.isMock() });
        return;
      }
    }

    /* ---------------- 对话 ---------------- */
    if (req.method === 'POST' && (pathname === '/chat' || pathname === '/chat/stream')) {
      if (rateLimited(res, req, 'chat')) return;
      const body = await util.readJsonBody(req, MAX.bodyBytes);
      const wantsStream = pathname === '/chat/stream' || String(req.headers.accept || '').includes('text/event-stream');

      if (wantsStream) {
        const sse = util.openSSE(req, res);
        await chatStream(body, sse);
        return;
      }
      const payload = await chatJson(body);
      util.sendJson(res, 200, payload);
      return;
    }

    /* ---------------- 自动巡检（插件保存代码时调用） ---------------- */
    if (req.method === 'POST' && pathname === '/chat/auto') {
      if (rateLimited(res, req, 'review')) return;
      const body = await util.readJsonBody(req, MAX.bodyBytes);
      util.sendJson(res, 200, await autoCheck(body));
      return;
    }

    /* ---------------- 代码审查（IDE 波浪线） ---------------- */
    if (req.method === 'POST' && pathname === '/review') {
      if (rateLimited(res, req, 'review')) return;
      const body = await util.readJsonBody(req, MAX.bodyBytes);
      util.sendJson(res, 200, await reviewCode(body));
      return;
    }

    /* ---------------- 代码上下文（只存不发事件，避免刷爆队列） ---------------- */
    if (req.method === 'POST' && pathname === '/update_code') {
      const body = await util.readJsonBody(req, MAX.bodyBytes);
      const result = state.setCode(body.code, body.file);
      util.sendJson(res, 200, { status: 'ok', changed: result.changed });
      return;
    }

    if (req.method === 'GET' && pathname === '/code') {
      const code = state.getCode();
      util.sendJson(res, 200, { code: code.text, file: code.file, updatedAt: code.updatedAt });
      return;
    }

    /* ---------------- 复习 ---------------- */
    if (req.method === 'GET' && pathname === '/reviews') {
      util.sendJson(res, 200, { due: state.dueReviews(10), now: Date.now() });
      return;
    }

    /* ---------------- 事件（SSE 为主，轮询为兼容） ---------------- */
    if (req.method === 'GET' && pathname === '/events') {
      const sse = util.openSSE(req, res);
      sse.send('hello', { server: 'liukanshan', time: Date.now(), demo: llm.isDemo() });
      const unsubscribe = state.subscribe((event) => sse.send(event.type, event));
      req.on('close', unsubscribe);
      return;
    }

    if (req.method === 'GET' && pathname === '/get_event') {
      util.sendJson(res, 200, state.pollEvent());
      return;
    }

    /* ---------------- 旧接口兼容 ---------------- */
    if (req.method === 'POST' && pathname === '/search') {
      if (rateLimited(res, req, 'search')) return;
      const body = await util.readJsonBody(req, 4096);
      const meta = {};
      const results = await zhihu.search(clampText(body.query, 80), Number(body.count) || 3, body.sortBy, meta);
      if (results.length) state.publish('search_result', results[0]);
      util.sendJson(res, 200, {
        results: results,
        mock: zhihu.isMock(),
        fromCache: !!meta.fromCache,
        cooldown: !!meta.cooldown
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/update_progress') {
      const body = await util.readJsonBody(req, 4096);
      const active = state.getActiveTree();
      const node = active ? tree.findByName(active.data, body.node_name) : null;
      if (!active || !node) {
        util.sendJson(res, 404, { error: '节点不存在' });
        return;
      }
      const updated = state.setNodeProgress(active.id, node.id, { status: body.status });
      util.sendJson(res, 200, { status: 'ok', node: updated });
      return;
    }

    if (req.method === 'GET' && pathname === '/get_progress') {
      util.sendJson(res, 200, legacyProgressMap());
      return;
    }

    /* ---------------- 生成路线 ---------------- */
    if (req.method === 'POST' && pathname === '/generate_tree') {
      if (rateLimited(res, req, 'tree')) return;
      const body = await util.readJsonBody(req, 4096);
      util.sendJson(res, 200, await generateTree(body));
      return;
    }

    /* ---------------- 知乎直答（可选，独立接口） ---------------- */
    if (req.method === 'POST' && pathname === '/zhihu/answer') {
      if (rateLimited(res, req, 'answer')) return;
      const body = await util.readJsonBody(req, 4096);
      const sse = util.openSSE(req, res);
      try {
        const result = await zhihu.directAnswer(clampText(body.question, 200), (text) => sse.send('delta', { t: text }), { model: body.model });
        sse.send('done', result);
      } catch (err) {
        sse.send('error', { message: clampText(err && err.message, 200) });
      }
      sse.close();
      return;
    }

    /* ---------------- 知乎热榜 ---------------- */
    if (req.method === 'GET' && pathname === '/zhihu/hot') {
      if (rateLimited(res, req, 'hot')) return;
      const limit = Number(url.searchParams.get('limit') || 10);
      try {
        const items = await zhihu.hotTopics(limit);
        util.sendJson(res, 200, { items: items, mock: zhihu.isMock(), date: new Date().toISOString().slice(0, 10) });
      } catch (err) {
        util.sendJson(res, 502, { error: clampText(err && err.message, 160) });
      }
      return;
    }

    /* ---------------- OAuth：知乎账号登录 ---------------- */
    if (req.method === 'GET' && pathname === '/api/oauth/status') {
      util.sendJson(res, 200, Object.assign({}, oauth.status(), {
        redirectUri: config.zhihu.oauthRedirectUri || null,
        effectiveRedirect: buildRedirectUri(req, url)
      }));
      return;
    }

    if (req.method === 'GET' && pathname === '/oauth/start') {
      const device = url.searchParams.get('device') || '';
      const redirectUri = buildRedirectUri(req, url);
      if (oauth.isMock()) {
        const session = oauth.mockLogin(device);
        /* 登录认领：把匿名空间的进度并进账号 */
        try {
          const anonId = readCookie(req, 'lks_anon');
          if (anonId) {
            const summary = state.claim('anon:' + anonId, 'user:' + session.profile.id);
            console.log('[tenant] 认领匿名进度:', JSON.stringify(summary));
          }
        } catch (claimErr) {
          console.warn('[tenant] 认领失败:', claimErr && claimErr.message);
        }
        res.writeHead(302, { Location: withSid(loginOkPath(), session.sid), 'Set-Cookie': [oauth.cookieHeader(session.sid), 'lks_anon=; Path=/; Max-Age=0; SameSite=Lax'].join(', ') });
        res.end();
        return;
      }
      const stateValue = oauth.beginFlow(redirectUri, device);
      res.writeHead(302, { Location: oauth.authorizeUrl(redirectUri, stateValue) });
      res.end();
      return;
    }

    // 官方黑客松 Skill 约定用 /auth/callback；两个路径都接受，避免与平台登记值不一致。
    // 另外：平台可能把回调登记成首页/任意路径，只要带 code+state 回来也在这里完成登录。
    const inboundCode = url.searchParams.get('authorization_code') || url.searchParams.get('code') || '';
    const inboundState = url.searchParams.get('state') || '';
    const looksLikeCallback = (inboundCode && inboundState)
      && (pathname === '/' || pathname === '/index.html' || pathname === '/auth/callback' || pathname === '/oauth/callback');
    if (req.method === 'GET' && (pathname === '/oauth/callback' || pathname === '/auth/callback' || looksLikeCallback)) {
      // 官方文档：回调携带的是 authorization_code；同时兼容 code
      const code = url.searchParams.get('authorization_code') || url.searchParams.get('code') || '';
      const stateValue = url.searchParams.get('state') || '';
      if (oauth.isMock()) {
        const session = oauth.mockLogin('');
        res.writeHead(302, { Location: withSid(loginOkPath(), session.sid), 'Set-Cookie': oauth.cookieHeader(session.sid) });
        res.end();
        return;
      }
      if (!code) {
        util.sendText(res, 400, '缺少 code，请重新登录');
        return;
      }
      const entry = oauth.consumeFlow(stateValue);
      if (!entry) {
        util.sendText(res, 400, 'state 校验失败（可能已过期），请重新登录');
        return;
      }
      try {
        const tokenData = await oauth.exchangeToken(code, entry.redirectUri);
        const accessToken = tokenData.access_token || tokenData.accessToken || (tokenData.data && tokenData.data.access_token) || '';
        const profile = await oauth.fetchProfile(accessToken);
        const session = oauth.createSession(profile, accessToken);
        if (entry.device) oauth.authorizeDevice(entry.device, session.sid);
        /* 登录认领：把匿名空间的进度并进账号 */
        try {
          const anonId = readCookie(req, 'lks_anon');
          if (anonId) {
            const summary = state.claim('anon:' + anonId, 'user:' + session.profile.id);
            console.log('[tenant] 认领匿名进度:', JSON.stringify(summary));
          }
        } catch (claimErr) {
          console.warn('[tenant] 认领失败:', claimErr && claimErr.message);
        }
        res.writeHead(302, { Location: withSid(loginOkPath(), session.sid), 'Set-Cookie': [oauth.cookieHeader(session.sid), 'lks_anon=; Path=/; Max-Age=0; SameSite=Lax'].join(', ') });
        res.end();
      } catch (err) {
        noteOAuthError(err && err.message);
        const back = loginOkPath().replace('login=ok', 'login=fail');
        res.writeHead(302, { Location: back, 'Set-Cookie': 'lks_anon=; Path=/; Max-Age=0; SameSite=Lax' });
        res.end();
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/login/device') {
      const device = oauth.createDevice();
      util.sendJson(res, 200, {
        code: device.code,
        url: originOf(req) + '/oauth/start?device=' + encodeURIComponent(device.code),
        expiresIn: 600
      });
      return;
    }

    const deviceMatch = pathname.match(/^\/api\/login\/device\/([^/]+)$/);
    if (req.method === 'GET' && deviceMatch) {
      util.sendJson(res, 200, oauth.pollDevice(decodeURIComponent(deviceMatch[1])));
      return;
    }

    if (req.method === 'GET' && pathname === '/api/me') {
      const session = oauth.sessionFromRequest(req);
      if (!session) {
        util.sendJson(res, 401, { error: '未登录' });
        return;
      }
      util.sendJson(res, 200, { loggedIn: true, user: session.profile, mock: oauth.isMock() || !!session.demo, demo: !!session.demo });
      return;
    }

    /* 演示账号：不依赖真实 OAuth，任何模式下都能给"我的"页填充示例数据 */
    if (req.method === 'POST' && pathname === '/api/login/demo') {
      const session = oauth.mockLogin('');
      res.setHeader('Set-Cookie', oauth.cookieHeader(session.sid));
      util.sendJson(res, 200, { ok: true, user: session.profile, mock: true, demo: true });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/logout') {
      const session = oauth.sessionFromRequest(req);
      if (session) oauth.destroySession(session.sid);
      res.setHeader('Set-Cookie', oauth.clearCookieHeader());
      util.sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/oauth/last-error') {
      util.sendJson(res, 200, { error: lastOAuthError });
      return;
    }

    /* 诊断：登录后逐个试资料与三个列表，把失败原因原样带出来 */
    if (req.method === 'GET' && pathname === '/api/me/health') {
      const session = oauth.sessionFromRequest(req);
      if (!session) {
        util.sendJson(res, 401, { loggedIn: false, error: '未登录（没有会话）' });
        return;
      }
      const result = {
        loggedIn: true,
        demo: !!session.demo,
        provider: oauth.isMock() ? 'mock' : 'http',
        tokenKind: session.token === 'mock-token' ? 'mock' : 'oauth',
        profile: session.profile || null,
        lists: {}
      };
      for (const kind of ['following', 'creations', 'favorites']) {
        try {
          const data = await oauth.fetchList(kind, session.token, 0, 2, { shape: true });
          result.lists[kind] = { ok: true, count: (data.items || []).length, mock: !!data.mock, shape: data.shape || null };
        } catch (err) {
          result.lists[kind] = { ok: false, error: clampText(err && err.message, 200), shape: (err && err.shape) || null };
        }
      }
      util.sendJson(res, 200, result);
      return;
    }

    const listMatch = pathname.match(/^\/api\/me\/(following|creations|favorites)$/);
    if (req.method === 'GET' && listMatch) {
      const session = oauth.sessionFromRequest(req);
      if (!session) {
        util.sendJson(res, 401, { error: '未登录' });
        return;
      }
      const offset = Number(url.searchParams.get('offset') || 0);
      const limit = Number(url.searchParams.get('limit') || 5);
      try {
        util.sendJson(res, 200, await oauth.fetchList(listMatch[1], session.token, offset, limit));
      } catch (err) {
        util.sendJson(res, 502, { error: clampText(err && err.message, 160) });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/me/import-favorites') {
      const session = oauth.sessionFromRequest(req);
      if (!session) {
        util.sendJson(res, 401, { error: '未登录' });
        return;
      }
      try {
        let favorites = [];
        if (oauth.isMock()) {
          favorites = oauth.MOCK_FAVORITES;
        } else {
          const listed = await oauth.fetchList('favorites', session.token, 0, 20);
          favorites = listed.items.map((item) => ({ title: item.title || item.name, url: item.url, excerpt: item.excerpt }));
        }
        util.sendJson(res, 200, oauth.buildProposals(favorites));
      } catch (err) {
        util.sendJson(res, 502, { error: clampText(err && err.message, 160) });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/me/import-favorites/apply') {
      const session = oauth.sessionFromRequest(req);
      if (!session) {
        util.sendJson(res, 401, { error: '未登录' });
        return;
      }
      const body = await util.readJsonBody(req, MAX.bodyBytes);
      const current = state.getActiveTree();
      const treeId = body.treeId || (current ? current.id : '');
      const result = oauth.applyProposals(treeId, body.proposals);
      util.sendJson(res, 200, Object.assign({ ok: true, treeId: treeId }, result));
      return;
    }

    /* ---------------- 静态资源 ---------------- */
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (pathname === '/' || pathname === '/index.html') {
        if (util.serveStatic(config.root, 'index.html', res)) return;
      }
      if (util.serveStatic(config.root, pathname, res)) return;
      util.sendText(res, 404, 'Not Found');
      return;
    }

    util.sendJson(res, 405, { error: '不支持的方法' });
  } catch (err) {
    if (err && err.code === 'TREE_LIMIT') {
      util.sendJson(res, 400, { error: clampText(err.message, 200), code: 'TREE_LIMIT' });
      return;
    }
    const status = err && err.status ? err.status : 500;
    if (status >= 500) console.error('[server] 未处理的错误:', err && err.stack);
    util.sendJson(res, status, { error: clampText(err && err.message, 300) });
  }
}

function createServer() {
  return http.createServer((req, res) => {
    route(req, res).catch((err) => {
      console.error('[server] 路由异常:', err && err.stack);
      try { util.sendJson(res, 500, { error: '服务内部错误' }); } catch (e) { /* 已发送 */ }
    });
  });
}

function start() {
  state.init();
  const server = createServer();
  server.listen(config.port, config.host, () => {
    console.log('刘看山后端已启动：http://' + config.host + ':' + config.port);
    console.log('  演示模式（未配置 DEEPSEEK_KEY）:', llm.isDemo() ? '是' : '否');
    console.log('  知乎能力 provider:', config.zhihu.provider);
    console.log('  路由 ' + ROUTE_LIST.length + ' 条（含 /zhihu/hot: ' + (ROUTE_LIST.indexOf('GET /zhihu/hot') !== -1) + '）');
    console.log('  自检：curl http://' + config.host + ':' + config.port + '/routes');
  });
  return server;
}

if (require.main === module) {
  start();
}

module.exports = {
  createServer,
  start,
  route,
  chatJson,
  chatStream,
  autoCheck,
  generateTree,
  reviewCode,
  heuristicFindings,
  buildChatContext,
  finalizeReply,
  resolveTree,
  validateHistory,
  ROUTE_LIST
};
