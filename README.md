# 刘看山 · 嵌入式 IDE 陪练

![banner](assets/screenshots/banner.png)

> 你在 Keil 里写的每一行，看山都在旁边看着、点评，并记进你的能力地图。

**三端共用同一个后端**：Electron 桌面桌宠 · Web 体验版 · VS Code 插件

[在线体验](https://liukanshan-ide.app.workbuddy.host/?sharecode=HZKO5U45GT) · [技术架构](#技术架构) · [快速开始](#快速开始) · [VS Code 插件](#vs-code-插件)

---

## 这是什么

嵌入式新手最常见的学习场景是：**在 Keil / STM32CubeMX 里改一行代码，跑一次，报错，然后在论坛和收藏夹里翻半天。**

市面上的 AI 编程助手大多停留在"对话框"里——你得复制粘贴、自己描述上下文、自己整理结论，关掉窗口后什么都没留下。

「刘看山 · 嵌入式 IDE 陪练」把这件事挪进你正在写代码的地方：

- **保存即点评**：代码一存，问题直接标在对应行（中断里 `HAL_Delay`、`if (x = 1)`、ISR 没配 NVIC……），不用你描述
- **学习过程有形状**：知识点是一棵可点亮的技能树（未学 → 了解 → 会用 → 能讲），按遗忘曲线提醒复习
- **资料带来源**：每个节点都能一键查知乎资料、看知乎直答，不是"凭空生成"
- **收藏夹变资产**：知乎公开收藏夹里的技术文章，自动归档到对应的技能树节点

一句话：**不是给你一个更聪明的对话框，而是给嵌入式学习配一个坐在旁边的陪练。**

## 功能

| 能力 | 桌面桌宠 | Web 体验版 | VS Code 插件 |
| --- | :---: | :---: | :---: |
| 桌宠动画与状态机（待机/思考/开心/沮丧） | ✅ | ✅ | — |
| 流式对话（SSE 打字机效果） | ✅ | ✅ | ✅ |
| 技能树（掌握度 0–3、进度、复习提醒） | ✅ | ✅ | 侧边栏视图 |
| 保存代码 → 行级诊断（波浪线 + 灯泡） | — | — | ✅ |
| 知乎搜索 / 热榜 / 直答 | ✅ | ✅ | ✅ |
| 收藏夹 → 技能树归档 | ✅ | ✅ | — |
| 后端状态与额度面板 | ✅ | ✅ | 状态栏 |
| 拖拽 / 缩放窗口 | ✅ | — | — |

## 截图

<!-- 放入文件后取消注释即可 -->
<!-- ![Web 体验版](assets/screenshots/01-web.png) -->
<!-- ![学习路线](assets/screenshots/02-tree.png) -->
<!-- ![VS Code 插件](assets/screenshots/03-vscode.png) -->

> 建议截图：① Web 首页 + 对话 ② 学习路线技能树 ③ VS Code 里的波浪线与侧边栏

## 技术架构

```
┌─────────────────┐   ┌─────────────────┐   ┌─────────────────┐
│  Electron 桌宠   │   │   Web 体验版     │   │  VS Code 插件    │
│  (file://)      │   │   (http/https)  │   │  (扩展宿主)      │
└────────┬────────┘   └────────┬────────┘   └────────┬────────┘
         │                     │                     │
         └──────────────┬──────┴─────────────────────┘
                        │  HTTP / SSE（同一套 REST 接口）
              ┌─────────▼──────────┐
              │  Node 单后端        │  ← 零第三方依赖，只用内置模块
              │  server/index.js   │
              ├────────────────────┤
              │ 技能树 / 进度 / 复习 │  JSON 文件持久化（无数据库）
              │ Prompt 编排 / LLM   │  DeepSeek（可换智谱）
              │ 知乎能力层          │  搜索 / 热榜 / 直答 / 用户数据
              │ 静态资源同进程托管   │  index.html + vendor + gifs
              └────────────────────┘
```

**几个刻意做的选择：**

| 决定 | 原因 |
| --- | --- |
| 单一 Node 后端，零第三方依赖 | 部署即拷即跑；比赛要求前端 + Node 后端、不许写库 |
| 状态写 JSON 文件 | 无数据库，容器重启丢失可接受（演示场景） |
| 界面按 `location.protocol` 切换布局 | 一份 `index.html` 同时服务桌面端和 Web 端 |
| AI 指令走文本协议（`[NEW_NODE: {...}]` 等） | 模型输出可直接驱动画树，兼容裸文本流 |
| 知乎能力全部走"缓存 + 冷却 + 降级" | 开放接口额度很少（见下），不能让演示被限流打死 |

## 快速开始

需要 **Node.js 18+**（用到内置 `fetch` / `ReadableStream`）。

```bash
# 1. 启动后端（同时托管 Web 体验版）
npm run server
# 打开 http://127.0.0.1:8000

# 2. 启动桌面桌宠（可选）
npm install      # 只装 electron
npm start

# 3. 跑后端测试
node _test/test_server.js
```

不配置任何密钥也能跑：此时进入**演示模式**（对话为内置示例、知乎为示例数据），界面和流程完整可体验。

## 配置

复制 `.env.example` 为 `.env`（或写 `server/keys.json`，AI Works 部署推荐后者）。

| 变量 | 作用 | 不填的后果 |
| --- | --- | --- |
| `DEEPSEEK_KEY` | 对话与代码点评 | 走演示模式，回复是固定示例 |
| `ZHIPU_KEY` | 图片提问 | 图片提问不可用 |
| `ZHIHU_SECRET` | 知乎搜索/热榜/直答 | 知乎能力降级为示例数据 |
| `ZHIHU_DAILY_CAP` | 后台自动检索日上限（默认 30） | — |
| `LIUKANSHAN_DATA_DIR` | 学习树/进度存放目录 | 默认 `server/data`（只读环境请改到可写路径） |
| `HOST` / `PORT` | 监听地址与端口 | `127.0.0.1:8000`（容器里要设 `0.0.0.0`） |

**密钥优先级**：环境变量 > `.env` > `server/keys.json`。三个文件都不进仓库。

## 知乎开放平台能力

| 能力 | 接口 | 本项目用法 |
| --- | --- | --- |
| 知乎搜索 | `GET /api/v1/content/zhihu_search` | 对话引用、节点资料 |
| 热榜 | `GET /api/v1/content/hot_list` | 侧边栏热榜、话题灵感 |
| 直答 | `POST /v1/chat/completions`（OpenAI 兼容，SSE） | 点节点生成学习路径 |
| 用户数据 | `GET /api/v1/user/{contents,followees,collections}` | 收藏夹归档、关注与创作 |
| OAuth | `openapi.zhihu.com/authorize` + `/access_token` | 知乎账号登录（当前 mock 可演示） |

⚠️ **额度很紧**（实测：搜索 10 次、热榜 2 次、直答 2 次、用户数据 1000 次），所以后端做了三层保护：

| 机制 | 行为 |
| --- | --- |
| 结果缓存 | 搜索 10 分钟、热榜 5 分钟、直答按问题 30 分钟 |
| 限流冷却 | 收到 `30001` 冷却 60 秒，期间用缓存/示例数据 |
| 后台限流 | 聊天里"顺带查资料"每天最多 `ZHIHU_DAILY_CAP` 次（默认 30），用户主动搜索不受限 |

`GET /quota` 可以看到每个能力是 `ready` 还是 `未配置`、最近一次失败原因、缓存与冷却状态。

## 部署

| 目标 | 说明 | 文档 |
| --- | --- | --- |
| **知乎 AI Works** | 官方渠道，需实名；源码发布，≤ 50 MiB | [docs/aiworks-deploy.md](docs/aiworks-deploy.md) |
| **腾讯云 CloudBase** | 云托管容器，含 `Dockerfile`；`HOST=0.0.0.0`、端口 8080 | [docs/cloudbase-deploy.md](docs/cloudbase-deploy.md) |
| **任意 Node 主机** | `node server/index.js`，反代需关缓冲（SSE） | 见上两份文档的排错章节 |

生成的部署包根目录即项目根（`package.json` 的 `start` 指向 `node server/index.js`），压缩包内路径使用正斜杠，可在 Linux 容器直接解压。

## VS Code 插件

安装：扩展面板 → `Install from VSIX…`，或 `code --install-extension liukanshan-copilot-0.2.2.vsix`。

| 命令 | 入口 |
| --- | --- |
| 问看山：解释选中代码 / 解读整个文件 / 立即巡检 | 编辑器右键、命令面板 |
| 让看山解释这个问题 | 波浪线上的灯泡 |
| 搜知乎：查这个问题 | 右键（选区自动作为搜索词） |
| 知乎直答这个知识点 | 侧边栏节点菜单（流式写入右侧 Markdown） |
| 生成 / 刷新学习路线、标记掌握度 | 命令面板、侧边栏标题栏与节点行内 |
| 查看后端状态与额度、打开桌宠 | 命令面板、状态栏 |

**配置**：`liukanshan.backendUrl`（默认 `http://127.0.0.1:8000`）、`liukanshan.shareCode`（部署在需要分享码的平台时填）、`autoCheckOnSave`、`diagnosticsOnSave`、`debounceMs`、`maxCodeChars`、`ignoreGlobs`。

## 项目结构

```
index.html              Web 体验版（桌面端共用同一份页面）
main.js                 Electron 主进程（窗口、拖拽、缩放）
server/
  index.js              全部 HTTP 路由（37 条）
  config.js             配置与密钥加载（env > .env > keys.json）
  tree.js               技能树：增删改、掌握度、复习调度
  state.js              状态持久化（JSON 文件 + 原子写）
  prompt.js             提示词编排与 AI 指令协议
  llm.js                DeepSeek / 智谱调用与演示模式
  zhihu.js              知乎能力层（缓存 / 冷却 / 降级）
  oauth.js              知乎 OAuth 与用户数据
  http-util.js          请求解析、SSE、静态文件
vendor/                 echarts / marked / dompurify（本地化，断网可用）
_test/test_server.js    后端测试（139 项）
docs/                   部署与 OAuth 接入说明
assets/                 OAuth 申请图标、README 配图
```

## 测试

```bash
node _test/test_server.js
```

覆盖：AI 指令解析（含畸形输出）、树操作与掌握度、复习到期、路径穿越拦截、全部路由、SSE 流式、知乎搜索结果归一化 / `SortBy` 重试 / 错误码、缓存与限流冷却、OAuth 授权 URL 与换 token、用户数据双凭证、`/routes` 一致性校验。

## 已知限制

- 状态存 JSON 文件：容器重启会丢学习树与进度
- 无鉴权：公网部署后任何人可调接口，演示期请注意额度
- OAuth 需要赛事页面分配的 App ID / App Key 才能真实联调，当前为 mock 流程
- SSE 在部分网关会被缓冲，必要时可退回非流式 `/chat`

## License

[MIT](LICENSE)

---

感谢知乎开放平台提供的能力支持，以及刘看山这只认真陪练的小狐狸。
