# 个人情报中心（Personal Intelligence Center）

> 「少一些信息噪声，多一点值得关注。」
> "Less noise, more signals worth acting on."
>
> 中文版在前，English version below.

---

## 中文版

一款纯本地运行的降噪个人情报雷达，基于 **Node.js 24 ESM + 内置 `node:sqlite` + Cheerio + fast-xml-parser** 构建，默认关闭 AI 分析，不连接 AgentScope，也不会安装系统常驻服务。

### 快速启动

1. **双击启动（推荐）**：直接双击根目录的 `打开个人情报中心.cmd`，服务启动后会自动在浏览器打开 `http://127.0.0.1:8765`。
2. **桌面快捷方式**：可运行 `powershell -ExecutionPolicy Bypass -File scripts/create-desktop-shortcut.ps1` 在 Windows 桌面创建快捷方式。
3. **命令行启动**：
   ```bash
   npm run open   # 启动本地服务并自动打开浏览器（若已在运行则直接复用）
   npm start      # 仅启动本地服务
   ```

### 核心功能

- **多类型公开来源管理**：支持 GitHub Releases、RSS / Atom、普通公开网页正文监测与受限平台手动关注入口，输入网址实时自动识别类型。
- **低噪与证据驱动**：
  - 遵循 `robots.txt`（RFC 9309 严格匹配，防 ReDoS）与 SSRF 内网地址屏蔽。
  - 支持流式解压（`gzip` / `deflate` / `br`）与解压后体积上限防护。
  - 普通网页发生实质更新（过滤微小样式变动）后自动重置未读并按版本发出通知。
  - 截止日期必须附带核实来源链接，未来 72 小时自动按紧急度排序提醒。
- **浏览器交互体验**：
  - 首页概览、情报列表（关键词搜索 `/` 快捷键、标签点击筛选、分类与状态筛选、一键全部已读）、详情页原地标注（支持手动升级 `P0` 与补录截止日期）、通知抽屉、运行诊断与一键导出本地 JSON 备份。
  - 支持「一键检查已启用来源」及手动「立即重试」打破偶发网络退避，且后台周期检查与前台手动操作并发隔离。

### v1.3.0 情报分析与推荐配置

- 首次升级自动将旧库迁移到版本 2。在「情报源与设置 → 检查推荐配置差异」核对并勾选来源，选择同步周期、通知或两者。HKPC Careers 推荐 180 分钟。保存后可再打开差异弹窗核对。
- 在「配置 AI 分析」填写兼容 Chat Completions 和严格 JSON Schema 的 Base URL（通常以 /v1 结尾）、模型与 Key。公网服务使用 HTTPS，本机服务可显式指定 127.0.0.1、localhost 或 [::1] 与端口。启用后可测试连接再保存。测试也占用一次配额。
- 个人关注偏好可选。Key 与偏好保存在 Git 忽略的 config.local.json 中，设置页可替换或清除。分析会把条目标题、正文节选及偏好发给该服务。实际计费由服务商决定。本机无鉴权服务可填该服务接受的占位 Key。未配置时不发请求。
- 默认手动触发，同时最多两项，本地自然日默认 50 次。可开启新条目自动分析。失败请求计入当日配额。诊断页可查看用量、成功与失败数。
- 列表支持多词 AND、按发现时间／截止／AI 分数排序、AI 高分与待分析筛选。勾选或按筛选批量分析，每批最多 20 条。详情中可单独采纳 P0 或标签。原始采集内容与核实截止日期单独展示。
- 列表可导出当前筛选的全部 Markdown 简报。诊断页支持恢复 1.2.0 旧备份与 1.3.0 AI 分析字段。页面底部可切换主题。

### v1.2.0 本地操作

