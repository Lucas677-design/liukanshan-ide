'use strict';

/**
 * 状态主链：学习树 / 进度 / 代码上下文 / 额度 全部落在 data/state.json。
 * 桌面端、Web 端、VS Code 插件都通过 HTTP 读写这里，保证"三端同源"。
 */

const fs = require('fs');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');
const config = require('./config');
const tree = require('./tree');

const STATE_VERSION = 2;

const DEFAULT_TREES = [{
  id: 'tree_stm32',
  name: '嵌入式进阶之路',
  data: {
    name: '嵌入式进阶之路',
    status: 'learning',
    mastery: 1,
    children: [
      {
        name: 'C语言基石',
        status: 'completed',
        mastery: 3,
        children: [{ name: '基础语法', status: 'completed', mastery: 3 }]
      },
      {
        name: 'STM32 外设',
        status: 'learning',
        mastery: 1,
        children: [
          { name: 'GPIO 输入输出', status: 'completed', mastery: 3, project: '点亮 LED 并做按键消抖' },
          { name: '外部中断 (EXTI)', status: 'learning', mastery: 1, project: '按键中断控制流水灯' }
        ]
      }
    ]
  }
}];

let stateProxy = null;
let state = null;
let saveTimer = null;

/* ---------------- 事件总线（给前端 SSE / 兼容轮询） ---------------- */

const listeners = new Set();
const eventBuffer = [];

function publish(type, data) {
  const event = { type: type, data: data, at: Date.now(), tenant: currentTenantId() };
  eventBuffer.push(event);
  while (eventBuffer.length > config.limits.events) eventBuffer.shift();
  listeners.forEach((item) => {
    if (item.tenant !== '*' && item.tenant !== event.tenant) return;   // 租户隔离
    try { item.listener(event); } catch (err) { /* 单个订阅者出错不影响其它人 */ }
  });
  return event;
}

function subscribe(listener) {
  const item = { listener: listener, tenant: currentTenantId() };
  listeners.add(item);
  return () => listeners.delete(item);
}

function pollEvent() {
  if (eventBuffer.length) return eventBuffer.shift();
  return { type: 'none' };
}

function clearEvents() {
  eventBuffer.length = 0;
}

/* ---------------- 持久化 ---------------- */

function freshState() {
  return {
    version: STATE_VERSION,
    activeTreeId: DEFAULT_TREES[0].id,
    trees: DEFAULT_TREES.map((item) => tree.normalizeTree(item)).filter(Boolean),
    code: { text: '', file: '', updatedAt: 0 },
    quota: { date: '', counts: {} },
    createdAt: Date.now(),
    updatedAt: Date.now()
  };
}

function normalizeState(raw) {
  const base = freshState();
  if (!tree.isPlainObject(raw)) return base;

  const list = Array.isArray(raw.trees) ? raw.trees.map((item) => tree.normalizeTree(item)).filter(Boolean) : [];
  base.trees = list.length ? list : base.trees;

  const ids = base.trees.map((item) => item.id);
  base.activeTreeId = ids.indexOf(raw.activeTreeId) !== -1 ? raw.activeTreeId : ids[0];

  if (tree.isPlainObject(raw.code) && typeof raw.code.text === 'string') {
    base.code = {
      text: raw.code.text,
      file: typeof raw.code.file === 'string' ? raw.code.file : '',
      updatedAt: Number(raw.code.updatedAt) || 0
    };
  }
  if (tree.isPlainObject(raw.quota)) {
    base.quota = {
      date: typeof raw.quota.date === 'string' ? raw.quota.date : '',
      counts: tree.isPlainObject(raw.quota.counts) ? raw.quota.counts : {}
    };
  }
  return base;
}

/* ---------------- 多租户存储 ---------------- */

const storage = new AsyncLocalStorage();
const tenants = new Map();
let fallbackEntry = null;
let dataDir = config.dataDir;

/** 租户目录名只保留安全字符 */
function safeTenant(id) {
  return String(id || 'shared').replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 72) || 'shared';
}

function tenantFilePath(id) {
  return path.join(dataDir, 'users', safeTenant(id), 'state.json');
}

function writeTenant(entry) {
  if (!entry || !entry.state) return;
  entry.state.updatedAt = Date.now();
  try {
    fs.mkdirSync(path.dirname(entry.file), { recursive: true });
    const tmp = entry.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(entry.state, null, 1), 'utf8');
    fs.renameSync(tmp, entry.file);
  } catch (err) {
    console.error('[state] 保存失败(' + entry.id + '):', err && err.message);
  }
}

