'use strict';

/**
 * 配置：端口、密钥、演示模式。
 * 密钥来源优先级：环境变量 > 项目根 .env > server/keys.json
 * 部署到 AI Works 时用环境变量或 keys.json（官方要求密钥写文件、不进仓库）。
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

function parseEnvFile(file) {
  const result = {};
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return result;
  }
  raw.split(/\r?\n/).forEach((line) => {
    const text = line.trim();
    if (!text || text.startsWith('#')) return;
    const index = text.indexOf('=');
    if (index <= 0) return;
    const key = text.slice(0, index).trim();
    let value = text.slice(index + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  });
  return result;
}

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    return {};
  }
}

const envFile = parseEnvFile(path.join(ROOT, '.env'));
const keyFile = readJsonFile(path.join(__dirname, 'keys.json'));

function pick(name, fallback) {
  if (process.env[name] !== undefined && process.env[name] !== '') return process.env[name];
  if (envFile[name]) return envFile[name];
  if (keyFile[name]) return keyFile[name];
  return fallback;
}

const config = {
  root: ROOT,
  dataDir: process.env.LIUKANSHAN_DATA_DIR || path.join(__dirname, 'data'),
  port: Number(process.env.PORT || process.env.LIUKANSHAN_PORT || 8000),
  host: process.env.HOST || '127.0.0.1',
  llm: {
    deepseekKey: pick('DEEPSEEK_KEY', ''),
    deepseekBase: pick('DEEPSEEK_BASE', 'https://api.deepseek.com'),
    deepseekModel: pick('DEEPSEEK_MODEL', 'deepseek-chat'),
    zhipuKey: pick('ZHIPU_KEY', ''),
    zhipuBase: pick('ZHIPU_BASE', 'https://open.bigmodel.cn/api/paas/v4/'),
    visionModel: pick('VISION_MODEL', 'glm-4v-flash'),
    timeoutMs: Number(process.env.LLM_TIMEOUT_MS || 60000)
  },
  zhihu: {
    // 官方只发一个凭证：Access Secret。ZHIHU_API_BASE / ZHIHU_PROVIDER 是适配层开关，不需要单独申请。
    // 兼容旧变量名 ZHIHU_SECRET（老版 main.py 用的就是它）。
    provider: pick('ZHIHU_PROVIDER', ''),
    accessSecret: pick('ZHIHU_ACCESS_SECRET', '') || pick('ZHIHU_SECRET', ''),
    apiBase: pick('ZHIHU_API_BASE', 'https://developer.zhihu.com/api/v1'),
    // 仅当你要做"知乎账号登录（OAuth）"时才需要，需要单独申请 App ID / App Key
    oauthAppId: pick('ZHIHU_OAUTH_APPID', ''),
    oauthAppKey: pick('ZHIHU_OAUTH_APPKEY', ''),
    // 直答（OpenAI 兼容）走的是 https://developer.zhihu.com/v1/chat/completions
    chatBase: pick('ZHIHU_CHAT_BASE', 'https://developer.zhihu.com'),
    zidaModel: pick('ZHIHU_ZIDA_MODEL', 'zhida-thinking-1p5'),
    // OAuth 是独立的 openapi 域（授权页、换 token、用户信息都在这里）
    oauthAuthorizeBase: pick('ZHIHU_OAUTH_AUTHORIZE_BASE', 'https://openapi.zhihu.com'),
    oauthApiBase: pick('ZHIHU_OAUTH_API_BASE', 'https://openapi.zhihu.com'),
    // 官方 OAuth 文档只列了 app_id/redirect_uri/response_type 三个参数；state 用于防 CSRF，默认发，
    // 若对方拒收未知参数，把它设为 0
    oauthSendState: pick('ZHIHU_OAUTH_SEND_STATE', '1') !== '0',
    // 后台自动检索（聊天里顺带查资料）的日调用上限，防止演示时把额度聊光
    dailyCap: Number(pick('ZHIHU_DAILY_CAP', '30')) || 30
  },
  limits: {
    bodyBytes: 12 * 1024 * 1024,
    messageChars: 8000,
    codeChars: 20000,
    historyEntries: 8,
    historyChars: 2000,
    treeContextChars: 4000,
    treeDepth: 10,
    treeNodes: 200,
    events: 50
  },

  /* 多租户容量控制 */
  tenants: {
    memoryMax: Number(process.env.LIUKANSHAN_TENANT_CACHE || '200'),   // 内存里最多缓存多少个租户状态
    maxTrees: Number(process.env.LIUKANSHAN_MAX_TREES || '24'),        // 每个租户最多几条学习路线
    maxCodeChars: 20000
  },

  /* 每个租户的每日调用限额（0 表示不限） */
  rateLimit: {
    chat: Number(process.env.RATE_CHAT || '80'),
    tree: Number(process.env.RATE_TREE || '15'),
    search: Number(process.env.RATE_SEARCH || '40'),
    hot: Number(process.env.RATE_HOT || '20'),
    answer: Number(process.env.RATE_ANSWER || '20'),
    review: Number(process.env.RATE_REVIEW || '60')
  }
};

// 没配大模型 key 时进入演示模式：不报错，返回可用的示例回复，方便评委直接在 Web 上体验
config.demoMode = !config.llm.deepseekKey;

// provider 解析：显式 off/mock 就照办；否则有 secret 又有 base 就走 http，其余走 mock
if (config.zhihu.provider !== 'off' && config.zhihu.provider !== 'mock') {
  config.zhihu.provider = (config.zhihu.accessSecret && config.zhihu.apiBase) ? 'http' : 'mock';
}

module.exports = config;
