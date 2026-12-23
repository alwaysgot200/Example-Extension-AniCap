/**
 * AntiCap 批量自动化发票查验后台：
 *   1. 加载扩展包内唯一的配置文件（config/prod.json 或 config/dev.json），
 *      统一调用正式验证码 API（POST /api/v1/captcha/solve，X-Api-Key 鉴权、按次扣积分），
 *      避免 https 页面混合内容拦截；API Key 优先取「设置」中保存的值，
 *      未保存时使用配置文件中的 apiKey（可留空，由用户手动填写）；启动前先校验 Key 与积分余额；
 *   2. 提交识别前把验证码图片按「颜色参数_时间码.png」临时保存到
 *      下载目录/AntiCap-captcha/tmp/；
 *   3. 验证码失败（捕捉到错误 toast）时，把该图片与错误信息归档到设置中配置的目录
 *      （默认 下载目录/AntiCap-captcha/corrections/），供人工校正；成功则清理临时图片；
 *   4. 正确发票整标签截图保存到设置中配置的目录（默认 下载目录/AntiCap-captcha/invoices/）；
 *   5. 批量查验报告（CSV + JSON）保存到 下载目录/AntiCap-captcha/reports/；
 *   6. 下载 Excel 批量查验模板到 下载目录/AntiCap-captcha/templates/。
 */
const DOWNLOAD_ROOT = 'AntiCap-captcha';
const TEMP_DIR = `${DOWNLOAD_ROOT}/tmp`;
const DEFAULT_CORRECTION_DIR = `${DOWNLOAD_ROOT}/corrections`;
const DEFAULT_INVOICE_DIR = `${DOWNLOAD_ROOT}/invoices`;
const REPORT_DIR = `${DOWNLOAD_ROOT}/reports`;
const TEMPLATE_DIR = `${DOWNLOAD_ROOT}/templates`;
const PENDING_PREFIX = 'anicapPending:';
const OFFICIAL_URL = 'https://inv-veri.chinatax.gov.cn/fpcygzfw/national-invoice-check';
const JOB_STATE_KEY = 'anicapJobState';
const ACTIVE_JOB_KEY = 'anicapActiveJob';
const LAST_REPORT_KEY = 'anicapLastReport';
// 打包产物只包含一个环境配置文件：生产包只有 config/prod.json，开发包只有 config/dev.json
const CONFIG_FILES = ['config/prod.json', 'config/dev.json'];
const SETTINGS_KEY = 'anicapSettings';
const DEFAULT_CONFIG = {
  env: 'development',
  apiBase: 'http://192.168.1.27',
  apiKey: '',
  authHeader: 'X-Api-Key',
  solveMode: 'solve',
  solvePath: '/api/v1/captcha/solve',
  modelCode: 'CT-0001',
  typeHint: 'text'
};
const SOLVE_COST_POINTS = 50;
let activeConfig = null;

function normalizeConfig(raw) {
  if (!raw || typeof raw !== 'object') return null;
  let apiBase = String(raw.apiBase || '').trim().replace(/\/+$/, '');
  // 允许配置写网关根地址或带 /api/v1；统一成根地址，避免与 solvePath 重复拼接
  apiBase = apiBase.replace(/\/api\/v1$/i, '');
  if (!apiBase) return null;
  const rawKey = String(raw.apiKey || '').trim();
  // apiKey 可留空：留空时由用户在扩展「设置」中手动填写；占位符同样按空处理
  const apiKey = rawKey.startsWith('__') ? '' : rawKey;
  const solveMode = String(raw.solveMode || '').trim() || (String(raw.solvePath || '').includes('/solve') ? 'solve' : 'test');
  const modelCode = String(raw.modelCode || 'CT-0001').trim() || 'CT-0001';
  const solvePath =
    String(raw.solvePath || '').trim() ||
    (solveMode === 'solve' ? '/api/v1/captcha/solve' : `/api/v1/captcha/models/${modelCode}/test`);
  return {
    env: String(raw.env || (solveMode === 'solve' ? 'production' : 'development')),
    apiBase,
    apiKey,
    authHeader: String(raw.authHeader || 'X-Api-Key'),
    solveMode,
    solvePath,
    modelCode,
    typeHint: String(raw.typeHint || 'text')
  };
}

