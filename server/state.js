'use strict';

/**
 * 状态主链：学习树 / 进度 / 代码上下文 / 额度 全部落在 data/state.json。
 * 桌面端、Web 端、VS Code 插件都通过 HTTP 读写这里，保证"三端同源"。
 */

const fs = require('fs');
const path = require('path');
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

let state = null;
let stateFile = '';
let saveTimer = null;

/* ---------------- 事件总线（给前端 SSE / 兼容轮询） ---------------- */

const listeners = new Set();
const eventBuffer = [];

function publish(type, data) {
  const event = { type: type, data: data, at: Date.now() };
  eventBuffer.push(event);
  while (eventBuffer.length > config.limits.events) eventBuffer.shift();
  listeners.forEach((listener) => {
    try { listener(event); } catch (err) { /* 单个订阅者出错不影响其它人 */ }
  });
  return event;
}

function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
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

function init(options) {
  const opts = options || {};
  const dir = opts.dataDir || config.dataDir;
  try { fs.mkdirSync(dir, { recursive: true }); } catch (err) { /* 已存在 */ }
  stateFile = path.join(dir, 'state.json');

  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      // 文件损坏：留个备份再从默认状态重建，避免整个服务起不来
      try { fs.writeFileSync(stateFile + '.broken-' + Date.now(), JSON.stringify(err.message)); } catch (e) { /* 忽略 */ }
    }
  }
  state = normalizeState(raw);
  if (!raw) saveNow();
  return state;
}

function saveNow() {
  if (!state || !stateFile) return;
  state.updatedAt = Date.now();
  try {
    const tmp = stateFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 1), 'utf8');
    fs.renameSync(tmp, stateFile);
  } catch (err) {
    console.error('[state] 保存失败:', err && err.message);
  }
}

function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveNow();
  }, 50);
  if (saveTimer.unref) saveTimer.unref();
}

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
  resetForTest,
  snapshot
};