- **恢复备份**　在「运行诊断」选择备份 JSON，点击「执行导入」。`GET /api/export` 包含所有条目、归属、修改历史以及已读和已删除的通知。`POST /api/import` 接受 32 MiB 以内的导出文件，字段或关联错误会整批撤销。本机已有来源和条目的配置、收藏、分类及已读状态优先。旧版导出文件只能恢复当时实际导出的记录。
- **列表批处理**　勾选条目或全选本页，选择「批量标已读」「批量收藏」「批量忽略」。作用范围可改为「当前筛选全部」，覆盖所有分页。`POST /api/items/batch` 接受 `{"action":"mark_read","filter":{"category":"科研技术","filter":"unread","q":""}}`，或用 `ids` 数组替换 `filter`。支持 `mark_read`、`favorite`、`unfavorite`、`ignore`。标已读和忽略会同步处理关联未读通知。
- **安全停止**　在「运行诊断」点击「安全停止本地服务」并二次确认，或双击 `停止个人情报中心.cmd`。命令行可运行 `npm run stop` 或 `node scripts/stop-server.mjs 8765`，支持 `PIC_PORT`。脚本连接回环地址，核对应用标识，取得会话 Token 后调用 `POST /api/shutdown`。HTTP 202 表示服务已接受请求，随后完成在途检查与数据库收尾。

上述写接口沿用 Host、Origin、JSON Content-Type 与 `X-Local-Token` 校验。浏览器测试默认清理 SQLite、截图和结果文件；如需保留浏览器证据，可设置 `PIC_EVIDENCE_DIR` 为专用输出目录。

### 项目目录结构

```text
personal-intel-hub/
├─ server.mjs                        # 本地 HTTP API 与静态资源服务入口
├─ config.json                       # 默认运行配置（含 Fake-IP DoH 兜底开关）
├─ package.json                      # 项目依赖与脚本（Node.js >= 24）
├─ 打开个人情报中心.cmd               # Windows 双击启动入口
├─ src/
│  ├─ collectors.mjs                 # GitHub Releases / RSS / 网页采集器
│  ├─ extractors.mjs                 # HKSTP JSON、招聘表格、Imperial JSON、HKU TEC 活动与截止日期
│  ├─ network.mjs                    # 安全网络请求、SSRF 防护、DoH 与流式解压
│  ├─ robots.mjs                     # RFC 9309 robots.txt 解析与匹配
│  ├─ service.mjs                    # 调度、去重、通知与业务编排
│  ├─ store.mjs                      # 内置 node:sqlite 持久化存储层
│  └─ defaults.mjs                   # 默认预置来源与初始配置
├─ public/
│  ├─ index.html                     # 单页前端界面
│  ├─ app.js                         # 交互逻辑（搜索、筛选、标注、备份）
│  └─ style.css                      # 页面样式
├─ scripts/
│  ├─ launch-browser.mjs             # 启动/复用本地服务并拉起浏览器
│  ├─ open-intel-center.vbs          # 无黑窗启动封装
│  ├─ create-desktop-shortcut.ps1    # Windows 桌面快捷方式生成脚本
│  └─ intel-center.ico               # 应用图标
└─ tests/
   ├─ core.test.mjs                  # 单元与 API 集成测试
   ├─ live.mjs                       # 真实联网采集验收
   └─ browser.mjs                    # Playwright / Edge 浏览器 E2E 验收
```

### 运行维护

首次升级时，SQLite 事务按 `meta.migration_version` 迁移可识别的初始默认配置。已编辑来源保留原设置。启动时会将中断的 `checking` 按历史结果复位，原因可在「运行诊断」查看。
启动执行 PASSIVE checkpoint，正常停服先停调度并等待检查与 HTTP 收尾（最多 15 秒），再执行 TRUNCATE checkpoint 并关闭 SQLite。运行中复制数据库时须使用一致性备份，WAL 模式的离线副本需同时保留主文件、`-wal` 和 `-shm`。
网页优先解析官方结构化列表及页面声明的订阅，再使用正文快照。HKU TEC 活动按规范网址和标题去重。robots.txt 的 4xx 视为无规则，200 HTML 疑似拦截页时暂停自动采集。过期条目保留详情与收藏入口。

### 可选本地配置

