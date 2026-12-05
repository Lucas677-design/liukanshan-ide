'use strict';

/**
 * 学习树的纯逻辑（无 IO，方便单测）：
 * 结构归一化、节点查找、AI 指令解析与执行、大纲生成、掌握度与复习排期。
 */

const STATUSES = ['locked', 'learning', 'completed'];
const MAX_MASTERY = 3;
// 复习间隔（天）：按掌握度递增，配合"复习一次 +1 级"的遗忘曲线思路
const REVIEW_DAYS = { 0: 1, 1: 2, 2: 4, 3: 7 };
const DAY_MS = 24 * 60 * 60 * 1000;

let idSeq = 0;
function newId(prefix) {
  idSeq += 1;
  return (prefix || 'n') + Date.now().toString(36) + idSeq.toString(36);
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function clampMastery(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.max(0, Math.min(MAX_MASTERY, Math.round(number)));
}

function statusFromMastery(mastery) {
  if (mastery >= MAX_MASTERY) return 'completed';
  if (mastery >= 1) return 'learning';
  return 'locked';
}

function masteryFromStatus(status) {
  if (status === 'completed') return MAX_MASTERY;
  if (status === 'learning') return 1;
  return 0;
}

/** 归一化：裁剪非法字段、补 id、限制层深与节点数 */
function normalizeNode(raw, depth, budget) {
  if (!isPlainObject(raw)) return null;
  if (budget && budget.count >= budget.max) return null;

  const rawName = typeof raw.name === 'string' ? raw.name.trim() : (raw.name == null ? '' : String(raw.name).trim());
  if (!rawName) return null;

  const mastery = raw.mastery != null ? clampMastery(raw.mastery) : masteryFromStatus(raw.status);
  const node = {
    id: (typeof raw.id === 'string' && raw.id) ? raw.id : newId(),
    name: rawName.slice(0, 40),
    status: STATUSES.includes(raw.status) ? raw.status : statusFromMastery(mastery),
    mastery: mastery,
    reviewCount: Number.isFinite(Number(raw.reviewCount)) ? Math.max(0, Math.round(Number(raw.reviewCount))) : 0
  };
  if (budget) budget.count += 1;

  if (typeof raw.project === 'string' && raw.project.trim()) node.project = raw.project.trim().slice(0, 120);
  if (Number.isFinite(Number(raw.lastReviewAt)) && Number(raw.lastReviewAt) > 0) node.lastReviewAt = Number(raw.lastReviewAt);
  if (Number.isFinite(Number(raw.dueAt)) && Number(raw.dueAt) > 0) node.dueAt = Number(raw.dueAt);

  if (Array.isArray(raw.answers) && raw.answers.length) {
    node.answers = raw.answers
      .filter((item) => isPlainObject(item) && typeof item.title === 'string' && item.title.trim())
      .slice(0, 5)
      .map((item) => ({
        title: item.title.trim().slice(0, 120),
        url: typeof item.url === 'string' ? item.url : '',
        excerpt: typeof item.excerpt === 'string' ? item.excerpt.slice(0, 300) : '',
        source: typeof item.source === 'string' ? item.source : 'zhihu'
      }));
  }

  if (Array.isArray(raw.children) && raw.children.length && depth < 10) {
    const kids = [];
    raw.children.forEach((child) => {
      const normalized = normalizeNode(child, depth + 1, budget);
      if (normalized) kids.push(normalized);
    });
    if (kids.length) node.children = kids;
  }
  return node;
}

function normalizeTree(raw) {
  if (!isPlainObject(raw)) return null;
  const budget = { count: 0, max: 200 };
  const data = normalizeNode(raw.data || raw, 0, budget);
  if (!data) return null;
  return {
    id: (typeof raw.id === 'string' && raw.id) ? raw.id : newId('tree_'),
    name: (typeof raw.name === 'string' && raw.name.trim()) ? raw.name.trim().slice(0, 40) : data.name,
    data: data
  };
}

function walk(node, visit, parent) {
  if (!node) return;
  visit(node, parent || null);
  (node.children || []).forEach((child) => walk(child, visit, node));
}

function findById(root, id) {
  let found = null;
  walk(root, (node) => {
    if (!found && node.id === id) found = node;
  });
  return found;
}

/** 精确优先；子串匹配仅在唯一命中时采用（避免把 "STM32 外设" 匹配到 "STM32 外设进阶"） */
function findByName(root, name) {
  if (!root || !name) return null;
  const target = String(name).trim();
  if (!target) return null;

  let exact = null;
  let loose = null;
  let looseCount = 0;
  walk(root, (node) => {
    if (exact) return;
    if (node.name === target) { exact = node; return; }
    if (node.name.includes(target) || target.includes(node.name)) {
      looseCount += 1;
      if (!loose) loose = node;
    }
  });
  if (exact) return exact;
  return looseCount === 1 ? loose : null;
}

function findParentOf(root, target) {
  let parent = null;
  walk(root, (node) => {
    if (parent) return;
    if ((node.children || []).indexOf(target) !== -1) parent = node;
  });
  return parent;
}

function collectNames(root) {
  const names = [];
  walk(root, (node) => names.push(node.name));
  return names;
}

function countNodes(root) {
  let count = 0;
  walk(root, () => { count += 1; });
  return count;
}

/* ------------------------------------------------------------------ *
 * AI 指令：括号配平解析 + 代码块内不执行
 * ------------------------------------------------------------------ */

const COMMAND_NAMES = ['NEW_NODE', 'DELETE_NODE', 'MOVE_NODE', 'SWAP_NODE', 'NODE_SWAP'];

function readBalancedObject(source, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < source.length; i += 1) {
    const ch = source.charAt(i);
    if (inString) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return { text: source.slice(start, i + 1), end: i + 1 };
    }
  }
  return null;
}

