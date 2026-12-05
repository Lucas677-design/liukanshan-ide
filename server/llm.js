'use strict';

/**
 * 大模型调用：DeepSeek（文本 / 流式）+ 智谱（图片）。
 * 没配 key 时进入演示模式，返回可用的示例回复，保证 Web 版在任何环境下都能体验。
 */

const config = require('./config');

function isDemo() {
  return !!config.demoMode;
}

async function fetchJson(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || config.llm.timeoutMs);
  try {
    const response = await fetch(url, Object.assign({}, options, { signal: controller.signal }));
    const text = await response.text();
    if (!response.ok) {
      const error = new Error('HTTP ' + response.status + ' ' + text.slice(0, 200));
      error.status = response.status;
      throw error;
    }
    try {
      return JSON.parse(text);
    } catch (err) {
      throw new Error('模型返回的不是 JSON：' + text.slice(0, 120));
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 流式对话：逐块回调，返回完整文本。
 * onDelta(textChunk) —— 前端据此做打字机效果。
 */
async function streamChat(options) {
  const opts = options || {};
  const messages = opts.messages || [];
  const onDelta = typeof opts.onDelta === 'function' ? opts.onDelta : function () {};

  if (isDemo()) {
    const text = demoReply(opts.demoContext || {});
    // 演示模式也按句切片，保证前端拿到相同的流式体验
    const pieces = text.match(/[^。！？\n]+[。！？\n]?/g) || [text];
    for (let i = 0; i < pieces.length; i += 1) {
      onDelta(pieces[i]);
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    return { text: text, demo: true };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs || config.llm.timeoutMs);
  let full = '';

  try {
    const response = await fetch(config.llm.deepseekBase.replace(/\/$/, '') + '/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + config.llm.deepseekKey
      },
      body: JSON.stringify({
        model: config.llm.deepseekModel,
        messages: messages,
        temperature: opts.temperature == null ? 0.3 : opts.temperature,
        stream: true
      }),
      signal: controller.signal
    });

    if (!response.ok || !response.body) {
      const detail = await response.text().catch(() => '');
      throw Object.assign(new Error('HTTP ' + response.status + ' ' + detail.slice(0, 200)), { status: response.status });
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';

    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });

      let index = buffer.indexOf('\n');
      while (index !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf('\n');
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        try {
          const parsed = JSON.parse(payload);
          const delta = parsed.choices && parsed.choices[0] && parsed.choices[0].delta;
          const text = delta && delta.content;
          if (text) {
            full += text;
            onDelta(text);
          }
        } catch (err) {
          // 单条事件解析失败就跳过，不要让整轮对话崩掉
        }
      }
    }
    return { text: full, demo: false };
  } finally {
    clearTimeout(timer);
  }
}

/** 非流式（给插件自动巡检、生成路线等场景用） */
async function textChat(options) {
  const opts = options || {};
  if (isDemo()) return { text: demoReply(opts.demoContext || {}), demo: true };

  const data = await fetchJson(config.llm.deepseekBase.replace(/\/$/, '') + '/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + config.llm.deepseekKey
    },
    body: JSON.stringify({
      model: config.llm.deepseekModel,
      messages: opts.messages || [],
      temperature: opts.temperature == null ? 0.3 : opts.temperature
    })
  }, opts.timeoutMs);

  const text = (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '';
  return { text: String(text).trim(), demo: false };
}

/** 视觉（贴图提问） */
async function visionChat(options) {
  const opts = options || {};
  if (isDemo()) {
    return { text: '（演示模式）我看到你贴了一张图。看起来像是一块开发板的接线照片 —— 如果是要排查"上电没反应"，先确认 VCC/GND 是否反接、晶振是否起振。', demo: true };
  }
  if (!config.llm.zhipuKey) throw Object.assign(new Error('未配置 ZHIPU_KEY，无法看图'), { status: 400 });

  let imageUrl = String(opts.image || '').trim();
  if (!imageUrl.startsWith('data:')) imageUrl = 'data:image/jpeg;base64,' + imageUrl.replace(/^,/, '');

  const data = await fetchJson(config.llm.zhipuBase.replace(/\/$/, '') + '/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + config.llm.zhipuKey
    },
    body: JSON.stringify({
      model: config.llm.visionModel,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: opts.message || '帮我看看这张图' },
          { type: 'image_url', image_url: { url: imageUrl } }
        ]
      }]
    })
  }, opts.timeoutMs);

  const text = (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '';
  return { text: String(text).trim(), demo: false };
}

