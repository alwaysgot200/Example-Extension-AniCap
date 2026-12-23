# Ext-AntiCap

增值税发票批量自动化查验 Chrome 扩展（Manifest V3）：支持多个 PDF/OFD 官网导入查验、单个 Excel 批量查验、验证码自动识别、错误图片归档、正确发票整标签截图与可下载报告。

## 使用方式

1. 点击浏览器工具栏中的扩展图标，弹出操作面板；
2. 选择「多个 PDF / OFD 文件」或「单个 Excel 文件」；
3. 点击「开始查验」提交后，弹窗自动关闭并打开税局官网查验标签页；
4. 扩展在官网标签页中自动完成导入解析 / 填表 / 验证码识别 / 结果判定 / 截图 / 关闭弹窗；
5. 整批完成后自动关闭官网标签页，自动下载 CSV + JSON 报告到 `AntiCap-captcha/reports/`，并**单独弹出一个结果窗口**，展示汇总、逐条验证结果/验证日期时间/验证结论，可再次下载 CSV / JSON 报告；
6. 再次点击扩展图标可查看最近任务状态，并点击「下载报告」重新下载最近报告。

## 功能

- **PDF / OFD 批量导入**：一次选择多个 PDF/OFD（单个 ≤500KB），逐个调用官网「导入」按钮，由官网自动解析并填写表单，兼容增值税发票与数电发票；点击「导入」后 3 秒内未出现对应票种的完整参数即判定解析失败并继续下一文件。
- **Excel 批量查验**：下载模板填写以下两类发票（二选一），逐行填写官网表单并自动查验：
  - 增值税发票：发票代码（12 位）+ 发票号码（8 位）+ 校验码后 6 位 + 开票日期；
  - 数电发票：发票号码（20 位）+ 开票日期 + 价税合计。
  支持负数金额、多种日期格式。
- **校验码预检**：增值税发票只填写校验码后 6 位；输入后若官网出现「校验码有误！」且查验按钮禁用，直接判定为「不通过」并结束该发票，不执行验证码识别。
- **验证码识别**：调用打码平台 CT-0001；识别错误时归档错误图片到设置中配置的目录（默认 `AntiCap-captcha/corrections/`）并重试，连续 10 次失败中止整批。
- **结果判定与截图**：验证码正确弹出「发票详情」后，不含「经查验，发票信息不一致」判定正确并整标签截图到设置中配置的目录（默认 `AntiCap-captcha/invoices/`）；否则判定不一致。处理完自动关闭弹窗。校验码有误的增值税发票直接记为「不通过」，不做验证码识别与截图。
- **报告**：整批结束生成 `AntiCap-captcha/reports/report_<时间码>.csv/.json`，含发票类型、发票代码、校验码、验证日期时间、验证结论等列，可在弹窗再次下载。
- **无悬浮菜单**：不再向税局页面注入悬浮球/悬浮面板；全部交互通过扩展图标弹窗完成，官网标签页只负责自动化执行。

## 环境配置

扩展包内只包含**一个**环境配置文件（生产包只有 `config/prod.json`，开发包只有 `config/dev.json`），由配置文件本身决定生产/开发环境；开发与生产**统一走正式 API**：

| 文件 | 环境 | API 地址 | 调用方式 |
| --- | --- | --- | --- |
| `config/dev.json`（本地/开发包，**git 忽略**） | 开发 | `http://192.168.1.27` | `POST /api/v1/captcha/solve`，`X-Api-Key`（按次扣积分） |
| `config/dev.example.json`（入库模板） | 开发模板 | `http://192.168.1.27` | 复制为 `config/dev.json` 使用 |
| `config/prod.example.json`（入库模板） | 生产模板 | `https://rpa.80fafa.com` | 由 CI 生成 `config/prod.json` 打包 |
| `config/prod.json`（CI 生成，**git 忽略**） | 生产 | `https://rpa.80fafa.com` | `POST /api/v1/captcha/solve`，`X-Api-Key`（按次扣积分） |

- 扩展弹窗右上角「设置」中可编辑 `API-KEY`、服务器地址、**验证错误图片保存路径**（默认 `AntiCap-captcha/corrections`）与**验证成功截图保存路径**（默认 `AntiCap-captcha/invoices`），输入框显示当前生效配置（配置文件中非空时自动填入，为空时由用户手动填写）；保存后持久化到 `chrome.storage.local` 并立即生效（优先于打包配置文件，Chrome 扩展无法改写打包目录内的 `config/*.json`）。两个保存路径均为相对浏览器默认下载目录的相对路径（Chrome 扩展下载 API 只能写入默认下载目录，不支持绝对路径或 `..`），留空恢复程序按当前操作系统生成的默认值（Windows 默认 `%USERPROFILE%\Downloads\AntiCap-captcha\...`，macOS/Linux 默认 `~/Downloads/AntiCap-captcha/...`；浏览器实际下载目录可在 Chrome「设置 → 下载内容」中修改），默认值不写入配置文件。
- 仓库中的 `config/dev.example.json` 与 `config/prod.example.json` 都只是模板，`apiKey` 为空，**不提交真实密钥**。
- 启动批量任务前会先调用 `POST /api/v1/captcha/verify-key` 预检：
  - 未配置 Key → 提示点击扩展右上角「设置」填写 API Key，或到平台「打码器管理 → API Key 管理」创建/轮换；
  - Key 无效/过期/禁用/未开通产品 → 提示重新生成或核对权限；
  - 积分不足（低于 50）→ 提示充值；
  - 网络不通/超时 → 提示检查网络与 API 地址。