function tryReadCommand(source, start) {
  if (source.charAt(start) !== '[') return null;

  let matchedName = null;
  let colonIndex = -1;
  for (let i = 0; i < COMMAND_NAMES.length; i += 1) {
    const name = COMMAND_NAMES[i];
    if (source.substr(start + 1, name.length) !== name) continue;
    let probe = start + 1 + name.length;
    while (probe < source.length && /\s/.test(source.charAt(probe))) probe += 1;
    if (source.charAt(probe) !== ':') continue;
    matchedName = name;
    colonIndex = probe;
    break;
  }
  if (!matchedName) return null;

  let cursor = colonIndex + 1;
  while (cursor < source.length && /\s/.test(source.charAt(cursor))) cursor += 1;
  if (source.charAt(cursor) !== '{') return null;

  const objectResult = readBalancedObject(source, cursor);
  if (!objectResult) return null;

  let end = objectResult.end;
  while (end < source.length && /\s/.test(source.charAt(end))) end += 1;
  if (source.charAt(end) !== ']') return null;

  let payload = null;
  try {
    payload = JSON.parse(objectResult.text);
  } catch (err) {
    return null;
  }
  if (!isPlainObject(payload)) return null;
  return { kind: matchedName, payload: payload, end: end + 1 };
}

function parseAndStripCommands(text) {
  const source = String(text == null ? '' : text);
  let output = '';
  const commands = [];
  let cursor = 0;
  let inFence = false;

  while (cursor < source.length) {
    if (source.substr(cursor, 3) === '```') {
      inFence = !inFence;
      output += '```';
      cursor += 3;
      continue;
    }
    if (!inFence && source.charAt(cursor) === '[') {
      const parsed = tryReadCommand(source, cursor);
      if (parsed) {
        commands.push(parsed);
        cursor = parsed.end;
        continue;
      }
    }
    output += source.charAt(cursor);
    cursor += 1;
  }

  return {
    text: output.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim(),
    commands: commands
  };
}

function pickString(payload, keys) {
  for (let i = 0; i < keys.length; i += 1) {
    const value = payload[keys[i]];
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 40);
  }
  return '';
}