/* ------------------------------------------------------------------ *
 * 演示模式回复：没有 key 也要能演示完整交互
 * ------------------------------------------------------------------ */

const DEMO_TOPICS = [
  { key: 'I2C', name: 'I2C 通信' },
  { key: 'SPI', name: 'SPI 通信' },
  { key: 'DMA', name: 'DMA 搬运' },
  { key: 'PWM', name: 'PWM 输出' },
  { key: 'ADC', name: 'ADC 采样' },
  { key: 'USART', name: 'USART 串口' },
  { key: 'UART', name: 'USART 串口' },
  { key: 'FREERTOS', name: 'FreeRTOS 任务调度' },
  { key: 'RTOS', name: 'FreeRTOS 任务调度' },
  { key: 'CAN', name: 'CAN 总线' }
];

function pickTopic(message) {
  const upper = String(message || '').toUpperCase();
  for (let i = 0; i < DEMO_TOPICS.length; i += 1) {
    if (upper.includes(DEMO_TOPICS[i].key)) return DEMO_TOPICS[i].name;
  }
  return 'DMA 搬运';
}

function demoReply(ctx) {
  const message = String((ctx && ctx.userMessage) || '').trim();
  const treeName = (ctx && ctx.activeTree) || '嵌入式进阶之路';
  const selected = (ctx && ctx.selectedNode) || '';
  const due = (ctx && ctx.dueReviews) || [];

  if (/复习|今天学什么|学点什么|下一步/.test(message)) {
    if (due.length) {
      return `今天就复习这几个吧：\n- ${due.map((item) => item.name).join('\n- ')}\n\n每个花 10 分钟，先合上笔记自己讲一遍，讲不顺的地方再翻回去看。`;
    }
    return `你的【${treeName}】目前没有到期的复习节点。\n\n下一步建议：挑一个 \`学习中\` 的节点，把它的练手项目跑通 —— 跑通比看完更有用。`;
  }

  if (/(加|新增|添加)/.test(message) && /(节点|知识点|技能)/.test(message)) {
    const topic = pickTopic(message);
    const target = selected || 'STM32 外设';
    return `行，给【${target}】下面加一个「${topic}」。\n\n先跑通一个最小例子：把数据长度、时钟、引脚复用三件事各验证一次，再往项目里加。\n[NEW_NODE: {"target": "${target}", "name": "${topic}", "project": "用最小例程验证一次收发"}]\n\n（演示模式：当前没有配置大模型 key，这段回复是内置示例。）`;
  }

  if (/(代码|报错|error|编译|中断|pwm|i2c|spi|串口|uart|adc|dma)/i.test(message)) {
    const topic = pickTopic(message);
    return `看这段代码，我第一眼会检查这三处：\n\n1. **时钟有没有使能** —— ${topic} 相关的 RCC 位漏开是最常见的"没反应"。\n2. **引脚复用是否配对** —— GPIO 的 AF 编号和实例必须对上。\n3. **中断优先级与回调** —— 中断里别做耗时操作，回调里只置标志位。\n\n你把报错原文或寄存器状态发我，我帮你定位到具体那一行。\n\n（演示模式：当前没有配置大模型 key，这段回复是内置示例。）`;
  }

  return `关于「${message.slice(0, 40)}」：\n\n先明确目标 —— 你现在是在【${treeName}】${selected ? '的「' + selected + '」节点' : ''}上，这个阶段最该验证的是"能跑通"而不是"看懂了"。\n\n建议动作：\n- 把这个知识点写成一个 20 行以内能跑的小例程\n- 记录现象（串口打印/波形/现象），再改参数看变化\n- 有问题把现象和代码一起发我\n\n（演示模式：当前没有配置大模型 key，这段回复是内置示例。）`;
}

module.exports = {
  isDemo,
  streamChat,
  textChat,
  visionChat,
  demoReply,
  DEMO_TOPICS
};