- **Clash / 代理 Fake-IP 兼容**：项目内置 `config.json` 已开启 `encryptedDnsFallback: true`，仅当系统 DNS 返回 Fake-IP（`198.18.0.0/15` 或 `2001:2::/48`）时通过并发请求固定地址 Cloudflare `1.1.1.1` 与阿里 `223.5.5.5`，采用首个验证通过的公网解析结果。
- **提升 GitHub API 配额（可选）**：匿名 GitHub API 共享出口 IP 为 60 次/小时；如需提升至 5,000 次/小时，可设置环境变量 `GITHUB_TOKEN`，或在根目录新建不会被 Git 追踪的 `config.local.json`：
  ```json
  {
    "githubToken": "github_pat_你的只读Token"
  }
  ```

### 常用环境变量

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `PIC_PORT` | `8765` | 本地监听端口（不可为 `5189`） |
| `PIC_DATA_DIR` | `./data` | SQLite 数据目录 |
| `PIC_SEED` | `1` | 设为 `0` 时首次启动不写入 15 个默认来源 |
| `PIC_SCHEDULE` | `1` | 设为 `0` 时关闭后台周期检查 |
| `GITHUB_TOKEN` | 空 | 可选 GitHub 只读 Token（仅发往 `api.github.com`） |

### 测试与验收

```bash
npm test                                    # 运行全部单元与 API 集成测试
npm run test:live                           # 运行真实联网采集验收（输出 evidence/live.json）
npm run test:browser                        # 运行真实网络下的 Playwright/Edge E2E 验收
PIC_BROWSER_FIXTURE=1 npm run test:browser  # 运行隔离模拟网络下的浏览器 E2E 验收
```

---

## English Version

**Personal Intelligence Center** (`personal-intel-hub`) is a standalone, local-first personal signal radar built with **Node.js 24 ESM + built-in `node:sqlite` + Cheerio + fast-xml-parser**. Collection and storage run locally. Optional AI analysis sends selected content and reading preferences to the configured provider. AI is disabled by default. There is no AgentScope dependency or background OS service.

### Quick Start

1. **Double-click on Windows (recommended)**: Run `打开个人情报中心.cmd` in the project root to start the server and open `http://127.0.0.1:8765` automatically.
2. **Desktop Shortcut**: Run `powershell -ExecutionPolicy Bypass -File scripts/create-desktop-shortcut.ps1` to generate a Windows desktop shortcut.
3. **CLI**:
   ```bash
   npm run open   # Start (or reuse) the local server and open the browser
   npm start      # Start the local server only
   ```

### Core Features

- **Multi-Source Monitoring**: Supports GitHub Releases, RSS / Atom feeds, public web-page content monitoring, and manual watchlists for restricted platforms, with automatic source-type detection.
- **Low-Noise & Evidence-Driven**:
  - Enforces `robots.txt` (strict RFC 9309 matching with ReDoS protection) and SSRF private-network blocking.
  - Streaming decompression (`gzip` / `deflate` / `br`) with decompressed size caps.
  - Detects substantive web-page updates (filtering out minor styling churn), resets unread status, and emits versioned notifications.
  - Deadlines require verified source links and are sorted by urgency within the next 72 hours.
- **Browser UI**:
  - Overview dashboard, searchable/filterable feed (`/` search shortcut, tag/category/status filters, mark-all-read), in-place annotations (`P0` escalation & deadline entry), notification drawer, diagnostics, and one-click JSON backup export.
  - Concurrent isolation between background polling and manual "Check Enabled" / "Retry Now" actions.

### Optional Local Configuration

- **Clash / Proxy Fake-IP Compatibility**: `config.json` enables `encryptedDnsFallback: true` to fall back to pinned Cloudflare (`1.1.1.1`) and AliDNS (`223.5.5.5`) resolvers only when system DNS returns a Fake-IP (`198.18.0.0/15` or `2001:2::/48`).
- **Higher GitHub API Rate Limit**: Set `GITHUB_TOKEN` or create an untracked `config.local.json` with `{ "githubToken": "github_pat_..." }` to raise the GitHub API limit from 60/hr to 5,000/hr.

### Testing & Verification

```bash
npm test                                    # Unit and API integration tests
npm run test:live                           # Live network collection verification (writes evidence/live.json)
npm run test:browser                        # Playwright/Edge E2E verification against live network
PIC_BROWSER_FIXTURE=1 npm run test:browser  # Isolated fixture-based browser E2E verification
```
