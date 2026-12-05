'use strict';

/**
 * 提示词集中管理。约定：模型把"修改学习路线"的指令写在回复最后一行，
 * 由服务端解析并执行（前端只负责显示结果）。
 */

const COMMAND_SPEC = `【修改学习路线的指令】（只在用户明确要改路线时才输出，且必须是回复的最后一行、单独成行）
1. 新增节点：[NEW_NODE: {"target": "父节点名", "name": "新节点名", "project": "练手项目"}]
2. 移动节点：[MOVE_NODE: {"node": "要移动的节点", "target": "目标父节点名"}]
3. 交换同级：[SWAP_NODE: {"nodeA": "第一个节点", "nodeB": "第二个节点"}]
4. 删除节点：[DELETE_NODE: {"node": "要删除的节点名"}]

严格要求：
- 一条回复最多一条指令，节点名必须与树里的名字完全一致。
- 不要把指令写进代码块；解释"指令怎么用"时也不要输出真实指令。
- 服务端会直接执行指令，不确定时宁可不输出。
- 回答里不要复述这些方括号标记。`;

function buildChatPrompt(input) {
  const ctx = input || {};
  const sections = [];

  sections.push(`你是"刘看山"，一位资深嵌入式/硬件工程师出身的 AI 导师，说话像老朋友：简洁、具体、不客套。

【当前上下文】
用户正在看的技能树是【${ctx.activeTree || '（未选择）'}】${ctx.selectedNode ? '，当前选中的节点是【' + ctx.selectedNode + '】' : ''}。`);

  if (ctx.treeContext) {
    sections.push(`【技能树结构（缩进即层级，方括号是学习状态）】\n${ctx.treeContext}`);
  }

  if (ctx.selectedNode) {
    const node = ctx.selectedNodeInfo;
    if (node && node.project) sections.push(`【选中节点的练手项目】${node.project}`);
    if (node && node.answers && node.answers.length) {
      sections.push(`【该节点已关联的知乎资料】\n${node.answers.map((item, index) => `${index + 1}. ${item.title}${item.url ? '（' + item.url + '）' : ''}`).join('\n')}`);
    }
  }

  if (ctx.codeStyle && (ctx.codeStyle.indentation || ctx.codeStyle.naming)) {
    sections.push(`【用户代码风格】缩进：${ctx.codeStyle.indentation || '未知'}；命名：${ctx.codeStyle.naming || '未知'}。举例代码时请贴合这个风格。`);
  }

  if (ctx.references && ctx.references.length) {
    sections.push(`【可引用的知乎资料】\n${ctx.references.map((item, index) => `[${index + 1}] ${item.title}${item.excerpt ? ' —— ' + item.excerpt : ''}`).join('\n')}\n回答里如果用到上面任意一条，请在句末标注 [编号]；用不到就不要标。`);
  }

  if (ctx.dueReviews && ctx.dueReviews.length) {
    sections.push(`【今天到期需要复习的节点】${ctx.dueReviews.map((item) => item.name).join('、')}。如果用户问"今天学什么"，优先提这些。`);
  }

  if (ctx.codeContext) {
    sections.push(`【用户当前正在写的代码】\n\`\`\`c\n${String(ctx.codeContext).slice(0, 20000)}\n\`\`\`\n指出问题时请引用具体行号或函数名。`);
  }

  sections.push(COMMAND_SPEC);
  return sections.join('\n\n');
}

function buildAutoCheckPrompt(input) {
  const code = String((input && input.code) || '').slice(0, 6000);
  const file = (input && input.file) || '当前文件';
  return `你是"刘看山"，一位嵌入式导师。用户刚保存了 ${file}，请快速看一眼。

要求：
- 只指出最值得注意的 1 个问题（编译错误、外设配置、时序/中断、内存），或者给一句具体鼓励。
- 口语化、50 字以内，不要列清单，不要输出任何 [XXX: {...}] 指令。
- 没问题就直说"这版没问题"并给一句下一步建议。

代码如下：
\`\`\`c
${code}
\`\`\``;
}

function buildTreePrompt(input) {
  const topic = String((input && input.topic) || '').slice(0, 40);
  const context = String((input && input.context) || '').slice(0, 1500);
  return `你是一个技术导师。用户想学【${topic}】。请规划一条循序渐进的嵌入式/工程学习路径。

只输出一个 JSON 对象，不要 markdown 代码块、不要解释，结构：
{"name": "${topic}", "status": "locked", "children": [
  {"name": "阶段名", "status": "learning", "project": "该阶段练手项目", "children": [
    {"name": "具体知识点", "status": "locked", "project": "小练习"}
  ]}
]}

要求：
- 3~4 个阶段，每个阶段 2~4 个知识点，总节点数不超过 20。
- status 只能是 learning / locked / completed，整棵树只有第一个知识点是 learning。
- 节点名不超过 12 个字；project 不超过 20 个字，要具体可执行（例如"用 TIM2 输出 1kHz PWM 驱动舵机"）。
- 参考下面的知乎资料来确定学习顺序和踩坑重点，但不要编造链接。

参考资料：
${context || '（无）'}`;
}

/** 让模型输出"可直接变成 IDE 波浪线"的结构化问题清单 */
function buildReviewPrompt(input) {
  const code = String((input && input.code) || '').slice(0, 8000);
  const file = (input && input.file) || 'untitled';
  const language = (input && input.language) || 'c';
  const lines = code.split('\n').length;
  return `你是嵌入式代码审查助手。审查下面这个 ${language} 文件（${file}，共 ${lines} 行）。

只输出一个 JSON 对象，不要 markdown、不要解释：
{"items":[{"line": 12, "severity": "error", "message": "一句话说清问题", "hint": "怎么改，一句话"}]}

规则：
- 最多 3 条，按严重程度排序；没有明显问题就输出 {"items":[]}。
- line 是 1 起的行号，必须落在 1..${lines} 之内，且指向真正有问题的那一行。
- severity 只能是 error / warning / info。
- 只报真实存在的问题：语法错误、外设时钟/复用、中断与阻塞、数组越界、类型/精度、资源泄漏、竞态。
- 不确定的不要报，宁缺毋滥。

代码：
\`\`\`${language}
${code}
\`\`\``;
}

/** 追加到回复末尾的引用区（纯文本，由前端渲染成链接） */
function formatCitations(references) {
  if (!references || !references.length) return '';
  const anyMock = references.some((item) => item.source === 'zhihu-mock');
  const lines = references.map((item, index) => {
    const isMock = item.source === 'zhihu-mock';
    const url = !isMock && item.url ? ' ' + item.url : '';
    const tag = isMock ? '（示例数据）' : '';
    return `[${index + 1}] ${item.title}${tag}${url}`;
  });
  return '\n\n**参考资料（来自知乎）**' + (anyMock ? '（演示模式）' : '') + '\n' + lines.join('\n');
}

module.exports = {
  COMMAND_SPEC,
  buildChatPrompt,
  buildAutoCheckPrompt,
  buildTreePrompt,
  buildReviewPrompt,
  formatCitations
};
