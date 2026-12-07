/* Node 后端集成测试：真实 HTTP + SSE，零外部依赖、不花钱（强制演示模式）。 */
const fs = require('fs');
const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(__dirname, '_data');
fs.rmSync(DATA_DIR, { recursive: true, force: true });

process.env.LIUKANSHAN_DATA_DIR = DATA_DIR;
delete process.env.DEEPSEEK_KEY;
delete process.env.ZHIPU_KEY;
delete process.env.ZHIHU_API_BASE;
delete process.env.ZHIHU_ACCESS_SECRET;

const config = require(path.join(ROOT, 'server', 'config'));
const state = require(path.join(ROOT, 'server', 'state'));
const treeLib = require(path.join(ROOT, 'server', 'tree'));
const util = require(path.join(ROOT, 'server', 'http-util'));
const serverModule = require(path.join(ROOT, 'server', 'index'));

const RESULTS = [];
function check(name, ok, extra) {
  RESULTS.push({ name: name, ok: !!ok, extra: extra === undefined ? '' : String(extra).slice(0, 400) });
}
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

/* ------------------------------ 工具 ------------------------------ */

function sseConnect(baseUrl, pathname, method) {
  return new Promise((resolve, reject) => {
    const url = new URL(baseUrl + pathname);
    const req = (method === 'POST' ? http.request : http.get)({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      method: method || 'GET',
      headers: method === 'POST' ? { 'Content-Type': 'application/json', 'X-LKS-Tenant': 'shared' } : { 'X-LKS-Tenant': 'shared', Accept: 'text/event-stream' }
    }, (res) => {
      const events = [];
      let buffer = '';
      res.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        let index = buffer.indexOf('\n\n');
        while (index !== -1) {
          const block = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          index = buffer.indexOf('\n\n');
          const event = { event: 'message', data: null };
          block.split('\n').forEach((line) => {
            if (line.startsWith('event:')) event.event = line.slice(6).trim();
            else if (line.startsWith('data:')) {
              const raw = line.slice(5).trim();
              try { event.data = JSON.parse(raw); } catch (err) { event.data = raw; }
            }
          });
          events.push(event);
        }
      });
      resolve({ req: req, res: res, events: events, close: () => req.destroy() });
    });
    req.on('error', reject);
    if (method === 'POST') { req.write(JSON.stringify({})); req.end(); }
  });
}

function ssePost(baseUrl, pathname, body) {
  return new Promise((resolve, reject) => {
    const url = new URL(baseUrl + pathname);
    const payload = JSON.stringify(body || {});
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), Accept: 'text/event-stream', 'X-LKS-Tenant': 'shared' }
    }, (res) => {
      const events = [];
      let buffer = '';
      res.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        let index = buffer.indexOf('\n\n');
        while (index !== -1) {
          const block = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          index = buffer.indexOf('\n\n');
          const event = { event: 'message', data: null };
          block.split('\n').forEach((line) => {
            if (line.startsWith('event:')) event.event = line.slice(6).trim();
            else if (line.startsWith('data:')) {
              const raw = line.slice(5).trim();
              try { event.data = JSON.parse(raw); } catch (err) { event.data = raw; }
            }
          });
          events.push(event);
        }
      });
      res.on('end', () => resolve(events));
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

async function drainEvents(baseUrl) {
  const seen = [];
  for (let i = 0; i < 20; i += 1) {
    const res = await fetch(baseUrl + '/get_event');
    const event = await res.json();
    if (!event || event.type === 'none') break;
    seen.push(event.type);
  }
  return seen;
}

/* ------------------------------ 主流程 ------------------------------ */