/** 取租户（不存在则从磁盘加载，再不存在就建默认状态） */
function loadTenant(id) {
  const key = safeTenant(id);
  const hit = tenants.get(key);
  if (hit) return hit;

  const file = tenantFilePath(key);
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      try { fs.writeFileSync(file + '.broken-' + Date.now(), JSON.stringify(err.message)); } catch (e) { /* 忽略 */ }
    }
  }
  const entry = { id: key, file: file, state: normalizeState(raw), lastAccess: Date.now() };
  tenants.set(key, entry);
  if (!raw) writeTenant(entry);
  evictTenants();
  return entry;
}

/** 内存里最多缓存 config.tenants.memoryMax 个租户；超出按最久未访问淘汰（先落盘） */
function evictTenants() {
  const max = Math.max(8, Number(config.tenants && config.tenants.memoryMax) || 200);
  if (tenants.size <= max) return;
  const list = [];
  tenants.forEach((entry, key) => {
    if (entry === fallbackEntry) return;      // 体验号常驻
    list.push({ key: key, entry: entry });
  });
  list.sort((a, b) => (a.entry.lastAccess || 0) - (b.entry.lastAccess || 0));
  const drop = tenants.size - max;
  for (let i = 0; i < drop && i < list.length; i += 1) {
    writeTenant(list[i].entry);
    tenants.delete(list[i].key);
  }
}

function currentEntry() {
  const bound = storage.getStore();
  if (bound) {
    bound.lastAccess = Date.now();
    return bound;
  }
  if (!fallbackEntry) fallbackEntry = loadTenant('shared');
  return fallbackEntry;
}

function currentTenantId() {
  const entry = currentEntry();
  return entry ? entry.id : 'shared';
}

/** 在当前请求上下文里绑定租户（对后续 await 同样生效） */
function use(tenantId) {
  const entry = loadTenant(tenantId);
  storage.enterWith(entry);
  return entry;
}

function init(options) {
  const opts = options || {};
  dataDir = opts.dataDir || config.dataDir;
  try { fs.mkdirSync(path.join(dataDir, 'users'), { recursive: true }); } catch (err) { /* 已存在 */ }

  /* 迁移：老的单文件状态 → users/shared/（即"体验号"分区） */
  const legacy = path.join(dataDir, 'state.json');
  const sharedFile = tenantFilePath('shared');
  try {
    if (fs.existsSync(legacy) && !fs.existsSync(sharedFile)) {
      fs.mkdirSync(path.dirname(sharedFile), { recursive: true });
      fs.renameSync(legacy, sharedFile);
      console.log('[state] 已迁移旧状态 → users/shared/state.json（体验号）');
    }
  } catch (err) {
    console.warn('[state] 迁移失败，继续使用新分区:', err && err.message);
  }

  fallbackEntry = loadTenant('shared');
  return fallbackEntry.state;
}

function saveNow() {
  writeTenant(currentEntry());
}

function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveNow();
  }, 50);
  if (saveTimer.unref) saveTimer.unref();
}

/** 所有 state.xxx 访问自动落到"当前请求的租户"，调用点无需改动 */
stateProxy = new Proxy({}, {
  get: function (_target, prop) {
    if (prop === '__tenant') return currentTenantId();
    const live = currentEntry().state;
    const value = live[prop];
    return typeof value === 'function' ? value.bind(live) : value;
  },
  set: function (_target, prop, value) {
    currentEntry().state[prop] = value;
    return true;
  },
  has: function (_target, prop) {
    return prop in currentEntry().state;
  }
});
state = stateProxy;

function ensure() {
  if (!state) init();
  return state;
}

/* ---------------- 树 ---------------- */

function listTrees() {
  return ensure().trees.map((item) => ({ id: item.id, name: item.name, stats: tree.stats(item.data) }));
}

function getTree(id) {
  const current = ensure();
  return current.trees.find((item) => item.id === id) || null;
}

function getActiveTree() {
  const current = ensure();
  return current.trees.find((item) => item.id === current.activeTreeId) || current.trees[0] || null;
}

function setActiveTree(id) {
  const current = ensure();
  if (!current.trees.some((item) => item.id === id)) return false;
  current.activeTreeId = id;
  save();
  return true;
}

