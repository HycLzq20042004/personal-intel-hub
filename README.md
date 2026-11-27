# 个人情报中心（Personal Intelligence Center）

> 「少一些信息噪声，多一点值得关注。」

一款纯本地运行的降噪个人情报雷达，基于 **Node.js 24 ESM + 内置 `node:sqlite` + Cheerio + fast-xml-parser** 构建，不依赖云端、不连接 AgentScope、不产生付费 AI 调用，也不会安装系统常驻服务。

## 快速启动

1. **双击启动（推荐）**：直接双击根目录的 `打开个人情报中心.cmd`，服务启动后会自动在浏览器打开 `http://127.0.0.1:8765`。
2. **命令行启动**：
   ```bash
   npm run open   # 启动本地服务并自动打开浏览器（若已在运行则直接复用）
   npm start      # 仅启动本地服务
   ```

## 核心功能

- **多类型公开来源管理**：支持 GitHub Releases、RSS / Atom、普通公开网页正文监测与受限平台手动关注入口，输入网址实时自动识别类型。
- **低噪与证据驱动**：
  - 遵循 `robots.txt`（RFC 9309 严格匹配，防 ReDoS）与 SSRF 内网地址屏蔽。
  - 支持流式解压（`gzip` / `deflate` / `br`）与解压后体积上限防护。
  - 普通网页发生实质更新（过滤微小样式变动）后自动重置未读并按版本发出通知。
  - 截止日期必须附带核实来源链接，未来 72 小时自动按紧急度排序提醒。
- **浏览器交互体验**：
  - 首页概览、情报列表（关键词搜索 `/` 快捷键、标签点击筛选、分类与状态筛选、一键全部已读）、详情页原地标注（支持手动升级 `P0` 与补录截止日期）、通知抽屉、运行诊断与一键导出本地 JSON 备份。
  - 支持「一键检查已启用来源」及手动「立即重试」打破偶发网络退避，且后台周期检查与前台手动操作并发隔离。

## 可选本地配置

- **Clash / 代理 Fake-IP 兼容**：项目内置 `config.json` 已开启 `encryptedDnsFallback: true`，仅当系统 DNS 返回 Fake-IP（`198.18.0.0/15` 或 `2001:2::/48`）时通过固定 `1.1.1.1` Cloudflare DoH 解析公网 IP。
- **提升 GitHub API 配额（可选）**：匿名 GitHub API 共享出口 IP 为 60 次/小时；如需提升至 5,000 次/小时，可设置环境变量 `GITHUB_TOKEN`，或在根目录新建不会被 Git 追踪的 `config.local.json`：
  ```json
  {
    "githubToken": "github_pat_你的只读Token"
  }
  ```

## 常用环境变量

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `PIC_PORT` | `8765` | 本地监听端口（不可为 `5189`） |
| `PIC_DATA_DIR` | `./data` | SQLite 数据目录 |
| `PIC_SEED` | `1` | 设为 `0` 时首次启动不写入 15 个默认来源 |
| `PIC_SCHEDULE` | `1` | 设为 `0` 时关闭后台周期检查 |
| `GITHUB_TOKEN` | 空 | 可选 GitHub 只读 Token（仅发往 `api.github.com`） |

## 测试与验收

```bash
npm test                                    # 运行全部单元与 API 集成测试
npm run test:live                           # 运行真实联网采集验收（输出 evidence/live.json）
npm run test:browser                        # 运行真实网络下的 Playwright/Edge E2E 验收
PIC_BROWSER_FIXTURE=1 npm run test:browser  # 运行隔离模拟网络下的浏览器 E2E 验收
```