async function main() {
  state.init({ dataDir: DATA_DIR });
  const server = serverModule.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;

  const api = async (method, p, body, extraHeaders) => {
    const baseHeaders = body === undefined ? { 'X-LKS-Tenant': 'shared' } : { 'Content-Type': 'application/json', 'X-LKS-Tenant': 'shared' };
    const res = await fetch(base + p, {
      method: method,
      headers: Object.assign(baseHeaders, extraHeaders || {}),
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (err) { /* 非 JSON */ }
    return { status: res.status, json: json, text: text, type: res.headers.get('content-type') };
  };

  /* ---------------- 纯逻辑：树指令 ---------------- */
  const root = treeLib.normalizeNode({ name: 'root', children: [{ name: 'A', children: [{ name: 'A1' }] }, { name: 'B' }] }, 0);

  let parsed = treeLib.parseAndStripCommands('先这样：\n```\n[NEW_NODE: {"target":"A","name":"假"}]\n```\n完事');
  check('代码块里的指令不解析', parsed.commands.length === 0 && parsed.text.includes('[NEW_NODE'), parsed.text);

  parsed = treeLib.parseAndStripCommands('加一个 [NEW_NODE: {"target":"A","name":"X1","project":{"nested":1}}] 结束');
  check('嵌套 JSON 指令可解析', parsed.commands.length === 1 && parsed.commands[0].kind === 'NEW_NODE');
  check('嵌套 JSON 后正文保留', parsed.text.includes('加一个') && parsed.text.includes('结束'), parsed.text);

  parsed = treeLib.parseAndStripCommands('坏的 [NEW_NODE: {"target": ] 后面');
  check('畸形指令不崩溃且保留原文', parsed.commands.length === 0 && parsed.text.includes('后面'), parsed.text);

  parsed = treeLib.parseAndStripCommands('[MOVE_NODE: {"node":"A1","target":"B"}]');
  let applied = treeLib.applyCommands(root, parsed.commands);
  const bNode = treeLib.findByName(root, 'B');
  check('MOVE_NODE 生效', applied.changed && bNode.children.some((child) => child.name === 'A1'), applied.changes.join('|'));

  parsed = treeLib.parseAndStripCommands('[NODE_SWAP: {"nodeA":"A","nodeB":"B"}]');
  applied = treeLib.applyCommands(root, parsed.commands);
  check('NODE_SWAP 同级交换生效', applied.changed, applied.changes.join('|'));

  parsed = treeLib.parseAndStripCommands('[DELETE_NODE: {"node":"root"}]');
  applied = treeLib.applyCommands(root, parsed.commands);
  check('拒绝删除根节点', !applied.changed && applied.changes[0].includes('根节点'), applied.changes.join('|'));

  parsed = treeLib.parseAndStripCommands('[MOVE_NODE: {"node":"B","target":"A1"}]');
  applied = treeLib.applyCommands(root, parsed.commands);
  check('拒绝移动到自己的子树下', !applied.changed, applied.changes.join('|'));

  const masteryNode = { id: 'x', name: 'x', status: 'locked', mastery: 0 };
  treeLib.setMastery(masteryNode, 3, Date.now());
  check('掌握度 3 → completed', masteryNode.status === 'completed' && !!masteryNode.dueAt, JSON.stringify(masteryNode));
  treeLib.setMastery(masteryNode, 0, Date.now());
  check('掌握度 0 → locked', masteryNode.status === 'locked', masteryNode.status);

  const dueNode = { id: 'y', name: 'y', status: 'learning', mastery: 2, dueAt: Date.now() - 1000 };
  const dueRoot = { id: 'r', name: 'r', status: 'learning', mastery: 1, children: [dueNode] };
  check('到期复习能被检出', treeLib.dueReviews(dueRoot, Date.now(), 5).length === 1);

  /* ---------------- 静态资源白名单 ---------------- */
  check('isSafeRelPath 放行 index.html', util.isSafeRelPath('index.html'));
  check('isSafeRelPath 放行 vendor', util.isSafeRelPath('vendor/echarts.min.js'));
  check('isSafeRelPath 拦截 .env', !util.isSafeRelPath('.env'));
  check('isSafeRelPath 拦截 server 目录', !util.isSafeRelPath('server/index.js'));
  check('isSafeRelPath 拦截 .. 穿越', !util.isSafeRelPath('vendor/../.env'));

  /* ---------------- 健康 / 树 ---------------- */
  let res = await api('GET', '/health');
  check('GET /health 正常', res.status === 200 && res.json.status === 'ok', res.text);
  check('未配 key 时进入演示模式', res.json.demo === true, res.json.demo);
  check('知乎能力为 mock', res.json.zhihu.mock === true, JSON.stringify(res.json.zhihu));

  res = await api('GET', '/trees');
  check('默认带一条学习路线', res.status === 200 && res.json.trees.length === 1, JSON.stringify(res.json.trees));
  const defaultTree = res.json.active;

  res = await api('POST', '/trees', { name: 'FPGA 测试', data: { name: 'FPGA 测试', children: [{ name: '语法' }, { name: '综合' }] } });
  check('POST /trees 新建成功', res.status === 200 && res.json.tree.name === 'FPGA 测试', res.text.slice(0, 120));
  const newTreeId = res.json.tree && res.json.tree.id;

  res = await api('GET', '/trees');
  check('新建后路线数为 2', res.json.trees.length === 2, res.json.trees.length);

  res = await api('PATCH', '/trees/' + newTreeId, { name: 'FPGA 改名' });
  check('PATCH 改名生效', res.json.tree.name === 'FPGA 改名', res.json.tree && res.json.tree.name);

  /* ---------------- 进度 / 掌握度 ---------------- */
  const switched = await api('POST', '/trees/' + defaultTree.id + '/active');
  check('切换活动路线成功', switched.status === 200, switched.status);

  res = await api('GET', '/trees');
  const activeId = res.json.active.id;
  const nodeB = res.json.active.data.children[1].children[1];
  check('默认树结构完整', !!nodeB, JSON.stringify(res.json.active.data.children.map((c) => c.name)));

  res = await api('POST', '/trees/' + activeId + '/progress', { nodeId: nodeB.id, mastery: 3 });
  check('掌握度写入成功', res.status === 200 && res.json.node.status === 'completed', res.text.slice(0, 120));

  res = await api('POST', '/trees/' + activeId + '/progress', { nodeId: nodeB.id, mastery: 1 });
  check('掌握度回退成功', res.json.node.status === 'learning', res.json.node && res.json.node.status);

  res = await api('POST', '/trees/' + activeId + '/progress', { nodeId: 'not-exist', mastery: 1 });
  check('不存在的节点返回 404', res.status === 404, res.status);

  res = await api('DELETE', '/trees/' + newTreeId);
  check('DELETE /trees/:id 生效', res.status === 200 && res.json.trees.length === 1, res.text.slice(0, 120));

  /* ---------------- 对话（演示模式） ---------------- */
  await drainEvents(base);

  res = await api('POST', '/chat', {
    message: '我想加一个 SPI 节点',
    active_tree: '嵌入式进阶之路',
    history: [{ role: 'user', content: '之前聊过' }, { role: 'assistant', content: '嗯' }, { role: 'bad' }, null]
  });
  check('POST /chat 返回回复', res.status === 200 && typeof res.json.reply === 'string' && res.json.reply.length > 10, res.text.slice(0, 160));
  check('演示模式标记正确', res.json.demo === true, res.json.demo);
  check('回复里不含指令标记', res.json.reply.indexOf('[NEW_NODE') === -1, res.json.reply.slice(-120));
  check('指令被执行并返回变更', Array.isArray(res.json.changes) && res.json.changes.length > 0, JSON.stringify(res.json.changes));

  const afterChat = await api('GET', '/trees');
  const names = [];
  treeLib.walk(afterChat.json.active.data, (node) => names.push(node.name));
  check('新节点已落库', names.some((name) => name === 'SPI 通信'), names.slice(-6).join(','));

  const eventsAfterChat = await drainEvents(base);
  check('节点变更推送了事件', eventsAfterChat.indexOf('tree_changed') !== -1 || eventsAfterChat.indexOf('progress') !== -1, eventsAfterChat.join(','));

  res = await api('POST', '/chat', { message: 'I2C 和外设有什么区别？' });
  check('知识型提问会检索知乎（有相关结果才带引用）', Array.isArray(res.json.references), 'refs=' + (res.json.references || []).length);

  res = await api('POST', '/chat', { message: '' });
  check('空消息也能安全返回', res.status === 200 && typeof res.json.reply === 'string', res.status);

  /* ---------------- 代码上下文：不得刷事件（P0） ---------------- */
  await drainEvents(base);
  res = await api('POST', '/update_code', { code: 'int main(void){ return 0; }', file: 'main.c' });
  check('POST /update_code 正常', res.status === 200 && res.json.changed === true, res.text);
  const afterCode = await drainEvents(base);
  check('update_code 不再推送事件（防事件洪水）', afterCode.length === 0, afterCode.join(','));

  res = await api('POST', '/update_code', { code: 'int main(void){ return 0; }', file: 'main.c' });
  check('重复代码不重复写盘', res.json.changed === false, res.text);

  res = await api('GET', '/code');
  check('GET /code 能读回代码', res.json.code.includes('int main'), res.text.slice(0, 80));

  /* ---------------- SSE：事件流 ---------------- */
  const live = await sseConnect(base, '/events');
  await sleep(100);
  await api('POST', '/update_progress', { node_name: '外部中断 (EXTI)', status: 'completed' });
  await sleep(200);
  const progressEvents = live.events.filter((item) => item.event === 'progress');
  check('SSE 能收到 progress 事件', progressEvents.length >= 1, JSON.stringify(live.events.map((e) => e.event)));
  live.close();

  /* ---------------- SSE：流式对话 ---------------- */
  const streamEvents = await ssePost(base, '/chat/stream', { message: '帮我看看这段代码为什么不进中断', active_tree: '嵌入式进阶之路' });
  const kinds = streamEvents.map((item) => item.event);
  check('流式返回 meta/delta/done', kinds.includes('meta') && kinds.includes('delta') && kinds.includes('done'), kinds.join(','));
  const done = streamEvents.find((item) => item.event === 'done');
  check('流式 done 带完整回复', !!done && typeof done.data.reply === 'string' && done.data.reply.length > 5, done && String(done.data.reply).slice(0, 120));
  check('流式 done 里没有指令残留', !!done && done.data.reply.indexOf('[NEW_NODE') === -1, done && String(done.data.reply).slice(-80));
  const deltas = streamEvents.filter((item) => item.event === 'delta').map((item) => item.data.t).join('');
  check('delta 拼起来接近最终文本', deltas.length > 10, deltas.length);

  /* ---------------- 知乎直答 ---------------- */
  const zhihuEvents = await ssePost(base, '/zhihu/answer', { question: 'STM32 I2C 收不到数据怎么查' });
  check('直答接口可用', zhihuEvents.some((item) => item.event === 'delta') && zhihuEvents.some((item) => item.event === 'done'), zhihuEvents.map((e) => e.event).join(','));

  /* ---------------- 生成路线 ---------------- */
  res = await api('POST', '/generate_tree', { topic: 'FreeRTOS' });
  check('生成路线返回 ok', res.status === 200 && res.json.status === 'ok', res.text.slice(0, 160));
  check('生成路线有子节点', !!(res.json.tree && res.json.tree.data.children && res.json.tree.data.children.length >= 2), JSON.stringify(res.json.tree && res.json.tree.data.children));
  check('生成的路线已入库', (await api('GET', '/trees')).json.trees.length >= 2);

  /* ---------------- 复习接口 ---------------- */
  res = await api('GET', '/reviews');
  check('GET /reviews 正常', res.status === 200 && Array.isArray(res.json.due), res.text.slice(0, 80));

  /* ---------------- 代码审查（IDE 波浪线数据） ---------------- */
  const badCode = [
    'void EXTI0_IRQHandler(void) {',
    '    HAL_Delay(10);',
    '}',
    'int main(void) {',
    '    while (1) {',
    '        if (flag) { flag = 0; }',
    '    }',
    '}'
  ].join('\n');

  res = await api('POST', '/review', { code: badCode, file: 'main.c', language: 'c' });
  check('POST /review 返回结构化问题', res.status === 200 && Array.isArray(res.json.items) && res.json.items.length >= 1, res.text.slice(0, 160));
  const isrFinding = (res.json.items || []).find((item) => item.message.indexOf('HAL_Delay') !== -1);
  check('能定位到中断里阻塞的那一行', !!isrFinding && isrFinding.line === 2 && isrFinding.severity === 'error', JSON.stringify(isrFinding));
  check('所有行号都在文件范围内', (res.json.items || []).every((item) => item.line >= 1 && item.line <= badCode.split('\n').length), JSON.stringify(res.json.items.map((i) => i.line)));

  res = await api('POST', '/review', { code: 'int add(int a, int b) { return a + b; }', language: 'c' });
  check('干净的代码不报问题', Array.isArray(res.json.items) && res.json.items.length === 0, JSON.stringify(res.json.items));

  res = await api('POST', '/review', { code: 'int main(void) {\n  if (x = 1) { }\n}', language: 'c' });
  check('能识别 if 里误写赋值', (res.json.items || []).some((item) => item.message.indexOf('赋值') !== -1), JSON.stringify(res.json.items));

  res = await api('POST', '/review', { code: 'int main(void) {', language: 'c' });
  check('能识别花括号不匹配', (res.json.items || []).some((item) => item.message.indexOf('花括号') !== -1), JSON.stringify(res.json.items));

  res = await api('POST', '/review', { code: '', language: 'c' });
  check('空代码不报问题', res.status === 200 && (res.json.items || []).length === 0, res.text.slice(0, 80));

  const ms = serverModule.heuristicFindings(badCode);
  check('启发式审查可直接调用', ms.length >= 2 && ms[0].severity === 'error', JSON.stringify(ms.map((i) => i.message)));

  /* ---------------- 静态资源 ---------------- */
  let raw = await fetch(base + '/');
  check('首页可访问', raw.status === 200 && (raw.headers.get('content-type') || '').includes('text/html'), raw.status);

  raw = await fetch(base + '/.env');
  check('拦截 .env', raw.status === 404, raw.status);
  raw = await fetch(base + '/server/index.js');
  check('拦截 server 源码', raw.status === 404, raw.status);
  raw = await fetch(base + '/main.py');
  check('拦截 main.py', raw.status === 404, raw.status);
  raw = await fetch(base + '/vendor/marked.min.js');
  check('vendor 可访问', raw.status === 200, raw.status);

  /* ---------------- 错误处理 ---------------- */
  raw = await fetch(base + '/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{bad json' });
  check('非法 JSON 返回 400', raw.status === 400, raw.status);

  raw = await fetch(base + '/trees/not-exist');
  check('不存在的路线返回 404', raw.status === 404, raw.status);

  /* ---------------- 知乎 http 模式（stub fetch，不联网） ---------------- */
  const zhihuModule = require(path.join(ROOT, 'server', 'zhihu'));
  const originalFetch = global.fetch;
  const originalZhihu = { provider: config.zhihu.provider, accessSecret: config.zhihu.accessSecret, apiBase: config.zhihu.apiBase };
  const captured = [];

  global.fetch = async (url, options) => {
    captured.push({ url: String(url), method: (options && options.method) || 'GET', headers: (options && options.headers) || {}, body: options && options.body });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        Code: 0,
        Data: { Items: [{ Title: '真实搜索结果', Url: 'https://www.zhihu.com/question/9', ContentText: '摘要内容', VoteUpCount: 3 }] }
      })
    };
  };
  config.zhihu.provider = 'http';
  config.zhihu.accessSecret = 'secret-for-test';
  config.zhihu.apiBase = 'https://example.test/api/v1';

  let zhihuResults = await zhihuModule.search('STM32 I2C', 2);
  check('http 模式走真实接口', zhihuResults.length === 1 && zhihuResults[0].title === '真实搜索结果', JSON.stringify(zhihuResults));
  const firstCall = captured[0];
  check('搜索用 GET + Query/Count 参数', !!firstCall && firstCall.method === 'GET' && firstCall.url.indexOf('/content/zhihu_search') !== -1 && firstCall.url.indexOf('Query=STM32') !== -1, firstCall && firstCall.url);
  check('带上 Bearer 与时间戳头', !!firstCall && firstCall.headers.Authorization === 'Bearer secret-for-test' && !!firstCall.headers['X-Request-Timestamp'], JSON.stringify(firstCall && firstCall.headers));
  check('真实结果不再标记 mock', zhihuResults[0].source === 'zhihu', zhihuResults[0].source);
  check('能力自检显示 search 已就绪', zhihuModule.capabilityReport().search.ready === true, JSON.stringify(zhihuModule.capabilityReport().search));

  const hot = await zhihuModule.hotTopics();
  check('未配置路径的能力降级为内置数据', Array.isArray(hot) && hot.length >= 1, JSON.stringify(hot));
  check('未配置路径的能力自检为未就绪', zhihuModule.capabilityReport()['kb.search'].ready === false, JSON.stringify(zhihuModule.capabilityReport()['kb.search']));

  global.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ Code: 40001, Message: 'quota exceeded' }) });
  const mocked = await zhihuModule.search('DMA 搬运', 2);
  check('接口返回异常码时降级为 mock', mocked.length >= 1 && mocked[0].source === 'zhihu-mock', JSON.stringify(mocked.map((item) => item.source)));

  global.fetch = async () => { throw new Error('network down'); };
  const offline = await zhihuModule.search('PWM 输出', 1);
  check('网络异常时降级为 mock', offline.length >= 1 && offline[0].source === 'zhihu-mock');

  const answer = await zhihuModule.directAnswer('I2C 收不到数据', () => {});
  check('直答未配置路径也能返回内容', typeof answer.text === 'string' && answer.text.length > 5 && answer.mock === true, answer.text.slice(0, 40));

  /* ---- 对齐官方《知乎搜索 API》文档 ---- */
  let queue = [];
  global.fetch = async (url) => {
    captured.push({ url: String(url), method: 'GET', headers: {}, body: null });
    const next = queue.shift() || { Code: 0, Data: { Items: [] } };
    return { ok: true, status: 200, text: async () => JSON.stringify(next) };
  };

  queue = [{ Code: 0, Data: { Items: [{ Title: 'T', Url: 'u', ContentText: 'c', AuthorName: '老张', VoteUpCount: 42, CommentCount: 7 }] } }];
  const clamped = await zhihuModule.search('x', 50);
  check('Count 被截断到 10（文档上限）', captured[captured.length - 1].url.indexOf('Count=10') !== -1, captured[captured.length - 1].url);
  check('作者/赞同/评论被归一化', clamped[0].author === '老张' && clamped[0].votes === 42 && clamped[0].comments === 7, JSON.stringify(clamped[0]));
  check('clampCount 规则正确', zhihuModule.clampCount(0) === 10 && zhihuModule.clampCount(3) === 3 && zhihuModule.clampCount(99) === 10 && zhihuModule.clampCount(-1) === 10, '');

  queue = [{ Code: 10001, Message: '参数错误' }, { Code: 0, Data: { Items: [{ Title: '重试命中', Url: 'u' }] } }];
  const beforeRetry = captured.length;
  const retried = await zhihuModule.search('y', 2, 'VoteUpCount:desc');
  check('SortBy 被拒后自动去掉重试', captured.length === beforeRetry + 2 && retried[0].title === '重试命中', captured.length - beforeRetry);

  queue = [{ Code: 20001, Message: '鉴权失败' }];
  await zhihuModule.search('z', 2);
  const quotaNow = zhihuModule.quota();
  check('鉴权失败会记录 lastError', !!quotaNow.lastError && quotaNow.lastError.code === 20001, JSON.stringify(quotaNow.lastError));
  check('错误码有人话说明', zhihuModule.ERROR_TEXT[20001].indexOf('鉴权失败') !== -1, zhihuModule.ERROR_TEXT[20001]);

  queue = [{ Code: 0, Data: { Items: [{ Title: '缓存命中', Url: 'u' }] } }];
  const beforeCache = captured.length;
  await zhihuModule.search('同一句话', 2);
  const cacheMeta = {};
  const fromCache = await zhihuModule.search('同一句话', 2, undefined, cacheMeta);
  check('相同查询第二次走缓存，不打接口', captured.length === beforeCache + 1 && cacheMeta.fromCache === true, captured.length - beforeCache);
  check('缓存返回同样的结果', fromCache.length === 1 && fromCache[0].title === '缓存命中', JSON.stringify(fromCache[0]));

  queue = [{ Code: 30001, Message: 'rate limit exceeded' }];
  const beforeLimit = captured.length;
  await zhihuModule.search('限流测试A', 2);
  const afterLimit = captured.length;
  await zhihuModule.search('限流测试B', 2);
  check('限流后进入冷却，不再打接口', afterLimit === beforeLimit + 1 && captured.length === afterLimit, captured.length - beforeLimit);
  check('冷却状态能从 /quota 看到', zhihuModule.quota().cache.cooldownSeconds > 0, JSON.stringify(zhihuModule.quota().cache));

  zhihuModule.resetGate();

  /* ---- 热榜（文档：/content/hot_list，Limit ≤ 30） ---- */
  queue = [{ Code: 0, Data: { Total: 2, Items: [{ Title: '热点一', Url: 'https://www.zhihu.com/question/1', ThumbnailUrl: 'https://pic1.zhimg.com/x.jpg', Summary: '摘要一' }, { Title: '热点二', Url: 'https://zhuanlan.zhihu.com/p/2', ThumbnailUrl: '', Summary: '' }] } }];
  const hotList = await zhihuModule.hotTopics(100);
  check('热榜走 /content/hot_list', captured[captured.length - 1].url.indexOf('/content/hot_list') !== -1, captured[captured.length - 1].url);
  check('热榜 Limit 越界回退 30', captured[captured.length - 1].url.indexOf('Limit=30') !== -1, captured[captured.length - 1].url);
  check('热榜字段归一化', hotList.length === 2 && hotList[0].title === '热点一' && hotList[0].thumbnail.indexOf('pic1') !== -1 && hotList[0].summary === '摘要一', JSON.stringify(hotList[0]));

  const beforeHotCache = captured.length;
  await zhihuModule.hotTopics(10);
  check('热榜第二次走缓存（护住个位数额度）', captured.length === beforeHotCache, captured.length - beforeHotCache);
  check('/quota 能看到热榜缓存状态', zhihuModule.quota().cache.hotCached === true, JSON.stringify(zhihuModule.quota().cache));

  /* ---- 直答：非流式 ---- */
  global.fetch = async (url, options) => {
    captured.push({ url: String(url), method: options && options.method, headers: (options && options.headers) || {}, body: options && options.body });
    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { role: 'assistant', content: '直答正文' } }] }) };
  };
  const answerOnce = await zhihuModule.directAnswer('I2C 收不到数据', undefined);
  const chatUrl = captured[captured.length - 1].url;
  const chatBody = JSON.parse(captured[captured.length - 1].body);
  check('直答走 /v1/chat/completions（不是 /api/v1）', chatUrl.indexOf('/v1/chat/completions') !== -1 && chatUrl.indexOf('/api/v1') === -1, chatUrl);
  check('直答请求体含 model/messages/stream', chatBody.model === 'zhida-thinking-1p5' && Array.isArray(chatBody.messages) && chatBody.stream === false, JSON.stringify(chatBody).slice(0, 140));
  check('直答非流式解析正文', answerOnce.text === '直答正文' && answerOnce.mock === false, JSON.stringify(answerOnce).slice(0, 90));

  const beforeAnswerCache = captured.length;
  const answerTwice = await zhihuModule.directAnswer('I2C 收不到数据', undefined);
  check('同一问题第二次走缓存（护住个位数额度）', captured.length === beforeAnswerCache && answerTwice.cached === true, 'calls=' + (captured.length - beforeAnswerCache) + ' cached=' + answerTwice.cached);

  /* ---- 直答：流式（含 reasoning_content 与心跳） ---- */
  const NL = String.fromCharCode(10);
  const sseChunks = [
    ': keep-alive' + NL + NL,
    'data: {"choices":[{"delta":{"reasoning_content":"先分析"},"finish_reason":null}]}' + NL + NL,
    'data: {"choices":[{"delta":{"content":"第一段"},"finish_reason":null}]}' + NL + NL,
    'data: {"choices":[{"delta":{"content":"第二段"},"finish_reason":null}]}' + NL + NL,
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}' + NL + NL,
    'data: [DONE]' + NL + NL
  ];
  global.fetch = async () => ({
    ok: true,
    status: 200,
    body: {
      getReader: function () {
        let index = 0;
        return {
          read: async function () {
            if (index >= sseChunks.length) return { done: true, value: undefined };
            return { done: false, value: new TextEncoder().encode(sseChunks[index++]) };
          }
        };
      }
    }
  });
  const streamDeltas = [];
  const answerStream = await zhihuModule.directAnswer('STM32 中断', (text) => streamDeltas.push(text));
  check('直答流式拼出正文', answerStream.text === '第一段第二段', answerStream.text);
  check('直答流式只吐正文（忽略 reasoning 与心跳）', streamDeltas.join('') === '第一段第二段', streamDeltas.join('|'));
  check('直答流式标记非 mock', answerStream.mock === false, answerStream.mock);

  /* ---- OAuth 文档对齐 ---- */
  const oauthModule = require(path.join(ROOT, 'server', 'oauth'));
  const savedOauth = {
    id: config.zhihu.oauthAppId,
    key: config.zhihu.oauthAppKey,
    authorize: config.zhihu.oauthAuthorizeBase,
    api: config.zhihu.oauthApiBase
  };
  config.zhihu.oauthAppId = '200123';
  config.zhihu.oauthAppKey = 'c114test';
  config.zhihu.oauthAuthorizeBase = 'https://openapi.zhihu.com';
  config.zhihu.oauthApiBase = 'https://openapi.zhihu.com';

  const authUrl = oauthModule.authorizeUrl('http://127.0.0.1:8000/oauth/callback', 'st123');
  check('授权地址是 openapi.zhihu.com/authorize', authUrl.indexOf('https://openapi.zhihu.com/authorize?') === 0, authUrl);
  check('授权参数用 app_id + response_type=code', authUrl.indexOf('app_id=200123') !== -1 && authUrl.indexOf('response_type=code') !== -1 && authUrl.indexOf('redirect_uri=') !== -1, authUrl);

  let tokenReq = null;
  global.fetch = async (url, options) => {
    tokenReq = { url: String(url), headers: (options && options.headers) || {}, body: String(options && options.body) };
    return { ok: true, status: 200, text: async () => JSON.stringify({ access_token: 'at-1', token_type: 'Bearer', expires_in: 3600 }) };
  };
  const token = await oauthModule.exchangeToken('CODE1', 'http://127.0.0.1:8000/oauth/callback');
  check('换 token 打 /access_token', tokenReq.url === 'https://openapi.zhihu.com/access_token', tokenReq.url);
  check('换 token 用 form-urlencoded', String(tokenReq.headers['Content-Type']).indexOf('x-www-form-urlencoded') !== -1, JSON.stringify(tokenReq.headers));
  check('换 token 表单字段正确', tokenReq.body.indexOf('app_id=200123') !== -1 && tokenReq.body.indexOf('app_key=c114test') !== -1 && tokenReq.body.indexOf('grant_type=authorization_code') !== -1 && tokenReq.body.indexOf('code=CODE1') !== -1, tokenReq.body);
  check('返回 access_token', token.access_token === 'at-1', JSON.stringify(token));

  config.zhihu.oauthAppId = savedOauth.id;
  config.zhihu.oauthAppKey = savedOauth.key;
  config.zhihu.oauthAuthorizeBase = savedOauth.authorize;
  config.zhihu.oauthApiBase = savedOauth.api;

  global.fetch = originalFetch;
  config.zhihu.provider = originalZhihu.provider;

  /* ---------------- OAuth（mock 全流程） ---------------- */
  res = await api('GET', '/api/oauth/status');
  check('oauth 状态可查', res.status === 200 && res.json.mock === true && res.json.configured === false, res.text.slice(0, 140));

  res = await api('GET', '/api/me');
  check('未登录时 /api/me 返回 401', res.status === 401, res.status);

  res = await api('POST', '/api/login/device', {});
  check('设备码创建成功', res.status === 200 && /^[0-9A-F]{12}$/.test(String(res.json.code)), res.text.slice(0, 100));
  const deviceCode = res.json.code;
  check('设备码附带授权链接', typeof res.json.url === 'string' && res.json.url.indexOf('/oauth/start?device=') !== -1, res.json.url);

  const startRes = await fetch(base + '/oauth/start?device=' + deviceCode, { redirect: 'manual' });
  const setCookie = startRes.headers.get('set-cookie') || '';
  check('登录入口下发会话 Cookie', startRes.status === 302 && /lks_sid=/.test(setCookie), startRes.status + ' ' + setCookie.slice(0, 40));

  res = await api('GET', '/api/login/device/' + deviceCode);
  check('桌面端轮询拿到会话', res.json.status === 'authorized' && !!res.json.sid, res.text.slice(0, 100));
  const sid = res.json.sid;
  const auth = { 'x-lks-session': sid };

  const cookieRes = await fetch(base + '/api/me', { headers: { cookie: setCookie.split(';')[0] } });
  check('Cookie 可鉴权', cookieRes.status === 200, cookieRes.status);
  const meBody = await cookieRes.json();
  check('返回用户资料', !!(meBody.user && meBody.user.name) && meBody.mock === true, JSON.stringify(meBody).slice(0, 120));

  const headerRes = await fetch(base + '/api/me', { headers: { 'x-lks-session': sid } });
  check('X-LKS-Session 头可鉴权（桌面端）', headerRes.status === 200, headerRes.status);

  res = await api('GET', '/api/me/following?offset=0&limit=3', undefined, auth);
  check('关注列表可分页', res.status === 200 && res.json.items.length === 3 && res.json.hasMore === true, JSON.stringify(res.json).slice(0, 120));
  res = await api('GET', '/api/me/creations?offset=0&limit=5', undefined, auth);
  check('创作列表可读取', res.status === 200 && res.json.items.length >= 1, JSON.stringify(res.json).slice(0, 80));

  await api('POST', '/trees/' + defaultTree.id + '/active');
  res = await api('POST', '/api/me/import-favorites', {}, auth);
  check('收藏归档能产出匹配方案', res.status === 200 && (res.json.proposals || []).length >= 1 && res.json.total >= 5, JSON.stringify(res.json).slice(0, 180));
  const proposal = res.json;

  res = await api('POST', '/api/me/import-favorites/apply', { treeId: proposal.treeId, proposals: proposal.proposals }, auth);
  check('归档写入成功', res.status === 200 && res.json.attached >= 3 && res.json.nodes >= 1, res.text.slice(0, 120));

  const afterImport = await api('GET', '/trees');
  const answerCounts = [];
  treeLib.walk(afterImport.json.active.data, (node) => { if (node.answers && node.answers.length) answerCounts.push(node.answers.length); });
  check('节点上真的挂上了知乎资料', answerCounts.length >= 1, JSON.stringify(answerCounts));

  res = await api('POST', '/api/logout', {}, auth);
  check('退出登录成功', res.status === 200 && res.json.ok === true, res.text.slice(0, 60));
  const afterLogout = await fetch(base + '/api/me', { headers: { 'x-lks-session': sid } });
  check('退出后会话失效', afterLogout.status === 401, afterLogout.status);

  /* ---------------- 参考资料：查询构造 + 相关性 ---------------- */
  const q1 = zhihuModule.buildSearchQuery(['意大利面拌混凝土', '材料与配比基础'], 50);
  check('查询用「节点+树名」且不带写死的嵌入式', q1 === '意大利面拌混凝土 材料与配比基础', q1);

  const rel = zhihuModule.filterRelevant([
    { title: 'STM32 外部中断进不去怎么办', excerpt: '检查 NVIC 与优先级配置', url: 'u1' },
    { title: '小学语文学习路线规划', excerpt: '如何规划语文学习路线', url: 'u2' }
  ], ['STM32', '外部中断'], 0.12);
  check('相关性过滤只保留主题相关的', rel.length === 1 && rel[0].url === 'u1', JSON.stringify(rel.map((item) => item.title)));

  const relNone = zhihuModule.filterRelevant([
    { title: '大学生怎样规划自我提升路线', excerpt: '职业规划', url: 'x1' }
  ], ['意面种类与吸水率', '意大利面拌混凝土'], 0.12);
  check('不相关的结果会被全部丢弃', relNone.length === 0, JSON.stringify(relNone.map((item) => item.title)));

  /* ---------------- OAuth 用户接口（官方文档字段） ---------------- */
  const savedFetchUser = global.fetch;
  const oauthLib = require(path.join(ROOT, 'server', 'oauth'));
  const savedUserCfg = { id: config.zhihu.oauthAppId, key: config.zhihu.oauthAppKey, secret: config.zhihu.accessSecret, base: config.zhihu.oauthApiBase, api: config.zhihu.apiBase, provider: config.zhihu.provider };
  config.zhihu.oauthAppId = '200123';
  config.zhihu.oauthAppKey = 'c114test';
  config.zhihu.accessSecret = 'secret-xyz';
  config.zhihu.oauthApiBase = 'https://openapi.zhihu.com';
  config.zhihu.apiBase = 'https://developer.zhihu.com/api/v1';
  config.zhihu.provider = 'http';

  let lastReq = null;
  global.fetch = async (url, options) => {
    lastReq = { url: String(url), headers: (options && options.headers) || {}, method: (options && options.method) || 'GET' };
    const body = JSON.stringify({ uid: 969570047710216200, hash_id: '0e4f7a', fullname: '硬件老王', gender: 'male', headline: '十年嵌入式', description: '描述', avatar_path: 'https://picx.zhimg.com/a.jpg', url: 'https://openapi.zhihu.com/users/1', email: '', phone_no: '' });
    return { ok: true, status: 200, text: async () => body };
  };

  const profile = await oauthLib.fetchProfile('oauth-token-1');
  check('用户信息打 openapi.zhihu.com/user', lastReq.url === 'https://openapi.zhihu.com/user', lastReq.url);
  check('用户信息只带 OAuth Bearer', lastReq.headers.Authorization === 'Bearer oauth-token-1' && !lastReq.headers['X-OAuth-Token'], JSON.stringify(lastReq.headers));
  check('fullname 映射成 name', profile.name === '硬件老王', profile.name);
  check('avatar_path 映射成 avatar', String(profile.avatar).indexOf('picx.zhimg.com') !== -1, profile.avatar);
  check('hash_id 作为会话身份', profile.id === '0e4f7a', profile.id);
  check('uid 无损（int64 不丢精度）', profile.uid === '969570047710216200', profile.uid);

  global.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ code: 20000, data: { uid: 123, hash_id: 'h1', fullname: '甲' } }) });
  const profile2 = await oauthLib.fetchProfile('t2');
  check('code=20000 也视为成功', profile2.name === '甲', JSON.stringify(profile2).slice(0, 60));

  global.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ code: 404, data: 'User not exist' }) });
  let profileErr = null;
  try { await oauthLib.fetchProfile('t3'); } catch (err) { profileErr = err; }
  check('code=404 抛错（不建会话）', !!profileErr, profileErr && profileErr.message);

  global.fetch = async (url, options) => {
    lastReq = { url: String(url), headers: (options && options.headers) || {} };
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        Code: 0,
        Message: 'success',
        Data: {
          Items: [{
            ContentType: 'article',
            Url: 'https://zhuanlan.zhihu.com/p/1',
            FavTime: 1795050999,
            LikeCount: 12,
            CommentCount: 3,
            FavoriteCount: 5,
            Title: 'STM32 时钟树详解',
            Summary: '一步一步配置',
            Author: { Name: '老张', Headline: '硬件', Gender: 2 }
          }]
        }
      })
    };
  };

  const favs = await oauthLib.fetchList('favorites', 'oauth-token-1', 0, 5);
  check('收藏走 developer/api/v1/user/collections', lastReq.url.indexOf('https://developer.zhihu.com/api/v1/user/collections') === 0, lastReq.url);
  check('收藏只带 Limit（无 Offset）', lastReq.url.indexOf('Limit=5') !== -1 && lastReq.url.indexOf('Offset=') === -1, lastReq.url);
  check('用户数据用双凭证', lastReq.headers.Authorization === 'Bearer secret-xyz' && lastReq.headers['X-OAuth-Token'] === 'oauth-token-1', JSON.stringify(lastReq.headers));
  check('用户数据带秒级时间戳', /^[0-9]{10}$/.test(lastReq.headers['X-Request-Timestamp'] || ''), lastReq.headers['X-Request-Timestamp']);
  check('收藏条目字段归一化', favs.items.length === 1 && favs.items[0].title === 'STM32 时钟树详解' && favs.items[0].excerpt === '一步一步配置' && favs.items[0].author === '老张' && favs.items[0].votes === 12, JSON.stringify(favs.items[0]).slice(0, 140));

  /* 创作必须带 ContentType=all（官方文档必填）；关注条目用 Fullname/AvatarUrl */
  global.fetch = async (url) => {
    lastReq = { url: String(url), headers: {}, method: 'GET' };
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        Code: 0,
        Data: {
          Items: [{ Fullname: '老张搞硬件', Url: 'https://z/1', AvatarUrl: 'https://a/1.jpg', Headline: '十年嵌入式', FollowerCount: 88 }],
          Paging: { IsEnd: true, Totals: 1 }
        }
      })
    };
  };
  const creations = await oauthLib.fetchList('creations', 'oauth-token-1', 0, 5);
  check('创作接口带 ContentType=all', lastReq.url.indexOf('ContentType=all') !== -1, lastReq.url);
  const followees = await oauthLib.fetchList('following', 'oauth-token-1', 0, 5);
  check('关注接口带 Offset', lastReq.url.indexOf('Offset=0') !== -1, lastReq.url);
  check('关注条目 Fullname 映射成 name', followees.items.length === 1 && followees.items[0].name === '老张搞硬件' && followees.items[0].avatar === 'https://a/1.jpg', JSON.stringify(followees.items[0]).slice(0, 140));
  check('创作接口能取到数据', creations.items.length === 1, creations.items.length);

  /* Offset 被拒时自动退一步重试 */
  let attempt = 0;
  global.fetch = async (url) => {
    attempt += 1;
    lastReq = { url: String(url), headers: {}, method: 'GET' };
    if (String(url).indexOf('Offset=') !== -1) {
      return { ok: false, status: 400, text: async () => '{"code":20001,"data":"bad offset"}' };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ Code: 0, Data: { Items: [{ Title: 'x' }] } }) };
  };
  const retriedOffset = await oauthLib.fetchList('creations', 'oauth-token-1', 0, 5);
  check('Offset 失败会自动去掉重试', attempt === 2 && retriedOffset.items.length === 1, 'attempt=' + attempt);

  config.zhihu.oauthAppId = savedUserCfg.id;
  config.zhihu.oauthAppKey = savedUserCfg.key;
  config.zhihu.accessSecret = savedUserCfg.secret;
  config.zhihu.oauthApiBase = savedUserCfg.base;
  config.zhihu.apiBase = savedUserCfg.api;
  config.zhihu.provider = savedUserCfg.provider;
  global.fetch = savedFetchUser;

  /* ---------------- /routes 自检 ---------------- */
  res = await api('GET', '/routes');
  check('/routes 列出所有接口', res.status === 200 && Array.isArray(res.json.routes) && res.json.routes.length >= 25, res.json.total);
  check('/routes 标明含 /zhihu/hot', res.json.hasZhihuHot === true, res.json.hasZhihuHot);

  const getPaths = res.json.routes
    .filter((item) => item.indexOf('GET ') === 0 && item.indexOf(':') === -1)
    .map((item) => item.slice(4))
    .filter((item) => item !== '/events');   // SSE 会挂住，跳过
  const missing = [];
  for (const onePath of getPaths) {
    const probe = await api('GET', onePath);
    if (probe.status === 404) missing.push(onePath);
  }
  check('清单里的 GET 路由都真实存在（无 404）', missing.length === 0, missing.join(','));

  /* ---------------- 插件匿名身份 ---------------- */
  const headerTenant = await api('GET', '/api/tenant', undefined, { 'X-LKS-Anon': 'inst12345678', 'X-LKS-Tenant': 'auto' });
  check('X-LKS-Anon 头能稳定识别匿名安装', headerTenant.json && headerTenant.json.tenant === 'anon:inst12345678', JSON.stringify(headerTenant.json));
  const headerTenant2 = await api('GET', '/api/tenant', undefined, { 'X-LKS-Anon': 'inst12345678', 'X-LKS-Tenant': 'auto' });
  check('同一个安装 ID 两次请求同租户', headerTenant2.json && headerTenant2.json.tenant === headerTenant.json.tenant);

  /* ---------------- 限流 ---------------- */
  const savedRate = Object.assign({}, config.rateLimit);
  config.rateLimit.chat = 1;
  const rateHeaders = { 'X-LKS-Anon': 'ratetest000001', 'X-LKS-Tenant': 'auto' };
  const first = await api('POST', '/chat', { message: '第一次' }, rateHeaders);
  const second = await api('POST', '/chat', { message: '第二次' }, rateHeaders);
  check('第一次对话放行', first.status === 200, first.status);
  check('超出上限返回 429', second.status === 429 && second.json && second.json.code === 'RATE_LIMIT', second.status + ' ' + (second.json && second.json.code));
  check('429 有可读提示', !!(second.json && second.json.error && second.json.error.indexOf('用完了') !== -1), second.json && second.json.error);
  const usageNow = await api('GET', '/api/tenant', undefined, rateHeaders);
  check('/api/tenant 暴露用量', !!(usageNow.json && usageNow.json.usage && usageNow.json.usage.counts), JSON.stringify(usageNow.json && usageNow.json.usage));
  config.rateLimit.chat = savedRate.chat;

  /* ---------------- 路线数上限 ---------------- */
  const savedMax = config.tenants.maxTrees;
  config.tenants.maxTrees = 2;
  const mk1 = await api('POST', '/trees', { name: '上限测试一' });
  const mk2 = await api('POST', '/trees', { name: '上限测试二' });
  const mk3 = await api('POST', '/trees', { name: '上限测试三' });
  check('超过路线数上限返回 400', mk3.status === 400 && mk3.json && mk3.json.code === 'TREE_LIMIT', mk3.status + ' ' + (mk3.json && mk3.json.code));
  config.tenants.maxTrees = savedMax;
  await api('PATCH', '/trees/' + ((mk2.json && mk2.json.tree && mk2.json.tree.id) || 'x'), { name: 'x' });

  /* ---------------- 登录认领 ---------------- */
  const claimSource = 'anon:claimtest9999';
  const claimTarget = 'user:claimuser8888';
  state.use(claimSource);
  state.createTree({ name: '匿名时学的路线' });
  const anonTrees = state.listTrees().length;
  const claimResult = state.claim(claimSource, claimTarget);
  check('认领合并了树', claimResult.merged === true && claimResult.treesAdded >= 1, JSON.stringify(claimResult));
  state.use(claimTarget);
  const targetTrees = state.listTrees().length;
  state.use('shared');
  check('认领后账号分区有这些树', targetTrees >= anonTrees, targetTrees + ' vs ' + anonTrees);

  /* ---------------- 树上下文：指纹校验 + outline 格式 ---------------- */
  const bogus = await api('POST', '/chat', { message: '这条消息用来测试树校验', tree_id: 'tree_not_exist_123' });
  check('tree_id 不存在时明确报错而不是悄悄换树', bogus.status === 409 && String(bogus.json && bogus.json.error).indexOf('没有这条学习路线') !== -1, bogus.status + ' ' + (bogus.json && bogus.json.error));

  const fakeTree = treeLib.normalizeNode({ name: '根节点', children: [{ name: '甲节点', mastery: 2 }, { name: '乙节点' }] }, 0);
  const outlineText = treeLib.outline(fakeTree, 4000);
  check('outline 带节点 id 与掌握度', outlineText.indexOf('掌握度') !== -1 && outlineText.indexOf('] 根节点') !== -1, outlineText.split(String.fromCharCode(10))[0]);
  const outlineShort = treeLib.outline(fakeTree, 24);
  check('outline 截断时给出提示', outlineShort.indexOf('此处只列') !== -1, outlineShort.slice(-70));

  /* ---------------- 多租户隔离 ---------------- */
  const anonA = { Cookie: 'lks_anon=aaaaaaaaaaaa1111', 'X-LKS-Tenant': 'auto' };
  const anonB = { Cookie: 'lks_anon=bbbbbbbbbbbb2222', 'X-LKS-Tenant': 'auto' };

  const tA = await api('GET', '/api/tenant', undefined, anonA);
  const tB = await api('GET', '/api/tenant', undefined, anonB);
  const tS = await api('GET', '/api/tenant');
  check('/api/tenant 能区分匿名租户', tA.json && tA.json.tenant !== tB.json.tenant, (tA.json && tA.json.tenant) + ' vs ' + (tB.json && tB.json.tenant));
  check('显式请求走体验号租户', tS.json && tS.json.tenant === 'shared' && tS.json.shared === true, JSON.stringify(tS.json));

  const created = await api('POST', '/trees', { name: 'A专属路线' }, anonA);
  const newId = created.json && created.json.tree && created.json.tree.id;
  const listA = await api('GET', '/trees', undefined, anonA);
  const listB = await api('GET', '/trees', undefined, anonB);
  check('A 租户能看到自己建的路线', !!newId && (listA.json.trees || []).some((one) => one.id === newId), (listA.json.trees || []).length);
  check('B 租户看不到 A 的路线（不串）', !(listB.json.trees || []).some((one) => one.id === newId), (listB.json.trees || []).length);
  check('体验号租户也看不到 A 的路线', !((await api('GET', '/trees')).json.trees || []).some((one) => one.id === newId));

  /* ---------------- 持久化 ---------------- */
  state.saveNow();
  const saved = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'users', 'shared', 'state.json'), 'utf8'));
  check('state.json 已落盘', Array.isArray(saved.trees) && saved.trees.length >= 1, saved.trees.length);
  check('落盘数据里没有 itemStyle 污染', JSON.stringify(saved).indexOf('itemStyle') === -1);
  check('落盘数据含掌握度字段', JSON.stringify(saved).indexOf('"mastery"') !== -1);

  /* ---------------- 用户列表：宽容解析 ---------------- */
  const shapeLib = require(path.join(ROOT, 'server', 'oauth'));
  const shapes = [
    { Data: { Items: [{ Title: 'A' }] } },
    { data: { items: [{ Title: 'B' }] } },
    { Code: 0, Data: [{ Title: 'C' }] },
    { data: [{ Title: 'D' }] },
    { items: [{ Title: 'E' }] },
    { data: { list: [{ Title: 'F' }] } },
    [{ Title: 'G' }]
  ];
  const picked = shapes.map((sample) => {
    const list = shapeLib.extractItems(sample);
    return list.length ? list[0].Title : '';
  }).join('');
  check('列表宽容解析覆盖 7 种包裹', picked === 'ABCDEFG', picked);
  check('结构摘要不泄露内容', JSON.stringify(shapeLib.describeJson({ Data: { Items: [{ Title: '敏感标题' }] } })).indexOf('敏感') === -1, JSON.stringify(shapeLib.describeJson({ Data: { Items: [{ Title: '敏感标题' }] } })));

  server.close();
  await sleep(50);

  const failed = RESULTS.filter((item) => !item.ok);
  const report = { total: RESULTS.length, failed: failed.length, results: RESULTS };
  fs.writeFileSync(path.join(__dirname, 'report-server.json'), JSON.stringify(report, null, 1), 'utf8');
  process.stdout.write(JSON.stringify({ total: report.total, failed: report.failed, fails: failed }, null, 1) + '\n');
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  process.stdout.write(JSON.stringify({ stage: 'fatal', error: String((err && err.stack) || err) }, null, 1) + '\n');
  process.exit(1);
});