async function loadConfigFile() {
  if (activeConfig) return activeConfig;
  for (const file of CONFIG_FILES) {
    try {
      const resp = await fetch(chrome.runtime.getURL(file), { cache: 'no-store' });
      if (!resp.ok) continue;
      const config = normalizeConfig(await resp.json());
      if (config) {
        activeConfig = config;
        return activeConfig;
      }
    } catch {
      // 配置文件不存在或格式异常时继续查找
    }
  }
  activeConfig = normalizeConfig(DEFAULT_CONFIG);
  return activeConfig;
}

function normalizeApiBase(value) {
  let apiBase = String(value || '').trim().replace(/\/+$/, '');
  apiBase = apiBase.replace(/\/api\/v1$/i, '');
  if (!/^https?:\/\//i.test(apiBase)) return '';
  return apiBase;
}

/**
 * 归一化扩展可写的保存目录：必须是相对浏览器默认下载目录的相对路径。
 * 空字符串返回 ''（调用方使用默认目录）；非法路径返回 null。
 */
function normalizeDownloadDir(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  if (/^[\\/]/.test(raw) || /^[A-Za-z]:/.test(raw)) return null;
  if (raw.includes('..')) return null;
  const parts = raw
    .replace(/\\/g, '/')
    .split('/')
    .map(part => part.trim())
    .filter(Boolean);
  if (!parts.length) return null;
  const joined = parts.join('/');
  if (/[<>:"|?*\u0000-\u001f]/.test(joined)) return null;
  return joined;
}

async function getStoredSettings() {
  try {
    const stored = await chrome.storage.local.get(SETTINGS_KEY);
    const settings = stored?.[SETTINGS_KEY];
    if (settings && typeof settings === 'object') return settings;
  } catch {
    // 读取设置失败时按未保存处理
  }
  return null;
}

async function loadConfig() {
  const base = await loadConfigFile();
  const settings = await getStoredSettings();
  const storedApiBase = settings && typeof settings.apiBase === 'string' ? normalizeApiBase(settings.apiBase) : '';
  const storedApiKey = settings && typeof settings.apiKey === 'string' ? settings.apiKey.trim() : null;
  const correctionDir = normalizeDownloadDir(settings?.correctionDir) || DEFAULT_CORRECTION_DIR;
  const invoiceDir = normalizeDownloadDir(settings?.invoiceDir) || DEFAULT_INVOICE_DIR;
  return {
    ...base,
    apiBase: storedApiBase || base.apiBase,
    apiKey: storedApiKey !== null ? storedApiKey : base.apiKey,
    correctionDir,
    invoiceDir
  };
}

async function saveSettings(message) {
  const apiBase = normalizeApiBase(message?.apiBase);
  if (!apiBase) {
    return { ok: false, error: '服务器地址格式不正确（需以 http:// 或 https:// 开头）' };
  }
  const apiKey = String(message?.apiKey ?? '').trim();
  if (apiKey && !/^mk_live_[A-Za-z0-9_-]+$/.test(apiKey)) {
    return { ok: false, error: 'API Key 格式不正确（应以 mk_live_ 开头）' };
  }
  const correctionDir = normalizeDownloadDir(message?.correctionDir);
  if (correctionDir === null) {
    return { ok: false, error: '验证错误图片保存路径格式不正确（须为默认下载目录下的相对路径，不能使用绝对路径或 ..）' };
  }
  const invoiceDir = normalizeDownloadDir(message?.invoiceDir);
  if (invoiceDir === null) {
    return { ok: false, error: '验证成功截图保存路径格式不正确（须为默认下载目录下的相对路径，不能使用绝对路径或 ..）' };
  }
  const resolvedCorrectionDir = correctionDir || DEFAULT_CORRECTION_DIR;
  const resolvedInvoiceDir = invoiceDir || DEFAULT_INVOICE_DIR;
  await chrome.storage.local.set({
    [SETTINGS_KEY]: {
      apiBase,
      apiKey,
      correctionDir: resolvedCorrectionDir,
      invoiceDir: resolvedInvoiceDir
    }
  });
  return {
    ok: true,
    apiBase,
    apiKey,
    correctionDir: resolvedCorrectionDir,
    invoiceDir: resolvedInvoiceDir
  };
}

function extractApiMessage(payload, fallbackText = '', status = 0) {
  return String(
    payload?.message ||
      payload?.msg ||
      payload?.error ||
      payload?.data?.message ||
      payload?.detail?.message ||
      fallbackText.slice(0, 300) ||
      `HTTP ${status}`
  );
}

function mapApiStatusError(status, message) {
  const detail = message && message !== `HTTP ${status}` ? `（${message}）` : '';
  if (status === 401) {
    return { fatal: true, code: 'INVALID_API_KEY', error: `API Key 缺失或无效，请到平台「API Key 管理」重新生成/轮换${detail}` };
  }
  if (status === 402) {
    return { fatal: true, code: 'INSUFFICIENT_POINTS', error: `积分不足，请充值后再试${detail}` };
  }
  if (status === 403) {
    return { fatal: true, code: 'FORBIDDEN_API_KEY', error: `API Key 无效、已过期、已禁用、缺少权限或未开通打码器产品，请到平台「API Key 管理」核对或重新生成${detail}` };
  }
  if (status === 429) {
    return { fatal: true, code: 'RATE_LIMITED', error: `打码接口调用过于频繁或并发超限，请稍后重试${detail}` };
  }
  if (status >= 500) {
    return { fatal: true, code: 'SERVICE_UNAVAILABLE', error: `打码服务暂时不可用，请稍后重试${detail}` };
  }
  return { fatal: status !== 422 && status !== 409, code: String(status), error: message || `HTTP ${status}` };
}

async function fetchApi(url, options, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function verifyApiKey(config) {
  if (!config?.apiKey || config.apiKey.startsWith('__')) {
    return {
      ok: false,
      code: 'NO_API_KEY',
      error: '未配置 API Key：请点击扩展右上角「设置」填写 API Key，或登录平台 → 打码器管理 → API Key 管理创建/轮换密钥'
    };
  }
  const url = `${config.apiBase}/api/v1/captcha/verify-key`;
  let resp;
  try {
    resp = await fetchApi(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [config.authHeader || 'X-Api-Key']: config.apiKey
        },
        body: '{}'
      },
      10000
    );
  } catch (err) {
    const reason = err?.name === 'AbortError' ? '请求超时' : '网络不通或服务器不可达';
    return {
      ok: false,
      code: 'NETWORK_ERROR',
      error: `无法连接打码服务（${reason}）：请检查网络与 API 地址后重试`
    };
  }
  const text = await resp.text();
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    // 非 JSON 响应保留原文
  }
  if (!resp.ok) {
    const mapped = mapApiStatusError(resp.status, extractApiMessage(payload, text, resp.status));
    return { ok: false, ...mapped };
  }
  const data = payload?.data && typeof payload.data === 'object' ? payload.data : payload;
  if (data?.ok === false) {
    return { ok: false, code: 'INVALID_API_KEY', error: 'API Key 校验失败，请到平台「API Key 管理」重新生成/轮换' };
  }
  const balance = Number(data?.points_balance);
  if (Number.isFinite(balance) && balance < SOLVE_COST_POINTS) {
    return {
      ok: false,
      code: 'INSUFFICIENT_POINTS',
      error: `积分不足：当前余额 ${balance} 积分，单次识别需要 ${SOLVE_COST_POINTS} 积分，请充值后再试`
    };
  }
  return { ok: true, balance: Number.isFinite(balance) ? balance : null, cost: SOLVE_COST_POINTS };
}

async function solveCaptcha(imageB64, color) {
  const config = await loadConfig();
  if (!config.apiKey || config.apiKey.startsWith('__')) {
    return {
      ok: false,
      fatal: true,
      code: 'NO_API_KEY',
      error: '未配置 API Key：请点击扩展右上角「设置」填写 API Key，或登录平台 → 打码器管理 → API Key 管理创建/轮换密钥'
    };
  }
  const url = `${config.apiBase}${config.solvePath}`;
  const headers = { 'Content-Type': 'application/json', [config.authHeader || 'X-Api-Key']: config.apiKey };
  const isSolve = config.solveMode === 'solve' || config.solvePath.includes('/solve');
  const body = isSolve
    ? {
        request_id: `anicap-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
        type_hint: config.typeHint || 'text',
        image_b64: sanitizeBase64(imageB64),
        options: { color: color || 'black' }
      }
    : {
        image_b64: sanitizeBase64(imageB64),
        options: { color: color || 'black' }
      };
  let resp;
  try {
    resp = await fetchApi(url, { method: 'POST', headers, body: JSON.stringify(body) }, 20000);
  } catch (err) {
    const reason = err?.name === 'AbortError' ? '请求超时' : '网络不通或服务器不可达';
    return {
      ok: false,
      fatal: true,
      code: 'NETWORK_ERROR',
      error: `无法连接打码服务（${reason}）：请检查网络与 API 地址后重试`
    };
  }
  const text = await resp.text();
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    // 非 JSON 响应保留原文，便于排障
  }
  if (!resp.ok) {
    const mapped = mapApiStatusError(resp.status, extractApiMessage(payload, text, resp.status));
    return { ok: false, status: resp.status, ...mapped, raw: payload };
  }
  const result = payload?.data?.result ?? payload?.result ?? payload?.data ?? payload;
  const answer = result?.answer ?? {};
  const answerText = String(answer.text ?? result?.text ?? '').trim();
  if (!answerText) {
    return { ok: false, fatal: false, error: 'API 未返回识别文字', raw: payload };
  }
  return {
    ok: true,
    text: answerText,
    confidence: result?.confidence ?? null,
    raw: payload
  };
}

function pad(value, width = 2) {
  return String(value).padStart(width, '0');
}

/** 本地时间码：YYYYMMDD-HHmmss-SSS，例如 20261222-003512-345。 */
function timeCode(date = new Date()) {
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}` +
    `-${pad(date.getMilliseconds(), 3)}`
  );
}

function safeColor(color) {
  const value = String(color || 'black').trim().toLowerCase();
  if (value === 'red' || value === 'blue' || value === 'black' || value === 'yellow') return value;
  return value.replace(/[^a-z0-9_-]/g, '') || 'unknown';
}

function safeFileName(raw, fallback = 'file') {
  const value = String(raw || '')
    .replace(/[\\/:*?"<>|\r\n\t]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  return value.slice(0, 120) || fallback;
}

function sanitizeBase64(raw) {
  let value = String(raw || '');
  if (/%[0-9a-fA-F]{2}/.test(value)) {
    try {
      value = decodeURIComponent(value);
    } catch {
      value = value.replace(/%0D|%0A/gi, '');
    }
  }
  return value.replace(/\s+/g, '');
}

function toImageDataUrl(imageB64) {
  let raw = String(imageB64 || '').trim();
  if (raw.startsWith('data:')) {
    const idx = raw.indexOf(',');
    if (idx > 0) raw = raw.slice(idx + 1);
  }
  return `data:image/png;base64,${sanitizeBase64(raw)}`;
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function textToDataUrl(text, mime) {
  return `data:${mime};base64,${bytesToBase64(new TextEncoder().encode(text))}`;
}

function toJsonDataUrl(obj) {
  return textToDataUrl(JSON.stringify(obj, null, 2), 'application/json');
}

async function downloadFile(url, filename) {
  return chrome.downloads.download({
    url,
    filename,
    conflictAction: 'overwrite',
    saveAs: false
  });
}

async function waitDownloadComplete(downloadId, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const [item] = await chrome.downloads.search({ id: downloadId });
      if (item && item.state === 'complete') return true;
      if (item && item.state === 'interrupted') return false;
    } catch {
      return false;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return false;
}

async function removeDownload(downloadId) {
  if (!downloadId) return;
  try {
    await waitDownloadComplete(downloadId);
    await chrome.downloads.removeFile(downloadId);
  } catch {
    // 文件可能尚未落盘或已被清理，忽略
  }
  try {
    await chrome.downloads.erase({ id: downloadId });
  } catch {
    // 忽略
  }
}

/** 提交识别前临时保存验证码图片：下载目录/AntiCap-captcha/tmp/<颜色>_<时间码>.png。 */
async function saveTempCaptcha(message) {
  const color = safeColor(message.color);
  const code = message.timecode || timeCode();
  const fileName = `${color}_${code}.png`;
  const tempPath = `${TEMP_DIR}/${fileName}`;
  const imageUrl = toImageDataUrl(message.image_b64);
  const downloadId = await downloadFile(imageUrl, tempPath);
  const attemptId = `${code}-${Math.random().toString(36).slice(2, 8)}`;
  await chrome.storage.local.set({
    [PENDING_PREFIX + attemptId]: {
      attemptId,
      color,
      timecode: code,
      fileName,
      tempPath,
      tempDownloadId: downloadId,
      imageUrl,
      answer: String(message.answer || ''),
      createdAt: Date.now()
    }
  });
  return { ok: true, attemptId, color, timecode: code, fileName, tempPath };
}

/**
 * 结束一次识别：
 *   success=true  → 删除临时图片；
 *   success=false → 把图片与错误信息归档到 下载目录/AntiCap-captcha/corrections/。
 */
async function finalizeCaptcha(message) {
  const key = PENDING_PREFIX + message.attemptId;
  const store = await chrome.storage.local.get(key);
  const record = store[key];
  if (!record) {
    return { ok: false, error: '未找到临时保存的验证码记录' };
  }
  if (message.success) {
    await removeDownload(record.tempDownloadId);
    await chrome.storage.local.remove(key);
    return { ok: true, moved: false };
  }

  const config = await loadConfig();
  const correctionPath = `${config.correctionDir}/${record.fileName}`;
  const imageDownloadId = await downloadFile(record.imageUrl, correctionPath);
  const meta = {
    color: record.color,
    timecode: record.timecode,
    fileName: record.fileName,
    answer: String(message.answer ?? record.answer ?? ''),
    toast: String(message.toast || ''),
    reason: String(message.reason || ''),
    pageUrl: String(message.url || ''),
    invoiceNo: String(message.invoiceNo || ''),
    source: String(message.source || ''),
    savedAt: new Date().toISOString()
  };
  const metaPath = `${config.correctionDir}/${record.fileName.replace(/\.png$/i, '')}.json`;
  let metaDownloadId = null;
  try {
    metaDownloadId = await downloadFile(toJsonDataUrl(meta), metaPath);
  } catch {
    // 元数据写入失败不影响图片归档
  }
  await removeDownload(record.tempDownloadId);
  await chrome.storage.local.remove(key);
  return {
    ok: true,
    moved: true,
    correctionPath,
    metaPath: metaDownloadId ? metaPath : '',
    imageDownloadId,
    metaDownloadId,
    meta
  };
}

/** 正确发票：整标签截图并保存到设置中配置的目录（默认 下载目录/AntiCap-captcha/invoices/）。 */
async function captureTabScreenshot(message, sender) {
  const windowId = sender?.tab?.windowId;
  const config = await loadConfig();
  let lastError = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (sender?.tab?.id) {
        try {
          await chrome.tabs.update(sender.tab.id, { active: true });
        } catch {
          // 忽略激活失败
        }
      }
      if (windowId) {
        try {
          await chrome.windows.update(windowId, { focused: true });
        } catch {
          // 忽略窗口聚焦失败
        }
      }
      await new Promise(resolve => setTimeout(resolve, attempt === 0 ? 250 : 400));
      const dataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
      const code = message.timecode || timeCode();
      const suffix = safeFileName(message.invoiceNo, 'invoice');
      const fileName = `${code}_${suffix}.png`;
      const path = `${config.invoiceDir}/${fileName}`;
      const downloadId = await downloadFile(dataUrl, path);
      const completed = await waitDownloadComplete(downloadId, 4000);
      return { ok: true, path, fileName, downloadId, completed };
    } catch (err) {
      lastError = err?.message || String(err);
      await new Promise(resolve => setTimeout(resolve, 350));
    }
  }
  return { ok: false, error: lastError || '截图失败' };
}

function csvCell(value) {
  const text = String(value ?? '');
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

function buildReportCsv(rows) {
  const headers = [
    '序号',
    '来源',
    '文件名/行号',
    '发票类型',
    '发票代码',
    '发票号码',
    '校验码（后6位）',
    '开票日期',
    '价税合计',
    '验证码',
    '验证码尝试次数',
    '验证日期时间',
    '验证结果',
    '验证结论',
    '结果说明',
    '截图文件',
    '错误信息'
  ];
  const lines = [headers.map(csvCell).join(',')];
  for (const row of rows) {
    const invoiceTypeLabel =
      row.invoiceType === 'vat' ? '增值税发票' : row.invoiceType === 'digital' ? '数电发票' : '';
    lines.push(
      [
        row.index,
        row.source,
        row.sourceRef,
        invoiceTypeLabel,
        row.fpdm,
        row.fphm,
        row.jym,
        row.kprq,
        row.kpje,
        row.captcha,
        row.attempts,
        row.verifiedAt || row.finishedAt,
        row.status,
        row.conclusion,
        row.resultText,
        row.screenshotPath,
        row.error
      ]
        .map(csvCell)
        .join(',')
    );
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

/** 批量查验报告：下载目录/AntiCap-captcha/reports/report_<时间码>.csv 与 .json。 */
async function saveReport(message) {
  const code = message.timecode || timeCode();
  const rows = Array.isArray(message.rows) ? message.rows : [];
  const summary = message.summary || {};
  const csv = buildReportCsv(rows);
  const csvPath = `${REPORT_DIR}/report_${code}.csv`;
  const jsonPath = `${REPORT_DIR}/report_${code}.json`;
  const csvDownloadId = await downloadFile(textToDataUrl(csv, 'text/csv;charset=utf-8'), csvPath);
  let jsonDownloadId = null;
  try {
    const payload = {
      generatedAt: new Date().toISOString(),
      pageUrl: String(message.url || ''),
      abortReason: String(message.abortReason || ''),
      summary,
      rows
    };
    jsonDownloadId = await downloadFile(toJsonDataUrl(payload), jsonPath);
  } catch {
    // JSON 报告失败不影响 CSV 下载
  }
  await waitDownloadComplete(csvDownloadId, 3000);
  return {
    ok: true,
    csvPath,
    jsonPath: jsonDownloadId ? jsonPath : '',
    rowCount: rows.length,
    csvDownloadId,
    jsonDownloadId
  };
}

/** 下载 Excel 批量查验模板到 下载目录/AntiCap-captcha/templates/。 */
async function downloadExcelTemplate() {
  const url = chrome.runtime.getURL('assets/invoice-template.xlsx');
  const resp = await fetch(url);
  const buffer = await resp.arrayBuffer();
  const dataUrl = `data:application/vnd.openxmlformats-officedocument.spreadsheetml.sheet;base64,${bytesToBase64(
    new Uint8Array(buffer)
  )}`;
  const path = `${TEMPLATE_DIR}/发票批量查验模板.xlsx`;
  const downloadId = await downloadFile(dataUrl, path);
  await waitDownloadComplete(downloadId, 800);
  return { ok: true, path, downloadId };
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function readLocal(key, fallback = null) {
  try {
    const store = await chrome.storage.local.get(key);
    return store[key] ?? fallback;
  } catch {
    return fallback;
  }
}

async function getJobState() {
  return (await readLocal(JOB_STATE_KEY, null)) || { status: 'idle', text: '', summary: null, report: null };
}

async function setJobState(state) {
  await chrome.storage.local.set({ [JOB_STATE_KEY]: state });
  return state;
}

async function updateJobState(patch) {
  const current = await getJobState();
  return setJobState({ ...current, ...patch });
}

async function getActiveJob() {
  try {
    const store = await chrome.storage.session.get(ACTIVE_JOB_KEY);
    return store[ACTIVE_JOB_KEY] || null;
  } catch {
    return null;
  }
}

async function setActiveJob(job) {
  if (job) await chrome.storage.session.set({ [ACTIVE_JOB_KEY]: job });
  else await chrome.storage.session.remove(ACTIVE_JOB_KEY);
}

async function clearActiveJob() {
  try {
    await chrome.storage.session.remove(ACTIVE_JOB_KEY);
  } catch {
    // 忽略清理异常
  }
}

function buildFinalJobText(message) {
  if (message.fatalError) return `任务失败：${message.fatalError}`;
  if (message.abortReason) return `已中止：${message.abortReason}`;
  const summary = message.summary || {};
  const lines = [
    `批量查验完成：共 ${summary.total ?? 0} 条，正确 ${summary.correct ?? 0}，不一致 ${summary.mismatch ?? 0}，不通过 ${summary.rejected ?? 0}，失败 ${summary.failed ?? 0}`,
    `已处理 ${summary.processed ?? 0}/${summary.total ?? 0}，验证码尝试 ${summary.captchaAttempts ?? 0} 次`
  ];
  if (message.reportPath) lines.push(`报告：${message.reportPath}`);
  return lines.join('\n');
}

async function failJob(tabId, errorMessage) {
  const message = String(errorMessage || '任务失败');
  await updateJobState({
    status: 'error',
    text: message,
    error: message,
    finishedAt: new Date().toISOString()
  });
  await clearActiveJob();
  if (tabId) {
    setTimeout(() => {
      chrome.tabs.remove(tabId).catch(() => {});
    }, 500);
  }
}

const dispatchingTabs = new Set();

async function dispatchJobToTab(tabId) {
  if (!tabId || dispatchingTabs.has(tabId)) return;
  dispatchingTabs.add(tabId);
  try {
    const active = await getActiveJob();
    if (!active || active.tabId !== tabId || active.dispatched) return;
    await setActiveJob({ ...active, dispatched: true, dispatchedAt: Date.now() });
    await updateJobState({ text: '官网页面已加载，开始自动查验…' });
    for (let attempt = 0; attempt < 30; attempt++) {
      try {
        const resp = await chrome.tabs.sendMessage(tabId, { type: 'RUN_BATCH', job: active.payload });
        if (resp?.ok) return;
        throw new Error(resp?.error || '官网页面未能接受任务');
      } catch (err) {
        const msg = err?.message || String(err);
        if (/Receiving end does not exist|Could not establish connection/i.test(msg) && attempt < 29) {
          await sleep(500);
          continue;
        }
        await failJob(tabId, `无法启动官网页面自动化：${msg}`);
        return;
      }
    }
    await failJob(tabId, '官网页面加载超时，未能启动自动化');
  } finally {
    dispatchingTabs.delete(tabId);
  }
}

async function startBatchJob(message) {
  const mode = message?.mode;
  if (mode !== 'pdf' && mode !== 'excel') {
    return { ok: false, error: '无效的任务类型' };
  }
  if (mode === 'pdf' && !(Array.isArray(message.files) && message.files.length)) {
    return { ok: false, error: '请先选择 PDF/OFD 文件' };
  }
  if (mode === 'excel' && !message.file?.b64) {
    return { ok: false, error: '请先选择 Excel 文件' };
  }
  const previous = await getActiveJob();
  if (previous?.tabId) {
    let tabExists = false;
    try {
      await chrome.tabs.get(previous.tabId);
      tabExists = true;
    } catch {
      tabExists = false;
    }
    if (tabExists) {
      return { ok: false, error: '已有查验任务正在进行，请等待完成或关闭官网标签后重试' };
    }
    await clearActiveJob();
  }
  const config = await loadConfig();
  const preflight = await verifyApiKey(config);
  if (!preflight.ok) {
    return { ok: false, error: preflight.error, code: preflight.code };
  }
  const jobId = `anicap-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const startedAt = new Date().toISOString();
  await setJobState({
    id: jobId,
    status: 'running',
    mode,
    text: '正在打开官网查验页…',
    startedAt,
    finishedAt: '',
    summary: null,
    abortReason: '',
    error: '',
    report: null
  });
  const tab = await chrome.tabs.create({ url: OFFICIAL_URL, active: true });
  await setActiveJob({
    id: jobId,
    tabId: tab.id,
    mode,
    dispatched: false,
    payload: {
      id: jobId,
      mode,
      files: mode === 'pdf' ? message.files : undefined,
      file: mode === 'excel' ? message.file : undefined
    }
  });
  // 内容脚本 CONTENT_READY 与 tabs.onUpdated 均可触发；这里再兜底一次
  setTimeout(() => {
    dispatchJobToTab(tab.id).catch(() => {});
  }, 900);
  return { ok: true, jobId, tabId: tab.id };
}

async function openResultWindow() {
  const url = chrome.runtime.getURL(`result.html?t=${Date.now()}`);
  try {
    await chrome.windows.create({
      url,
      type: 'popup',
      width: 880,
      height: 720,
      focused: true
    });
  } catch {
    try {
      await chrome.tabs.create({ url, active: true });
    } catch {
      // 忽略结果窗口打开失败
    }
  }
}

async function finishBatchJob(message, sender) {
  const active = await getActiveJob();
  const tabId = sender?.tab?.id || active?.tabId;
  const current = await getJobState();
  const finalText = buildFinalJobText(message);
  await setJobState({
    ...current,
    status: message.fatalError ? 'error' : 'done',
    text: finalText,
    summary: message.summary || current.summary || null,
    abortReason: message.abortReason || '',
    error: message.fatalError || '',
    reportPath: message.reportPath || current.reportPath || '',
    finishedAt: new Date().toISOString()
  });
  await clearActiveJob();
  if (tabId) {
    try {
      await chrome.tabs.remove(tabId);
    } catch {
      // 标签可能已关闭
    }
  }
  await sleep(300);
  await openResultWindow();
}

async function getRunningState() {
  const state = await getJobState();
  const active = await getActiveJob();
  let running = false;
  if (active?.tabId) {
    try {
      await chrome.tabs.get(active.tabId);
      running = state.status === 'running';
    } catch {
      if (state.status === 'running') {
        await setJobState({
          ...state,
          status: 'error',
          text: '官网标签页已关闭，任务中断',
          error: '官网标签页已关闭，任务中断',
          finishedAt: new Date().toISOString()
        });
        await clearActiveJob();
      }
    }
  }
  return { ok: true, running };
}

async function downloadLastReport(format = 'csv') {
  const last = await readLocal(LAST_REPORT_KEY, null);
  if (!last) return { ok: false, error: '暂无可下载的历史报告' };
  if (format === 'json') {
    const content =
      last.json ||
      JSON.stringify(
        {
          generatedAt: new Date(last.savedAt || Date.now()).toISOString(),
          abortReason: last.abortReason || '',
          summary: last.summary || {},
          rows: last.rows || []
        },
        null,
        2
      );
    const path = `${REPORT_DIR}/report_${timeCode()}.json`;
    const downloadId = await downloadFile(textToDataUrl(content, 'application/json;charset=utf-8'), path);
    await waitDownloadComplete(downloadId, 3000);
    return { ok: true, path };
  }
  if (!last.csv) return { ok: false, error: '暂无可下载的历史报告' };
  const path = `${REPORT_DIR}/report_${timeCode()}.csv`;
  const downloadId = await downloadFile(textToDataUrl(last.csv, 'text/csv;charset=utf-8'), path);
  await waitDownloadComplete(downloadId, 3000);
  return { ok: true, path };
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'complete') {
    dispatchJobToTab(tabId).catch(() => {});
  }
});

chrome.tabs.onRemoved.addListener(tabId => {
  (async () => {
    const active = await getActiveJob();
    if (!active || active.tabId !== tabId) return;
    await clearActiveJob();
    const state = await getJobState();
    if (state.status === 'running') {
      await setJobState({
        ...state,
        status: 'error',
        text: '官网标签页已关闭，任务中断',
        error: '官网标签页已关闭，任务中断',
        finishedAt: new Date().toISOString()
      });
    }
  })().catch(() => {});
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const type = message?.type;
  if (type === 'CONTENT_READY') {
    const tabId = sender?.tab?.id;
    if (tabId) dispatchJobToTab(tabId).catch(() => {});
    sendResponse({ ok: true });
    return true;
  }
  let task;
  if (type === 'SOLVE_TAX_CAPTCHA') {
    task = solveCaptcha(message.image_b64, message.color);
  } else if (type === 'GET_ACTIVE_CONFIG') {
    task = loadConfig().then(config => ({
      ok: true,
      env: config.env,
      apiBase: config.apiBase,
      apiKey: config.apiKey,
      correctionDir: config.correctionDir,
      invoiceDir: config.invoiceDir,
      defaultCorrectionDir: DEFAULT_CORRECTION_DIR,
      defaultInvoiceDir: DEFAULT_INVOICE_DIR,
      modelCode: config.modelCode,
      solveMode: config.solveMode
    }));
  } else if (type === 'SAVE_SETTINGS') {
    task = saveSettings(message);
  } else if (type === 'START_BATCH') {
    task = startBatchJob(message);
  } else if (type === 'GET_STATE') {
    task = getRunningState();
  } else if (type === 'BATCH_DONE') {
    task = finishBatchJob(message, sender).then(() => ({ ok: true }));
  } else if (type === 'DOWNLOAD_LAST_REPORT') {
    task = downloadLastReport(message.format || 'csv');
  } else if (type === 'SAVE_CAPTCHA_TEMP') {
    task = saveTempCaptcha(message);
  } else if (type === 'FINALIZE_CAPTCHA') {
    task = finalizeCaptcha(message);
  } else if (type === 'CAPTURE_TAB_SCREENSHOT') {
    task = captureTabScreenshot(message, sender);
  } else if (type === 'SAVE_REPORT') {
    task = saveReport(message).then(async result => {
      if (result?.ok) {
        const rows = Array.isArray(message.rows) ? message.rows : [];
        const csv = buildReportCsv(rows);
        const json = JSON.stringify(
          {
            generatedAt: new Date().toISOString(),
            pageUrl: String(message.url || ''),
            abortReason: String(message.abortReason || ''),
            summary: message.summary || {},
            rows
          },
          null,
          2
        );
        await chrome.storage.local.set({
          [LAST_REPORT_KEY]: {
            csv,
            json,
            rows,
            csvPath: result.csvPath,
            jsonPath: result.jsonPath || '',
            summary: message.summary || {},
            abortReason: message.abortReason || '',
            savedAt: Date.now()
          }
        });
        const current = await getJobState();
        await setJobState({
          ...current,
          reportPath: result.csvPath || current.reportPath || '',
          report: {
            csvPath: result.csvPath || '',
            jsonPath: result.jsonPath || '',
            summary: message.summary || {}
          }
        });
      }
      return result;
    });
  } else if (type === 'DOWNLOAD_EXCEL_TEMPLATE') {
    task = downloadExcelTemplate();
  } else {
    return false;
  }
  task
    .then(result => sendResponse(result))
    .catch(err => sendResponse({ ok: false, error: err?.message || String(err) }));
  return true;
});
