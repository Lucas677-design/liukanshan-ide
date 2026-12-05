# AI Works 部署校准（依据官方 Skill 0.8.0 文档）

## 一、三个硬性前置（不满足会直接失败）

| 项目 | 要求 | 我们的状态 |
|---|---|---|
| **实名认证** | 源码预检返回 `allowed=false` 且 `reason_code=REAL_NAME_REQUIRED` 时，必须先完成 [实名认证](https://www.zhihu.com/authenticate/intro) | ⚠️ **需要你确认账号是否已实名** |
| **源码包体积** | `.zip`，**≤ 50 MiB** | ✅ 5.77 MB |
| **项目名称** | 去首尾空白后 ≥ 2 个 Unicode 码位 | ✅ 「刘看山 · 嵌入式 IDE 陪练」 |

## 二、启动方式（平台按 Node 工程处理）

| 项 | 我们的配置 |
|---|---|
| 启动命令 | `npm start` → `node server/index.js` |
| 端口 | 读环境变量 `PORT`（平台注入） |
| 依赖 | **零第三方依赖**，`npm install` 秒过 |
| 静态资源 | `index.html`、`vendor/`、`*.gif` 与 `server/` 同级 |

## 三、审核凭据 —— 容易被忽略

文档：正式发布时只要 `has_login=true`，就**必须提供非空测试账号和密码**。

我们的作品有「知乎登录」入口（当前是 mock）。两种做法：
- **推荐**：填表时把"需要登录"设为**否**，说明登录是可选功能（mock 演示）
- 或者准备好一个测试账号 + 密码填进去（注意：会把账号给审核人员）

## 四、发布流程与状态判定（别被 HTTP 200 骗）

1. **源码预检**：`POST /aiworks/v1/precheck` → 必须 `allowed=true`
2. **上传源码**：网页手动上传，或 uploader 的 `upload_object`（`scene_name="project_src"`、`template_name="aiworks-original-upload"`、`calculate_md5=true`）
3. **部署任务**：轮询 `GET /aiworks/v1/deploy/tasks/{deploy_task_id}`
   - 判定**看 `code` 和任务 `status`，不看 HTTP 状态码**
   - `status=success` 且返回 `preview_url` 才算预览就绪
   - `init`/`process`/`publishing` = 还在处理；`fail` = 失败；`rejected` = 被拒
4. **preview 链接只有作者登录可见**，给评委没用；正式入口是详情里的 `formal_url`
5. **正式上线判定**：编辑详情里 `source_project.active_source_release.source_release_id` 与提交回执一致，且该版本 `deploy_status=published`

## 五、我们这边的适配情况

- ✅ 手机/桌面宽度自适应（官方"建议"项，我们已满足）
- ✅ 两个中文名 GIF 已改 ASCII（避免 Linux 解压乱码）
- ✅ `package.json` 已去 `devDependencies`、`start` 指向 Node 服务
- ⚠️ 状态写 JSON 文件（容器重建丢失），演示前先建好路线
- ⚠️ 无鉴权：公网后任何人可调接口，注意知乎额度（热榜/直答各只剩 2 次，后端已加缓存）

## 六、上传前 60 秒自检

```bash
node server/index.js        # 本地起一遍
curl http://127.0.0.1:8000/routes        # 37 条，hasZhihuHot=true
curl http://127.0.0.1:8000/zhihu/hot?limit=3
```
