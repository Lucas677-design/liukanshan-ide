# CloudBase（云托管）部署步骤

> 结论先说：用 **云托管（CloudBase Run）**，不要用云函数、也不要用静态网站托管。
> 原因：我们是「一个 Node 进程同时提供页面和 API + SSE 流式」，云函数不支持流式返回、还有超时限制；静态托管跑不了 Node。

## 一、前置（约 10 分钟）

1. 腾讯云账号 + **实名认证**（个人可用微信/支付宝人脸）
2. 开通 **云开发 CloudBase** → 新建环境
   - 计费：选**按量计费**
   - 记下**环境 ID**（形如 `liukanshan-1a2b3c`）
3. 进入该环境 → 开通 **云托管（CloudBase Run）**

## 二、部署（控制台，最省事，不需要本地装 Docker）

1. 云托管 → **新建服务** → 服务名 `liukanshan`
2. 部署方式选 **「本地代码 / 代码包上传」** → 上传
   `D:\Liukanshan_project\_deploy\liukanshan-cloudbase.zip`（5.77 MB，含 `Dockerfile`，平台自动构建）
3. 服务配置：

| 项 | 值 |
|---|---|
| 端口 | **8080**（与 Dockerfile 一致） |
| 规格 | 最小档（0.25 核 / 0.5 GB 足够） |
| 最小实例数 | **0**（不用时不收实例费，但冷启动 3~10 秒）<br>演示当天可改 **1**（常驻，持续计费） |

4. 环境变量：

```ini
HOST=0.0.0.0                 # 镜像里已设，双保险
PORT=8080
LIUKANSHAN_DATA_DIR=/tmp/liukanshan
DEEPSEEK_KEY=...             # 可选，不填就走演示模式
ZHIHU_SECRET=...
ZHIHU_DAILY_CAP=30
```

5. 点部署 → 看构建日志 → 拿到默认域名
   `https://<服务名>-<随机串>.run.tcloudbase.com`

## 三、验证（30 秒）

```bash
curl https://<你的域名>/health     # {"status":"ok",...}
curl https://<你的域名>/routes     # total=37, hasZhihuHot=true
```

浏览器打开 `https://<你的域名>/` → 应该看到 Web 体验版 + 桌宠动画。

## 四、拿到域名之后

1. **OAuth 回调地址**就是 `https://<你的域名>/oauth/callback`（拿去赛事页面登记）
2. 插件 `liukanshan.backendUrl` 改成这个域名，重新打 vsix
3. 可以把域名换成自定义域名（云托管支持绑定 + 免费证书）

## 五、持久化（要保留学习树才需要）

容器文件系统是**临时的**，重启后 `LIUKANSHAN_DATA_DIR` 里的内容会丢。

- 演示够用 → 不用管
- 要长期保存 → 在云托管挂载 **CFS（文件存储）**，把 `LIUKANSHAN_DATA_DIR` 指到挂载点（例如 `/mnt/data`）

## 六、常见坑对照

| 现象 | 原因 | 处理 |
|---|---|---|
| 部署成功但访问 502 | 容器监听 `127.0.0.1`，健康检查打不到 | 设 `HOST=0.0.0.0`（镜像已内置） |
| 一直"启动中" | 端口和平台配置不一致 | 平台端口填 8080 |
| 启动报 `EACCES` / `EROFS` | 往只读目录写数据 | `LIUKANSHAN_DATA_DIR=/tmp/liukanshan` |
| 对话流式中断 | 网关空闲超时（默认 60s） | 长回答改用非流式 `/chat` |
| 首次访问很慢 | 最小实例数 0 的冷启动 | 演示前先打开一次预热 |

## 七、和 AI Works 的关系

- **CloudBase**：现在就能上，不依赖实名/项目审核，适合**先跑通公网访问**
- **AI Works**：比赛官方渠道，作品需要进项目广场、拿 `formal_url`
- 两者不冲突：CloudBase 当"临时/备用"域名，正式提交仍走 AI Works

## 八、命令行部署（一条命令，我帮你跑 / 或你自己跑）

### 你只需要做三件「账号侧」的事（我替不了）
1. 腾讯云注册 + **实名认证**（人脸/微信）
2. 开通云开发 → **创建环境**（按量计费，可能要绑支付方式）→ 记下**环境 ID**
3. 建一个**子账号密钥**：控制台 → 访问管理 CAM → 用户 → 新建子用户（勾「编程访问」）→ 授予 QcloudCloudBaseFullAccess → 复制 SecretId / SecretKey

### 然后（两种都行）

**A. 你自己跑：**
`powershell
cd D:\Liukanshan_project
copy .cloudbase.env.example .cloudbase.env
notepad .cloudbase.env      # 填 TENCENTCLOUD_SECRET_ID / SECRET_KEY / TCB_ENV_ID
powershell -ExecutionPolicy Bypass -File .\deploy-cloudbase.ps1
`

**B. 让我跑：** 把上面 .cloudbase.env 填好（别贴聊天里），告诉我一声，我执行同一个脚本并回报域名与健康检查结果。

### 脚本会做什么
- 	cb login --apiKeyId/--apiKey（密钥不回显）
- 	cb cloudrun deploy --env-id <你的环境> --service-name liukanshan --source _deploy\cloudbase --port 8080 --min-num 0 --max-num 2 --open-access-types PUBLIC --env-params {HOST,PORT,密钥...} --wait --json
- 从输出里解析服务域名，并打印 /health 地址

### 提醒
- 没有环境时脚本会先 env list 列出你账号下已有环境，让你填 TCB_ENV_ID
- 子账号密钥最小权限、用完即删；.cloudbase.env 已加入 .gitignore
- 云开发创建环境时可能要求选套餐/绑卡，这一步只能在控制台完成