function createTree(payload) {
  const current = ensure();
  const data = tree.normalizeNode((payload && payload.data) || { name: (payload && payload.name) || '新路线' }, 0);
  if (!data) return null;
  const item = {
    id: tree.newId('tree_'),
    name: ((payload && payload.name) || data.name || '新路线').trim().slice(0, 40),
    data: data
  };
  const maxTrees = Math.max(2, Number(config.tenants && config.tenants.maxTrees) || 24);
  if (current.trees.length >= maxTrees) {
    const error = new Error('这个空间最多保存 ' + maxTrees + ' 条学习路线，请先删掉一些');
    error.code = 'TREE_LIMIT';
    throw error;
  }
  current.trees.push(item);
  current.activeTreeId = item.id;
  save();
  return item;
}

function renameTree(id, name) {
  const item = getTree(id);
  if (!item || !name || !String(name).trim()) return false;
  item.name = String(name).trim().slice(0, 40);
  save();
  return true;
}

function deleteTree(id) {
  const current = ensure();
  const before = current.trees.length;
  current.trees = current.trees.filter((item) => item.id !== id);
  if (current.trees.length === before) return false;
  if (current.activeTreeId === id) current.activeTreeId = current.trees.length ? current.trees[0].id : '';
  save();
  return true;
}

function replaceTreeData(id, data) {
  const item = getTree(id);
  if (!item) return null;
  const normalized = tree.normalizeNode(data, 0);
  if (!normalized) return null;
  item.data = normalized;
  save();
  return item;
}

/** 执行 AI 指令：返回变更文案 + 最新树 */
function applyCommands(treeId, commands) {
  const item = getTree(treeId);
  if (!item) return { changes: ['当前没有选中的学习路线，忽略节点指令'], tree: null, changed: false };
  const result = tree.applyCommands(item.data, commands);
  if (result.changed) save();
  return { changes: result.changes, tree: item, changed: result.changed };
}

function setNodeProgress(treeId, nodeId, payload) {
  const item = getTree(treeId);
  if (!item) return null;
  const node = tree.findById(item.data, nodeId);
  if (!node) return null;

  const now = Date.now();
  if (payload && payload.mastery != null) tree.setMastery(node, payload.mastery, now);
  else if (payload && payload.status) tree.setStatus(node, payload.status, now);
  save();

  // 进度变化也推一个事件，Web/桌面/插件都能感知
  publish('progress', { treeId: item.id, nodeId: node.id, name: node.name, status: node.status, mastery: node.mastery });
  return node;
}

function addAnswers(treeId, nodeId, answers) {
  const item = getTree(treeId);
  if (!item) return null;
  const node = tree.findById(item.data, nodeId);
  if (!node) return null;
  const list = Array.isArray(answers) ? answers : [];
  const cleaned = list
    .filter((entry) => entry && typeof entry.title === 'string' && entry.title.trim())
    .slice(0, 5)
    .map((entry) => ({
      title: entry.title.trim().slice(0, 120),
      url: typeof entry.url === 'string' ? entry.url : '',
      excerpt: typeof entry.excerpt === 'string' ? entry.excerpt.slice(0, 300) : '',
      source: typeof entry.source === 'string' ? entry.source : 'zhihu'
    }));
  if (!cleaned.length) return node;
  node.answers = cleaned;
  save();
  return node;
}

function dueReviews(limit) {
  const item = getActiveTree();
  if (!item) return [];
  return tree.dueReviews(item.data, Date.now(), limit || 5).map((node) => ({
    id: node.id,
    name: node.name,
    mastery: node.mastery,
    dueAt: node.dueAt
  }));
}

/* ---------------- 代码上下文 ---------------- */

function setCode(text, file) {
  const current = ensure();
  const value = String(text == null ? '' : text).slice(0, config.limits.codeChars);
  const changed = value !== current.code.text;
  current.code = { text: value, file: String(file || '').slice(0, 200), updatedAt: Date.now() };
  if (!changed) return { changed: false };
  save();
  // 注意：这里刻意不 publish 事件。cursor 级的高频调用会灌满事件队列，
  // 代码上下文由 /chat 在服务端直接注入 prompt（见 prompt.js），无需事件。
  return { changed: true };
}

function getCode() {
  return ensure().code;
}

/* ---------------- 额度 ---------------- */

/** 当日用量计数：state.usage = { date, counts } */
function ensureUsage() {
  const st = ensure();
  if (!tree.isPlainObject(st.usage)) st.usage = { date: '', counts: {} };
  const day = new Date().toISOString().slice(0, 10);
  if (st.usage.date !== day) {
    st.usage = { date: day, counts: {} };
  }
  if (!tree.isPlainObject(st.usage.counts)) st.usage.counts = {};
  return st.usage;
}