function applyCommand(root, command) {
  const payload = command.payload || {};

  if (command.kind === 'NEW_NODE') {
    const name = pickString(payload, ['name', 'node']);
    if (!name) return { ok: false, message: '新增指令缺少节点名，已跳过' };
    if (collectNames(root).indexOf(name) !== -1) return { ok: false, message: '「' + name + '」已存在，跳过' };

    const targetName = pickString(payload, ['target', 'parent', 'target_parent']);
    let parent = targetName ? findByName(root, targetName) : root;
    let hint = '';
    if (targetName && !parent) {
      parent = root;
      hint = '（未找到父节点「' + targetName + '」，已挂到根节点）';
    }
    if (!parent.children) parent.children = [];
    const node = { id: newId(), name: name, status: 'learning', mastery: 1, reviewCount: 0 };
    const project = typeof payload.project === 'string' ? payload.project.trim().slice(0, 120) : '';
    if (project) node.project = project;
    parent.children.push(node);
    return { ok: true, message: '已在「' + parent.name + '」下新增「' + name + '」' + hint, nodeId: node.id };
  }

  if (command.kind === 'DELETE_NODE') {
    const name = pickString(payload, ['node', 'name']);
    if (!name) return { ok: false, message: '删除指令缺少节点名，已跳过' };
    const target = findByName(root, name);
    if (!target) return { ok: false, message: '没找到要删除的节点「' + name + '」' };
    if (target === root) return { ok: false, message: '不能删除根节点「' + root.name + '」' };
    const parent = findParentOf(root, target);
    if (!parent) return { ok: false, message: '没找到「' + target.name + '」的父节点，已跳过' };
    parent.children = (parent.children || []).filter((child) => child !== target);
    return { ok: true, message: '已删除「' + target.name + '」' };
  }

  const moveName = pickString(payload, ['node', 'name']);
  const moveTarget = pickString(payload, ['target', 'parent', 'target_parent']);

  if (command.kind === 'MOVE_NODE' || (command.kind === 'NODE_SWAP' && moveName && !payload.nodeA)) {
    if (!moveName || !moveTarget) return { ok: false, message: '移动指令参数不完整，已跳过' };
    const moving = findByName(root, moveName);
    if (!moving) return { ok: false, message: '没找到要移动的节点「' + moveName + '」' };
    if (moving === root) return { ok: false, message: '根节点不能移动' };
    const newParent = findByName(root, moveTarget);
    if (!newParent) return { ok: false, message: '没找到目标父节点「' + moveTarget + '」' };
    if (newParent === moving) return { ok: false, message: '不能移动到自身下面' };

    let inside = false;
    walk(moving, (node) => { if (node === newParent) inside = true; });
    if (inside) return { ok: false, message: '不能把「' + moving.name + '」移动到它自己的子节点下' };

    const oldParent = findParentOf(root, moving);
    if (oldParent) oldParent.children = (oldParent.children || []).filter((child) => child !== moving);
    if (!newParent.children) newParent.children = [];
    newParent.children.push(moving);
    return { ok: true, message: '已把「' + moving.name + '」移动到「' + newParent.name + '」下' };
  }

  const nameA = pickString(payload, ['nodeA', 'a', 'first']);
  const nameB = pickString(payload, ['nodeB', 'b', 'second']);
  if (!nameA || !nameB) return { ok: false, message: '交换指令参数不完整，已跳过' };

  const nodeA = findByName(root, nameA);
  const nodeB = findByName(root, nameB);
  if (!nodeA || !nodeB) return { ok: false, message: '交换失败：没找到「' + (nodeA ? nameB : nameA) + '」' };
  if (nodeA === nodeB) return { ok: false, message: '两个节点是同一个，无需交换' };

  const parentA = findParentOf(root, nodeA);
  const parentB = findParentOf(root, nodeB);
  if (!parentA || !parentB || parentA !== parentB) return { ok: false, message: '交换失败：两个节点不在同一层级' };

  const siblings = parentA.children;
  const indexA = siblings.indexOf(nodeA);
  const indexB = siblings.indexOf(nodeB);
  siblings[indexA] = nodeB;
  siblings[indexB] = nodeA;
  return { ok: true, message: '已交换「' + nodeA.name + '」与「' + nodeB.name + '」' };
}

function applyCommands(root, commands) {
  const changes = [];
  let changed = false;
  (commands || []).forEach((command) => {
    try {
      const result = applyCommand(root, command);
      if (result && result.message) changes.push(result.message);
      if (result && result.ok) changed = true;
    } catch (err) {
      changes.push('一条节点指令执行失败，已跳过');
    }
  });
  return { changes: changes, changed: changed };
}

