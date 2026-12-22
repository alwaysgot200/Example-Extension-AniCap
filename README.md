# Example-Extension-AniCap

增值税发票批量自动化查验 Chrome 扩展（Manifest V3）：支持多个 PDF/OFD 官网导入查验、单个 Excel 批量查验、验证码自动识别、错误图片归档、正确发票整标签截图与可下载报告。

## 使用方式

1. 点击浏览器工具栏中的扩展图标，弹出操作面板；
2. 选择「多个 PDF / OFD 文件」或「单个 Excel 文件」；
3. 点击「开始查验」提交后，弹窗自动关闭并打开税局官网查验标签页；
4. 扩展在官网标签页中自动完成导入解析 / 填表 / 验证码识别 / 结果判定 / 截图 / 关闭弹窗；
5. 整批完成后自动关闭官网标签页，自动下载 CSV + JSON 报告到 `AniCap-captcha/reports/`，并**单独弹出一个结果窗口**，展示汇总、逐条验证结果/验证日期时间/验证结论，可再次下载 CSV / JSON 报告；
6. 再次点击扩展图标可查看最近任务状态，并点击「下载报告」重新下载最近报告。

## 功能

- **PDF / OFD 批量导入**：一次选择多个 PDF/OFD（单个 ≤500KB），逐个调用官网「导入」按钮，由官网自动解析并填写表单；点击「导入」后 3 秒内未出现「价税合计」即判定解析失败并继续下一文件。
- **Excel 批量查验**：下载模板填写「发票号码 / 开票日期 / 价税合计」，逐行填写官网表单并自动查验；支持负数金额、多种日期格式。
- **验证码识别**：调用打码平台 CT-0001；识别错误时归档错误图片到 `AniCap-captcha/corrections/` 并重试，连续 10 次失败中止整批。
- **结果判定与截图**：验证码正确弹出「发票详情」后，不含「经查验，发票信息不一致」判定正确并整标签截图到 `AniCap-captcha/invoices/`；否则判定不一致。处理完自动关闭弹窗。
- **报告**：整批结束生成 `AniCap-captcha/reports/report_<时间码>.csv/.json`，含验证日期时间、验证结论等列，可在弹窗再次下载。
- **无悬浮菜单**：不再向税局页面注入悬浮球/悬浮面板；全部交互通过扩展图标弹窗完成，官网标签页只负责自动化执行。

## 环境配置

扩展后台按 `config/prod.json` → `config/dev.json` 顺序加载配置：

| 文件 | 环境 | API 地址 | 调用方式 |
| --- | --- | --- | --- |
| `config/dev.json` | 开发 | `http://192.168.1.27` | `POST /api/v1/captcha/models/CT-0001/test`（公开测试端点，无需 API Key） |
| `config/prod.json` | 生产 | `https://rpa.80fafa.com/api/v1` | `POST /api/v1/captcha/solve`，`X-Api-Key`（PTA 专用 Key） |

- 仓库中的 `config/prod.json` 只是模板（`apiKey` 为 `__PTA_KEY__`）；未注入真实密钥时后台自动回退到开发配置。
- 生产环境真实 `config/prod.json` 由 GitHub Actions 生成，**不提交到代码库**。
- 生产密钥保存在私有 Secrets 仓 `alwaysgot200/Secrets` 的 `ci/AnitCap-deploy.env`：
  - `API_URL=https://rpa.80fafa.com/api/v1`
  - `PTA_KEY=mk_live_...`（生产专用 API Key，scope `captcha:solve,captcha:balance`）

## 本地开发

1. 在 Chrome 打开 `chrome://extensions`，开启「开发者模式」。
2. 点击「加载已解压的扩展程序」，选择本目录。
3. 打开 `https://inv-veri.chinatax.gov.cn/fpcygzfw/national-invoice-check`，点击悬浮球或工具栏图标打开面板。
4. 开发模式直接使用 `config/dev.json`（192.168.1.27）。

## 生产构建（GitHub Actions）

工作流：`.github/workflows/build-prod.yml`

- 触发：推送 `vX.Y.Z` tag，或在 Actions 页面手动 Run workflow。
- 读取本仓 Actions Secret `SECRETS_REPO_PAT`（只读私有 Secrets 仓），稀疏拉取 `ci/AnitCap-deploy.env`。
- 执行 `node scripts/gen-prod-config.mjs --env-file secrets-store/ci/AnitCap-deploy.env --out config/prod.json` 生成生产配置。
- 校验后按 tag 固定 `manifest.json` 版本，打包 `dist/AniCap-vX.Y.Z.zip` 并上传 Artifact（保留 7 天）。

本地生成生产配置（需要 Secrets 仓权限）：

```bash
node scripts/gen-prod-config.mjs --env-file ../Secrets/ci/AnitCap-deploy.env --out config/prod.json
```

> 安全提示：生产 `config/prod.json` 含 PTA_KEY，禁止提交到 Git；公开仓库的 Artifact 请谨慎分享，必要时将仓库改为私有或改为私有渠道分发生产包。

## 目录结构

```
manifest.json          MV3 清单（action.default_popup）
popup.html/css/js      扩展图标弹窗：选择 PDF/OFD 或 Excel、启动任务、查看进度与下载报告
result.html/css/js     任务完成后单独弹出的结果窗口：汇总、明细表、截图/错误说明与报告下载
background.js          配置加载、任务队列/官网标签生命周期、验证码 API 代理、临时保存/归档、截图、报告与模板下载
content.js             官网页面自动化：导入解析、Excel 解析、填表、验证码、结果判定、截图请求（无悬浮 UI）
config/dev.json        开发环境配置（入库）
config/prod.json       生产环境配置模板（CI 注入覆盖）
scripts/gen-prod-config.mjs  从 Secrets env 生成生产配置
assets/                图标与 Excel 模板
vendor/                SheetJS（Excel 解析）
.github/workflows/     生产构建 CI
```