/** 检查并累加一次调用；返回 { allowed, used, limit, remaining } */
function hitRate(kind, limit) {
  const usage = ensureUsage();
  const max = Number(limit) || 0;
  const used = Number(usage.counts[kind] || 0);
  if (max > 0 && used >= max) {
    return { allowed: false, used: used, limit: max, remaining: 0 };
  }
  usage.counts[kind] = used + 1;
  save();
  return { allowed: true, used: used + 1, limit: max, remaining: max > 0 ? Math.max(0, max - used - 1) : -1 };
}

function usageSnapshot() {
  const usage = ensureUsage();
  return { date: usage.date, counts: Object.assign({}, usage.counts) };
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

function bumpQuota(capability) {
  const current = ensure();
  if (current.quota.date !== today()) current.quota = { date: today(), counts: {} };
  current.quota.counts[capability] = (current.quota.counts[capability] || 0) + 1;
  save();
  return current.quota.counts[capability];
}

function quotaSnapshot() {
  const current = ensure();
  if (current.quota.date !== today()) return { date: today(), counts: {} };
  return { date: current.quota.date, counts: Object.assign({}, current.quota.counts) };
}

/* ---------------- 测试辅助 ---------------- */

function resetForTest() {
  state = normalizeState(null);
  stateFile = '';
  clearEvents();
  return state;
}

/**
 * 登录认领：把 fromTenant 的进度并入 toTenant，然后清空来源分区。
 * 合并规则：路线按 id 并集（目标已有同名同 id 的保留目标版本）；
 *          代码取较新的；当日用量求和。
 */
function claim(fromTenantId, toTenantId) {
  const fromId = safeTenant(fromTenantId);
  const toId = safeTenant(toTenantId);
  if (!fromId || !toId || fromId === toId) return { merged: false, reason: 'same-or-missing' };

  const from = loadTenant(fromId);
  const to = loadTenant(toId);
  const summary = { merged: true, from: fromId, to: toId, treesAdded: 0, codeKept: false };

  const known = new Set(to.state.trees.map((item) => item.id));
  for (const item of from.state.trees) {
    if (known.has(item.id)) continue;
    if (to.state.trees.length >= Math.max(2, Number(config.tenants && config.tenants.maxTrees) || 24)) break;
    to.state.trees.push(item);
    known.add(item.id);
    summary.treesAdded += 1;
  }

  if (!to.state.activeTreeId && from.state.activeTreeId) to.state.activeTreeId = from.state.activeTreeId;

  const fromCodeAt = Number(from.state.code && from.state.code.updatedAt) || 0;
  const toCodeAt = Number(to.state.code && to.state.code.updatedAt) || 0;
  if (fromCodeAt > toCodeAt) {
    to.state.code = from.state.code;
    summary.codeKept = true;
  }

  const fromUsage = from.state.usage || { date: '', counts: {} };
  const toUsage = ensureUsageFor(to);
  if (fromUsage.date && fromUsage.date === toUsage.date) {
    Object.keys(fromUsage.counts || {}).forEach((key) => {
      toUsage.counts[key] = Number(toUsage.counts[key] || 0) + Number(fromUsage.counts[key] || 0);
    });
  }

  writeTenant(to);
  /* 清空来源分区，避免下次又以匿名身份看到旧数据 */
  from.state.trees = [];
  from.state.code = { text: '', file: '', updatedAt: 0 };
  writeTenant(from);
  return summary;
}

/** 给指定 entry 取当日 usage（内部用） */
function ensureUsageFor(entry) {
  const st = entry.state;
  if (!tree.isPlainObject(st.usage)) st.usage = { date: '', counts: {} };
  const day = new Date().toISOString().slice(0, 10);
  if (st.usage.date !== day) st.usage = { date: day, counts: {} };
  if (!tree.isPlainObject(st.usage.counts)) st.usage.counts = {};
  return st.usage;
}

function snapshot() {
  return ensure();
}

module.exports = {
  STATE_VERSION,
  DEFAULT_TREES,
  init,
  save,
  saveNow,
  ensure,
  publish,
  subscribe,
  pollEvent,
  clearEvents,
  listTrees,
  getTree,
  getActiveTree,
  setActiveTree,
  createTree,
  renameTree,
  deleteTree,
  replaceTreeData,
  applyCommands,
  setNodeProgress,
  addAnswers,
  dueReviews,
  setCode,
  getCode,
  bumpQuota,
  quotaSnapshot,
  use,
  claim,
  hitRate,
  usageSnapshot,
  currentTenantId,
  listTenants: function () {
    const out = [];
    tenants.forEach((entry) => out.push({ id: entry.id, trees: entry.state.trees.length, activeTreeId: entry.state.activeTreeId }));
    return out;
  },
  resetForTest,
  snapshot
};