/* ------------------------------------------------------------------ *
 * 掌握度 / 复习
 * ------------------------------------------------------------------ */

function reviewIntervalDays(node) {
  const base = REVIEW_DAYS[node.mastery] || REVIEW_DAYS[0];
  const bonus = Math.min(3, Math.floor((node.reviewCount || 0) / 2));
  return base + bonus;
}

/** 排下一次复习时间；不改动 mastery */
function scheduleReview(node, now) {
  const at = Number(now) || Date.now();
  node.lastReviewAt = at;
  node.dueAt = at + reviewIntervalDays(node) * DAY_MS;
  return node;
}

function setMastery(node, mastery, now) {
  const next = clampMastery(mastery);
  const previous = node.mastery || 0;
  node.mastery = next;
  node.status = statusFromMastery(next);
  if (next > previous) node.reviewCount = 0;
  scheduleReview(node, now);
  return node;
}

function setStatus(node, status, now) {
  const normalized = STATUSES.includes(status) ? status : 'locked';
  return setMastery(node, masteryFromStatus(normalized), now);
}

/** 到期复习的节点（按到期时间升序） */
function dueReviews(root, now, limit) {
  const at = Number(now) || Date.now();
  const items = [];
  walk(root, (node) => {
    if (node.mastery >= 1 && node.dueAt && node.dueAt <= at) items.push(node);
  });
  items.sort((a, b) => a.dueAt - b.dueAt);
  return items.slice(0, limit || 5);
}

function stats(root) {
  const result = { total: 0, completed: 0, learning: 0, locked: 0, masterySum: 0 };
  walk(root, (node) => {
    result.total += 1;
    result[STATUSES.includes(node.status) ? node.status : 'locked'] += 1;
    result.masterySum += node.mastery || 0;
  });
  result.progress = result.total ? Math.round((result.completed / result.total) * 100) : 0;
  return result;
}

/** 给大模型看的缩进大纲（省 token，比 JSON 更易理解） */
function outline(root, maxChars) {
  if (!root) return '';
  const limit = maxChars || 4000;
  const lines = [];
  let length = 0;

  const visit = (node, depth) => {
    if (!node || depth > 10) return;
    const statusText = node.status === 'completed' ? '[已完成]' : (node.status === 'learning' ? '[学习中]' : '[未解锁]');
    const line = '  '.repeat(depth) + '- ' + node.name + statusText + (node.project ? '（项目：' + node.project + '）' : '');
    if (length + line.length > limit) return;
    lines.push(line);
    length += line.length + 1;
    (node.children || []).forEach((child) => visit(child, depth + 1));
  };
  visit(root, 0);

  const text = lines.join('\n');
  return text.length > limit ? text.slice(0, limit) + '\n…（已截断）' : text;
}

/** 前端图表用的副本：不污染真实数据 */
function toChartNode(node) {
  const style = {
    completed: { color: '#4caf50', borderColor: '#3f9e43' },
    learning: { color: '#00e5ff', borderColor: '#00e5ff' },
    locked: { color: '#5c6773', borderColor: '#5c6773' }
  }[node.status] || { color: '#5c6773', borderColor: '#5c6773' };

  const chart = {
    id: node.id,
    name: node.name,
    status: node.status,
    mastery: node.mastery || 0,
    project: node.project || '',
    itemStyle: style,
    symbolSize: node.status === 'learning' ? 12 : 9
  };
  if (node.children && node.children.length) chart.children = node.children.map(toChartNode);
  return chart;
}

module.exports = {
  STATUSES,
  MAX_MASTERY,
  REVIEW_DAYS,
  DAY_MS,
  newId,
  isPlainObject,
  clampMastery,
  statusFromMastery,
  masteryFromStatus,
  normalizeNode,
  normalizeTree,
  walk,
  findById,
  findByName,
  findParentOf,
  collectNames,
  countNodes,
  readBalancedObject,
  tryReadCommand,
  parseAndStripCommands,
  applyCommand,
  applyCommands,
  reviewIntervalDays,
  scheduleReview,
  setMastery,
  setStatus,
  dueReviews,
  stats,
  outline,
  toChartNode
};
