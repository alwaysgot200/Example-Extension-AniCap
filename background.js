/**
 * AniCap 批量自动化发票查验后台：
 *   1. 按 config/prod.json（CI 生成）→ config/dev.json 顺序加载环境配置，
 *      代理调用验证码 API（开发：192.168.1.27 测试端点；生产：rpa.80fafa.com solve + PTA Key），
 *      避免 https 页面混合内容拦截；
 *   2. 提交识别前把验证码图片按「颜色参数_时间码.png」临时保存到
 *      下载目录/AniCap-captcha/tmp/；
 *   3. 验证码失败（捕捉到错误 toast）时，把该图片与错误信息归档到固定目录
 *      下载目录/AniCap-captcha/corrections/，供人工校正；成功则清理临时图片；
 *   4. 正确发票整标签截图保存到 下载目录/AniCap-captcha/invoices/；
 *   5. 批量查验报告（CSV + JSON）保存到 下载目录/AniCap-captcha/reports/；
 *   6. 下载 Excel 批量查验模板到 下载目录/AniCap-captcha/templates/。
 */
const DOWNLOAD_ROOT = 'AniCap-captcha';
const TEMP_DIR = `${DOWNLOAD_ROOT}/tmp`;
const CORRECTION_DIR = `${DOWNLOAD_ROOT}/corrections`;
const INVOICE_DIR = `${DOWNLOAD_ROOT}/invoices`;
const REPORT_DIR = `${DOWNLOAD_ROOT}/reports`;
const TEMPLATE_DIR = `${DOWNLOAD_ROOT}/templates`;
const PENDING_PREFIX = 'anicapPending:';
const CONFIG_CANDIDATES = ['config/prod.json', 'config/dev.json'];
const DEFAULT_CONFIG = {
  env: 'development',
  apiBase: 'http://192.168.1.27',
  apiKey: '',
  authHeader: 'X-Api-Key',
  solveMode: 'test',
  solvePath: '/api/v1/captcha/models/CT-0001/test',
  modelCode: 'CT-0001',
  typeHint: 'text'
};
let activeConfig = null;

function normalizeConfig(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const apiBase = String(raw.apiBase || raw.apiUrl || raw.API_URL || '').trim().replace(/\/+$/, '');
  if (!apiBase) return null;
  const apiKey = String(raw.apiKey || raw.apiKeyValue || '').trim();
  // 仓库内生产模板以 __PTA_KEY__ 占位，未注入真实密钥时自动回退开发配置
  if (raw.env === 'production' && (!apiKey || apiKey.startsWith('__'))) return null;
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

async function loadConfig() {
  if (activeConfig) return activeConfig;
  for (const path of CONFIG_CANDIDATES) {
    try {
      const resp = await fetch(chrome.runtime.getURL(path), { cache: 'no-store' });
      if (!resp.ok) continue;
      const config = normalizeConfig(await resp.json());
      if (config) {
        activeConfig = config;
        return config;
      }
    } catch {
      // 配置文件不存在或格式异常时尝试下一个候选
    }
  }
  activeConfig = normalizeConfig(DEFAULT_CONFIG);
  return activeConfig;
}

async function solveCaptcha(imageB64, color) {
  const config = await loadConfig();
  const url = `${config.apiBase}${config.solvePath}`;
  const headers = { 'Content-Type': 'application/json' };
  if (config.apiKey) headers[config.authHeader || 'X-Api-Key'] = config.apiKey;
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
  const resp = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body)
  });
  const text = await resp.text();
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    // 非 JSON 响应保留原文，便于排障
  }
  if (!resp.ok) {
    const message =
      payload?.message ||
      payload?.msg ||
      payload?.error ||
      payload?.data?.message ||
      payload?.detail?.message ||
      text.slice(0, 300) ||
      `HTTP ${resp.status}`;
    return { ok: false, error: String(message), status: resp.status, raw: payload };
  }
  const result = payload?.data?.result ?? payload?.result ?? payload?.data ?? payload;
  const answer = result?.answer ?? {};
  const answerText = String(answer.text ?? result?.text ?? '').trim();
  if (!answerText) {
    return { ok: false, error: 'API 未返回识别文字', raw: payload };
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

/** 提交识别前临时保存验证码图片：下载目录/AniCap-captcha/tmp/<颜色>_<时间码>.png。 */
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
 *   success=false → 把图片与错误信息归档到 下载目录/AniCap-captcha/corrections/。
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

  const correctionPath = `${CORRECTION_DIR}/${record.fileName}`;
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
  const metaPath = `${CORRECTION_DIR}/${record.fileName.replace(/\.png$/i, '')}.json`;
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

/** 正确发票：整标签截图并保存到固定目录 下载目录/AniCap-captcha/invoices/。 */
async function captureTabScreenshot(message, sender) {
  const windowId = sender?.tab?.windowId;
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
      const path = `${INVOICE_DIR}/${fileName}`;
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
    '发票号码',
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
    lines.push(
      [
        row.index,
        row.source,
        row.sourceRef,
        row.fphm,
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

/** 批量查验报告：下载目录/AniCap-captcha/reports/report_<时间码>.csv 与 .json。 */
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

/** 下载 Excel 批量查验模板到 下载目录/AniCap-captcha/templates/。 */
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

chrome.action?.onClicked?.addListener(async tab => {
  if (!tab?.id) return;
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'TOGGLE_PANEL' });
  } catch {
    // 非查验页面或内容脚本未就绪时忽略
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const type = message?.type;
  let task;
  if (type === 'SOLVE_TAX_CAPTCHA') {
    task = solveCaptcha(message.image_b64, message.color);
  } else if (type === 'GET_ACTIVE_CONFIG') {
    task = loadConfig().then(config => ({
      ok: true,
      env: config.env,
      apiBase: config.apiBase,
      modelCode: config.modelCode,
      solveMode: config.solveMode
    }));
  } else if (type === 'SAVE_CAPTCHA_TEMP') {
    task = saveTempCaptcha(message);
  } else if (type === 'FINALIZE_CAPTCHA') {
    task = finalizeCaptcha(message);
  } else if (type === 'CAPTURE_TAB_SCREENSHOT') {
    task = captureTabScreenshot(message, sender);
  } else if (type === 'SAVE_REPORT') {
    task = saveReport(message);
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