- 识别过程中遇到 401/402/403/429/5xx 或网络错误会立即中止整批并在结果窗口说明原因，不会无意义重试 10 次；单张验证码失败（如 422 图片问题）才按原逻辑归档重试。
- 真实密钥保存在私有 Secrets 仓 `alwaysgot200/Secrets`，开发与生产使用**同一套变量名** `API_BASE` / `API_URL` / `API_KEY`（环境由 `config/dev.json` / `config/prod.json` 决定）：
  - 生产文件 `ci/AnitCap-deploy.env`：`API_BASE=https://rpa.80fafa.com`、`API_URL=https://rpa.80fafa.com/api/v1`、`API_KEY=mk_live_...`（可留空）
  - 开发/测试构建文件 `backup/AnitCap-dev.env`：`API_BASE=http://192.168.1.27`、`API_URL=http://192.168.1.27/api/v1`、`API_KEY=mk_live_...`（可留空）

## 平台 API Key 管理入口

登录平台后进入 **打码器管理 → 密钥管理**（路由 `/api-key/manage`）：

- 「新建」为当前账号生成 API Key（明文仅创建时展示一次）；
- 「轮换」重新生成新 Key，旧 Key 立即失效；
- 支持禁用/启用、删除、设置 scope（求解需 `captcha:solve`，查余额/请求状态需 `captcha:read`）；
- 「用量记录」可查每次调用的扣费/退款流水；「使用说明」提供接口文档与示例。

## 本地开发

开发机可直接使用本地未入库的 `config/dev.json`（由 `config/dev.example.json` 复制，`apiKey` 可留空后在扩展「设置」中填写），后台加载仓库根目录即可；也可以生成带配置的开发包：

```powershell
# 从 Secrets 的开发变量文件注入 API_KEY 生成开发测试包（默认读取 d:/work/Secrets/backup/AnitCap-dev.env）
node scripts/build-dev.mjs --env-file d:/work/Secrets/backup/AnitCap-dev.env
```

1. 在 Chrome 打开 `chrome://extensions`，开启「开发者模式」。
2. 点击「加载已解压的扩展程序」，选择仓库根目录（需已有本地 `config/dev.json`）或 `dist/AntiCap-dev`（或解压 `dist/AntiCap-vX.Y.Z-dev.zip`）。
3. 点击浏览器工具栏扩展图标打开面板，选择 PDF/OFD 或 Excel 开始查验。

> 192.168.1.27 上的 GitLab Runner 构建同样读取 `d:/work/Secrets/backup/AnitCap-dev.env`（不要读取生产 `ci/AnitCap-deploy.env`）。

## 生产构建（GitHub Actions）

工作流：`.github/workflows/build-prod.yml`

- 触发：推送 `vX.Y.Z` tag（自动创建 GitHub Release 并上传 `AntiCap-vX.Y.Z.zip`），或在 Actions 页面手动 Run workflow（只上传 Artifact）。
- 读取本仓 Actions Secret `SECRETS_REPO_PAT`（只读私有 Secrets 仓），稀疏拉取 `ci/AnitCap-deploy.env`。
- 执行 `node scripts/gen-prod-config.mjs --env-file secrets-store/ci/AnitCap-deploy.env --out config/prod.json` 生成生产配置（读取 `API_BASE` / `API_KEY`，自动去掉 URL 末尾 `/api/v1`，避免与 `solvePath` 重复）。
- 校验后按 tag 固定 `manifest.json` 版本，打包 `dist/AntiCap-vX.Y.Z.zip` 并上传 Artifact（保留 7 天）。

本地生成生产配置（需要 Secrets 仓权限）：

```bash
node scripts/gen-prod-config.mjs --env-file ../Secrets/ci/AnitCap-deploy.env --out config/prod.json
```

> 安全提示：生产 `config/prod.json` 可能含真实 `API_KEY`，禁止提交到 Git；公开仓库的 Artifact 请谨慎分享，必要时将仓库改为私有或改为私有渠道分发生产包。

## 目录结构

```
manifest.json          MV3 清单（action.default_popup）
popup.html/css/js      扩展图标弹窗：选择 PDF/OFD 或 Excel、启动任务、查看进度与下载报告
result.html/css/js     任务完成后单独弹出的结果窗口：汇总、明细表、截图/错误说明与报告下载
background.js          配置加载、任务队列/官网标签生命周期、验证码 API 代理、临时保存/归档、截图、报告与模板下载
content.js             官网页面自动化：导入解析、Excel 解析、填表、验证码、结果判定、截图请求（无悬浮 UI）
config/dev.json        本地/开发包配置（git 忽略，不入库）
config/prod.json       生产包配置（CI 生成，git 忽略，不入库）
config/dev.example.json 开发配置模板（入库，无密钥）
config/prod.example.json 生产配置模板（入库，无密钥）
scripts/gen-prod-config.mjs  从 Secrets ci/AnitCap-deploy.env 生成生产配置
scripts/build-dev.mjs        从 Secrets backup/AnitCap-dev.env 注入 API_KEY 生成 dist/AntiCap-dev 与开发 zip
assets/                图标与 Excel 模板
vendor/                SheetJS（Excel 解析）
.github/workflows/     生产构建 CI
```
