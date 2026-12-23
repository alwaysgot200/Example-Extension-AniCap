/**
 * 增值税发票批量自动化查验助手（AntiCap v0.8，官网页面自动化执行端）
 *
 * 页面：https://inv-veri.chinatax.gov.cn/fpcygzfw/national-invoice-check
 *
 * 支持两种批量任务：
 *   1. PDF / OFD 批量：一次选择多个 PDF/OFD 发票文件，逐个调用官网「导入」按钮，
 *      自动填充表单 → 刷新/识别验证码 → 提交查验 → 结果判定 → 关闭弹窗 → 下一个文件；
 *   2. Excel 批量：模板同时支持两类发票，逐行填写表单并自动查验：
 *      - 增值税发票：12 位发票代码 + 8 位发票号码 + 校验码后 6 位 + 开票日期；
 *      - 数电发票：20 位发票号码 + 开票日期 + 价税合计。
 *
 * 关键规则：
 *   - 增值税发票校验码输入有误（页面出现「校验码有误」且查验按钮禁用）时，
 *     不执行验证码识别，直接判定为「不通过」并结束该发票；
 *   - 验证码错误：沿用临时保存/失败归档逻辑（AntiCap-captcha/corrections/），继续重试；
 *     连续 10 次验证码识别失败则中止整批任务并报告原因；
 *   - 验证码正确必弹「发票详情」：若弹窗不含「经查验，发票信息不一致」则判定发票正确，
 *     对整标签截图保存到 AntiCap-captcha/invoices/；否则判定不一致；
 *   - 无论正确/不一致/失败，处理完都点击「关闭」弹窗，等待下一任务；
 *   - 每次验证码正确都记录结果项，整批结束后生成 CSV + JSON 报告到 AntiCap-captcha/reports/。
 */
(() => {
  const PAGE_PATH = '/fpcygzfw/national-invoice-check';
  const FIELD_LABELS = {
    fpdm: '发票代码',
    fphm: '发票号码',
    kprq: '开票日期',
    kpje: '价税合计',
    jym: '校验码',
    yzm: '验证码'
  };
  const CHECK_CODE_ERROR_PATTERN = /校验码.{0,8}(有误|错误|不正确|无效)/;
  const ERROR_PATTERN =
    /(验证码.{0,12}(错误|不正确|有误|失效|过期|失败|不一致|不匹配|已过期|超时)|验证码校验失败|验证码输入错误|请输入正确的验证码)/;
  const MISMATCH_PATTERN = /经查验[，,]?\s*发票信息不一致|查验结果[：:]\s*[^，。\n]*不一致/;
  const IMPORT_FAIL_PATTERN =
    /(导入失败|上传失败|解析失败|导入异常|上传异常|文件.{0,8}(失败|错误|无效|格式|不支持|过大|超过|异常)|格式.{0,6}(错误|不支持|不正确)|不支持|无效文件|不合法|不正确|超过\s*500|大于\s*500|失败)/;
  const SUCCESS_PATTERN = /发票详情/;
  const MAX_CONSECUTIVE_CAPTCHA_FAILURES = 10;
  const IMPORT_MAX_BYTES = 500 * 1024;
  const TOAST_SELECTORS = ['.t-message', '.t-notification', '.t-toast', '.popup-message'].join(',');

  let running = false;
  let currentJobId = '';
  let consecutiveCaptchaFailures = 0;

  function onInvoicePage() {
    return location.pathname.includes(PAGE_PATH);
  }

  function setProgress(text) {
    console.log('[AntiCap]', String(text || ''));
  }

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  async function waitFor(fn, timeoutMs, intervalMs = 200) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const value = fn();
        if (value) return value;
      } catch {
        // 页面切换/节点重建期间忽略
      }
      await sleep(intervalMs);
    }
    return null;
  }

  function isVisible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  /** 弹窗可见性：兼容 TDesign 入场动画初始帧（opacity=0 但已有尺寸）与隐藏缓存弹窗（0×0） */
  function isDialogRendered(el) {
    if (!el || !el.getBoundingClientRect) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 1 && rect.height > 1;
  }

  function cleanText(el) {
    return ((el && (el.innerText || el.textContent)) || '').replace(/\s+/g, ' ').trim();
  }

  function pad(value, width = 2) {
    return String(value).padStart(width, '0');
  }

  /** 验证日期时间：YYYY-MM-DD HH:mm:ss（本地时间） */
  function formatDateTime(date = new Date()) {
    return (
      `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
      `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    );
  }

  /** 验证结论：用于报告独立列，便于筛选与归档 */
  function buildConclusion(status, error) {
    if (status === '正确') return '发票信息一致，查验通过';
    if (status === '不一致') return '经查验，发票信息不一致';
    if (status === '不通过') return error ? `查验不通过：${error}` : '校验码有误，查验不通过';
    return error ? `查验失败：${error}` : '查验失败';
  }

  /**
   * 按可见标签优先定位表单输入框。
   * 官网增值税模式下「校验码」输入框复用了 t-form-item__kpje 类名，
   * 因此不能只按类名判断 kpje，必须核对标签文本。
   */
  function findFieldInput(key) {
    const label = FIELD_LABELS[key];
    if (label) {
      for (const item of document.querySelectorAll('.t-form__item, .t-form-item')) {
        const labelEl = item.querySelector('.t-form__label');
        if (!labelEl || !cleanText(labelEl).includes(label)) continue;
        const input = item.querySelector('input');
        if (input) return input;
      }
    }
    const byClass = document.querySelector(`.t-form-item__${key} input`);
    if (!byClass) return null;
    if (!label) return byClass;
    const classItem = byClass.closest('.t-form__item, .t-form-item');
    const classLabel = cleanText(classItem?.querySelector('.t-form__label'));
    return !classLabel || classLabel.includes(label) ? byClass : null;
  }

  function findSubmitButton() {
    return (
      document.querySelector('form.t-form button[type="submit"]') ||
      document.querySelector('form button[type="submit"]')
    );
  }

  /** 校验码输入错误时，官网会在输入框旁显示「校验码有误！」并使查验按钮禁用 */
  function findCheckCodeError() {
    const input = findFieldInput('jym');
    if (!input) return '';
    const item = input.closest('.t-form__item, .t-form-item');
    const scope = item || document.querySelector('form.t-form');
    if (!scope) return '';
    const candidates = scope.querySelectorAll(
      '.tip_common_wrong, .t-form__help, [class*="wrong"], [class*="error"], .font-red'
    );
    for (const el of candidates) {
      if (!isVisible(el)) continue;
      const text = cleanText(el);
      if (text && CHECK_CODE_ERROR_PATTERN.test(text)) return text;
    }
    return '';
  }

  function setInputElement(el, value) {
    if (!el) throw new Error('找不到输入框');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    el.focus();
    if (setter) setter.call(el, value);
    else el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new Event('blur', { bubbles: true }));
  }

  async function setDateViaPicker(yyyymmdd) {
    const year = Number(yyyymmdd.slice(0, 4));
    const month = Number(yyyymmdd.slice(4, 6));
    const day = Number(yyyymmdd.slice(6, 8));
    const item = document.querySelector('.t-form-item__kprq');
    const icon =
      item?.querySelector('.t-input__suffix-icon') ||
      item?.querySelector('.t-input__suffix') ||
      document.querySelector('.t-date-picker .t-input__suffix-icon');
    if (icon) {
      icon.click();
      await waitFor(() => document.querySelector('.t-date-picker__panel'), 3000);
    }

    const readHeader = () => {
      const inputs = Array.from(document.querySelectorAll('.t-date-picker__header-controller input'));
      let monthText = '';
      let yearText = '';
      for (const input of inputs) {
        const value = input.value || '';
        if (/月/.test(value)) monthText = value;
        else if (/^\d{4}$/.test(value.trim())) yearText = value.trim();
      }
      if (!monthText && inputs[0]) monthText = inputs[0].value || '';
      if (!yearText && inputs[1]) yearText = inputs[1].value || '';
      return { month: Number(monthText.replace(/[^\d]/g, '')), year: Number(yearText.replace(/[^\d]/g, '')) };
    };

    if (document.querySelector('.t-date-picker__panel')) {
      for (let i = 0; i < 60; i++) {
        const { month: curMonth, year: curYear } = readHeader();
        if (curYear === year && curMonth === month) break;
        const currentIndex = curYear * 12 + (curMonth - 1);
        const targetIndex = year * 12 + (month - 1);
        const btn = document.querySelector(
          currentIndex < targetIndex
            ? '.t-date-picker__panel .t-pagination-mini__next'
            : '.t-date-picker__panel .t-pagination-mini__prev'
        );
        if (!btn) break;
        btn.click();
        await sleep(80);
      }
      const clicked = await pageClickDay(day);
      await sleep(250);
      if (clicked) {
        const input = findFieldInput('kprq');
        if (input && input.value === yyyymmdd) return;
      }
    }

    const input = findFieldInput('kprq');
    if (!input) throw new Error('找不到开票日期输入框');
    setInputElement(input, yyyymmdd);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
    await sleep(200);
    if (input.value !== yyyymmdd) {
      throw new Error(`开票日期设置失败：期望 ${yyyymmdd}，实际 ${input.value || ''}`);
    }
  }

  function pageClickDay(day) {
    const cells = Array.from(document.querySelectorAll('.t-date-picker__table td.t-date-picker__cell'));
    const cell = cells.find(
      c => !c.classList.contains('t-date-picker__cell--additional') && cleanText(c) === String(day)
    );
    if (!cell) return false;
    cell.click();
    return true;
  }

  function findCaptchaImg() {
    const form = document.querySelector('form.t-form') || document;
    return (
      form.querySelector('img[width="120"][height="50"]') ||
      document.querySelector('.form-box img[style*="cursor"]') ||
      document.querySelector('img[style*="cursor: pointer"]') ||
      document.querySelector('img[style*="cursor:pointer"]')
    );
  }

  function normalizeColorValue(raw) {
    const value = String(raw || '').trim().toLowerCase();
    if (!value) return '';
    if (
      value.includes('红') ||
      value.includes('red') ||
      value.includes('255, 0, 0') ||
      value.includes('255,0,0') ||
      value === '#ff0000' ||
      value === '#f00'
    ) {
      return 'red';
    }
    if (
      value.includes('蓝') ||
      value.includes('blue') ||
      value.includes('0, 0, 255') ||
      value.includes('0,0,255') ||
      value === '#0000ff' ||
      value === '#00f'
    ) {
      return 'blue';
    }
    if (value.includes('黑') || value.includes('black') || value === '#000000' || value === '#000') {
      return 'black';
    }
    if (
      value.includes('黄') ||
      value.includes('yellow') ||
      value.includes('255, 255, 0') ||
      value.includes('255,255,0') ||
      value === '#ffff00'
    ) {
      return 'yellow';
    }
    return '';
  }

  function readColorParam() {
    const tips = document.querySelector('.yzm-tips');
    if (tips) {
      const font = tips.querySelector('font');
      if (font) {
        const candidates = [
          font.getAttribute('color'),
          font.style?.color,
          window.getComputedStyle(font).color,
          font.textContent
        ];
        for (const candidate of candidates) {
          const normalized = normalizeColorValue(candidate);
          if (normalized) return normalized;
        }
      }
      const textColor = normalizeColorValue(tips.textContent || '');
      if (textColor) return textColor;
    }
    return 'black';
  }

  async function refreshAndWaitCaptcha() {
    const img = await waitFor(findCaptchaImg, 10000);
    if (!img) throw new Error('找不到验证码图片');
    const beforeSrc = img.src;
    const beforeTips = cleanText(document.querySelector('.yzm-tips'));
    img.click();
    await sleep(150);

    const changed = await waitFor(() => {
      const current = findCaptchaImg();
      if (!current) return null;
      const loaded = current.complete && current.naturalWidth > 0;
      const tips = document.querySelector('.yzm-tips');
      if (!loaded || !tips) return null;
      const srcChanged = current.src !== beforeSrc;
      const tipsChanged = cleanText(tips) !== beforeTips;
      return srcChanged || tipsChanged ? current : null;
    }, 10000);
    if (changed) {
      await sleep(120);
      return changed;
    }
    const fallback = findCaptchaImg();
    if (fallback && fallback.complete && fallback.naturalWidth > 0 && document.querySelector('.yzm-tips')) {
      await sleep(120);
      return fallback;
    }
    throw new Error('验证码图片或颜色提示加载超时');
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

  function imageToBase64(img) {
    if (img.src && img.src.startsWith('data:image/')) {
      const idx = img.src.indexOf(',');
      if (idx > 0) return sanitizeBase64(img.src.slice(idx + 1));
    }
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth || 120;
    canvas.height = img.naturalHeight || 50;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL('image/png');
    return sanitizeBase64(dataUrl.slice(dataUrl.indexOf(',') + 1));
  }

  function sendMessage(message) {
    return new Promise(resolve => {
      try {
        chrome.runtime.sendMessage(message, response => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
          } else {
            resolve(response || { ok: false, error: '后台无响应' });
          }
        });
      } catch (err) {
        resolve({ ok: false, error: err?.message || String(err) });
      }
    });
  }

  function sendSolveRequest(imageB64, color) {
    return sendMessage({ type: 'SOLVE_TAX_CAPTCHA', image_b64: imageB64, color });
  }

  function visibleTextMatch(pattern) {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
      if (!text || !pattern.test(text)) continue;
      const parent = node.parentElement;
      if (!parent || !isVisible(parent)) continue;
      if (parent.closest('.yzm-tips, form, .form-box-tip')) continue;
      return text;
    }
    return '';
  }

  function findInvoiceDialog() {
    const dialogs = Array.from(document.querySelectorAll('.t-dialog')).filter(isDialogRendered);
    return (
      dialogs.find(dialog => {
        const header = cleanText(dialog.querySelector('.t-dialog__header-content') || dialog.querySelector('.t-dialog__header'));
        return SUCCESS_PATTERN.test(header) || Boolean(dialog.querySelector('.invoice-dialog'));
      }) || null
    );
  }

  function findImportDialog() {
    const dialogs = Array.from(document.querySelectorAll('.t-dialog')).filter(isDialogRendered);
    return (
      dialogs.find(dialog => {
        const header = cleanText(dialog.querySelector('.t-dialog__header-content') || dialog.querySelector('.t-dialog__header'));
        return /导入查验/.test(header) || Boolean(dialog.querySelector('input[type="file"]'));
      }) || null
    );
  }

  function isSuccessVisible() {
    return Boolean(findInvoiceDialog());
  }

  function findErrorToast() {
    const candidates = document.querySelectorAll(TOAST_SELECTORS);
    for (const el of candidates) {
      if (!isVisible(el)) continue;
      const text = cleanText(el);
      if (text && ERROR_PATTERN.test(text)) {
        return { text, className: typeof el.className === 'string' ? el.className : '' };
      }
    }
    const fallback = visibleTextMatch(ERROR_PATTERN);
    return fallback ? { text: fallback, className: '' } : null;
  }

  function findAnyToast() {
    const candidates = document.querySelectorAll(TOAST_SELECTORS);
    for (const el of candidates) {
      if (!isVisible(el)) continue;
      const text = cleanText(el);
      // 只接受短提示文本，避免把页面说明/表单文本误判为 toast
      if (text && text.length <= 200) {
        return { text, className: typeof el.className === 'string' ? el.className : '' };
      }
    }
    return null;
  }

  function findImportErrorToast() {
    const candidates = document.querySelectorAll(TOAST_SELECTORS);
    for (const el of candidates) {
      if (!isVisible(el)) continue;
      const text = cleanText(el);
      if (text && IMPORT_FAIL_PATTERN.test(text) && !ERROR_PATTERN.test(text) && !/导入成功/.test(text)) {
        return { text, className: typeof el.className === 'string' ? el.className : '' };
      }
    }
    return null;
  }

  /** 在点击提交前启动：捕捉 toast 的瞬时文本（可能很快消失）。 */
  function startToastWatcher() {
    const hits = [];
    const record = (text, className) => {
      const normalized = String(text || '').replace(/\s+/g, ' ').trim();
      if (!normalized || normalized.length > 200) return;
      if (hits.some(hit => hit.text === normalized)) return;
      hits.push({ text: normalized, className: className || '', at: Date.now() });
    };
    const inspect = root => {
      if (!root) return;
      if (root.nodeType === 3) {
        const parent = root.parentElement;
        const toast = parent?.closest?.(TOAST_SELECTORS);
        if (toast && isVisible(toast)) record(cleanText(toast), toast.className);
        return;
      }
      if (root.nodeType !== 1) return;
      const selfToast = root.closest?.(TOAST_SELECTORS);
      if (selfToast && isVisible(selfToast)) record(cleanText(selfToast), selfToast.className);
      if (root.matches?.(TOAST_SELECTORS) && isVisible(root)) record(cleanText(root), root.className);
      for (const el of root.querySelectorAll?.(TOAST_SELECTORS) || []) {
        if (isVisible(el)) record(cleanText(el), el.className);
      }
    };
    const observer = new MutationObserver(mutations => {
      for (const mutation of mutations) {
        if (mutation.type === 'childList') {
          for (const node of mutation.addedNodes) inspect(node);
        } else if (mutation.type === 'characterData') {
          inspect(mutation.target);
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    return {
      hits,
      errorHit() {
        return hits.find(hit => ERROR_PATTERN.test(hit.text)) || null;
      },
      stop() {
        observer.disconnect();
      }
    };
  }

  async function clickSubmitAndWait() {
    // 等上一轮错误 toast 自然消失，避免被本轮误判为新的错误
    await waitFor(() => !findAnyToast(), 2500, 150);
    const btn = await waitFor(() => {
      const candidate = findSubmitButton();
      if (!candidate) return null;
      if (candidate.disabled || candidate.classList.contains('t-is-disabled')) return null;
      if (!isVisible(candidate)) return null;
      return candidate;
    }, 5000);
    if (!btn) throw new Error('「查验」按钮不可用（表单校验未通过？）');

    const watcher = startToastWatcher();
    btn.click();
    try {
      const outcome = await waitFor(() => {
        if (findInvoiceDialog()) return { outcome: 'success', toast: '' };
        const toastHit = watcher.errorHit() || findErrorToast();
        if (toastHit) {
          return { outcome: 'captcha_error', toast: toastHit.text, toastClass: toastHit.className || '' };
        }
        const anyToast = findAnyToast();
        if (anyToast && !SUCCESS_PATTERN.test(anyToast.text)) {
          return { outcome: 'other', toast: anyToast.text, toastClass: anyToast.className || '' };
        }
        return null;
      }, 15000, 200);
      if (outcome) return outcome;
      // 超时后再宽限 1.5 秒，等待弹窗/错误提示完成渲染
      for (let i = 0; i < 10; i++) {
        await sleep(150);
        if (findInvoiceDialog()) return { outcome: 'success', toast: '' };
        const lateToast = findErrorToast();
        if (lateToast) return { outcome: 'captcha_error', toast: lateToast.text, toastClass: lateToast.className || '' };
      }
      const lateError = watcher.errorHit();
      if (lateError) return { outcome: 'captcha_error', toast: lateError.text, toastClass: lateError.className || '' };
      const lateAny = watcher.hits[watcher.hits.length - 1];
      return lateAny
        ? { outcome: 'other', toast: lateAny.text, toastClass: lateAny.className || '' }
        : { outcome: 'timeout', toast: '' };
    } finally {
      watcher.stop();
    }
  }

  async function finalizeTemp(record, success, extra = {}) {
    if (!record || !record.attemptId) return null;
    const result = await sendMessage({
      type: 'FINALIZE_CAPTCHA',
      attemptId: record.attemptId,
      success,
      answer: extra.answer || '',
      toast: extra.toast || '',
      reason: extra.reason || '',
      url: location.href,
      invoiceNo: extra.invoiceNo || '',
      source: extra.source || ''
    });
    if (!result.ok) {
      console.warn('[AntiCap] 归档验证码图片失败:', result.error);
    }
    return result;
  }

  async function dismissNoticeDialogs() {
    for (let i = 0; i < 4; i++) {
      const dialogs = Array.from(document.querySelectorAll('.t-dialog')).filter(isVisible);
      const notice = dialogs.find(dialog => {
        if (findInvoiceDialog() === dialog || findImportDialog() === dialog) return false;
        const header = cleanText(dialog.querySelector('.t-dialog__header-content') || dialog.querySelector('.t-dialog__header'));
        return /提示/.test(header) || Boolean(dialog.querySelector('.t-dialog__confirm'));
      });
      if (!notice) return;
      const confirm = Array.from(notice.querySelectorAll('button')).find(
        b => isVisible(b) && /确定|我知道了|知道了/.test(cleanText(b))
      );
      if (!confirm) return;
      confirm.click();
      await sleep(300);
    }
  }

  async function closeImportDialog(dialog) {
    const dlg = dialog || findImportDialog();
    if (!dlg) return;
    const btn =
      Array.from(dlg.querySelectorAll('button')).find(b => isVisible(b) && cleanText(b) === '关闭') ||
      dlg.querySelector('.t-dialog__close');
    if (btn) btn.click();
    await waitFor(() => (!dlg.isConnected || !isDialogRendered(dlg)) && !findImportDialog(), 3000);
    await sleep(200);
  }

  async function closeInvoiceDialog(dialog) {
    const dlg = dialog || findInvoiceDialog();
    if (!dlg) return;
    const btn =
      Array.from(dlg.querySelectorAll('button')).find(b => isVisible(b) && /关闭/.test(cleanText(b))) ||
      dlg.querySelector('.t-dialog__confirm') ||
      dlg.querySelector('.t-dialog__close');
    if (btn) btn.click();
    await waitFor(() => (!dlg.isConnected || !isDialogRendered(dlg)) && !findInvoiceDialog(), 4000);
    await sleep(250);
  }

  function makeBatchAbort(message) {
    const error = new Error(message);
    error.name = 'BatchAbortError';
    return error;
  }

  async function importPdfOrOfd(file) {
    if (!file) throw new Error('文件为空');
    if (file.size > IMPORT_MAX_BYTES) {
      throw new Error(`文件大小 ${Math.round(file.size / 1024)}KB 超过官网 500KB 限制`);
    }
    const bytes = await file.arrayBuffer();
    const lower = file.name.toLowerCase();
    const mime = file.type || (lower.endsWith('.ofd') ? 'application/ofd' : 'application/pdf');
    const pageFile = new File([bytes], file.name, { type: mime });

    // 先清空表单，确保后续出现的参数只能来自本次官网导入解析
    for (const key of ['fpdm', 'fphm', 'kprq', 'kpje', 'jym', 'yzm']) {
      const field = findFieldInput(key);
      if (field) setInputElement(field, '');
    }
    await sleep(150);
    await dismissNoticeDialogs();
    const openBtn = await waitFor(() => {
      return Array.from(document.querySelectorAll('button')).find(
        b => isVisible(b) && cleanText(b) === '导入' && !b.closest('.t-dialog')
      );
    }, 5000);
    if (!openBtn) throw new Error('找不到页面「导入」按钮');

    let dialog = null;
    for (let attempt = 0; attempt < 3 && !dialog; attempt++) {
      await dismissNoticeDialogs();
      openBtn.click();
      dialog = await waitFor(findImportDialog, 4000);
      if (!dialog) {
        // 可能先弹出了提示/风险确认框，关闭后重试点击导入
        await dismissNoticeDialogs();
        await sleep(400);
      }
    }
    if (!dialog) throw new Error('未打开导入查验弹窗');
    const input = dialog.querySelector('input[type="file"]');
    if (!input) throw new Error('导入弹窗中找不到文件输入框');

    const dt = new DataTransfer();
    dt.items.add(pageFile);
    input.files = dt.files;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    // 等待官网组件完成选文件状态更新并显示文件名，再点击弹窗「导入」触发官网自动解析
    await sleep(600);
    await waitFor(() => {
      const text = cleanText(dialog);
      return text.includes(file.name) || text.includes(file.name.replace(/\.[^.]+$/, ''));
    }, 1500);
    await sleep(200);

    const confirm = Array.from(dialog.querySelectorAll('button')).find(
      b => isVisible(b) && cleanText(b) === '导入'
    );
    if (!confirm) throw new Error('导入弹窗中找不到「导入」按钮');
    await waitFor(() => !confirm.disabled && !confirm.classList.contains('t-is-disabled'), 3000);

    const watcher = startToastWatcher();
    confirm.click();

    const clickedAt = Date.now();
    const deadline = clickedAt + 22000;
    try {
      while (Date.now() < deadline) {
        const fpdm = findFieldInput('fpdm')?.value?.trim() || '';
        const fphm = findFieldInput('fphm')?.value?.trim() || '';
        const kpje = findFieldInput('kpje')?.value?.trim() || '';
        const jym = findFieldInput('jym')?.value?.trim() || '';
        const kprq = findFieldInput('kprq')?.value?.trim() || '';
        // 官网导入成功后表单会填充参数并保留验证码区域（题面颜色提示可能需刷新后才出现）
        const captchaReady = Boolean(findCaptchaImg() || findFieldInput('yzm'));
        const currentDialog = findImportDialog();
        const vatReady = /^\d{12}$/.test(fpdm) && /^\d{8}$/.test(fphm) && /^\d{6}$/.test(jym) && Boolean(kprq);
        const digitalReady = /^\d{20}$/.test(fphm) && Boolean(kpje) && Boolean(kprq);
        // 官网解析成功的判据：验证码 + 对应票种必需参数均已出现
        if ((vatReady || digitalReady) && captchaReady) {
          if (currentDialog) await closeImportDialog(currentDialog);
          await sleep(250);
          return {
            invoiceType: vatReady ? 'vat' : 'digital',
            fpdm: vatReady ? fpdm : '',
            fphm,
            kprq,
            kpje: vatReady ? '' : kpje,
            jym: vatReady ? jym : ''
          };
        }

        // 捕获导入过程弹出的错误提示（toast 或提示框）
        const importToast =
          findImportErrorToast() ||
          watcher.hits.find(hit => IMPORT_FAIL_PATTERN.test(hit.text) && !/导入成功/.test(hit.text));
        if (importToast) {
          await closeImportDialog(currentDialog);
          throw new Error(importToast.text);
        }
        const otherDialogs = Array.from(document.querySelectorAll('.t-dialog')).filter(
          dialog => isDialogRendered(dialog) && dialog !== currentDialog && !findInvoiceDialog()
        );
        const errorDialog = otherDialogs.find(dialog => {
          const text = cleanText(dialog);
          return IMPORT_FAIL_PATTERN.test(text);
        });
        if (errorDialog) {
          const message = cleanText(errorDialog).slice(0, 160);
          const closeBtn =
            Array.from(errorDialog.querySelectorAll('button')).find(b => isVisible(b) && /确定|关闭/.test(cleanText(b))) ||
            errorDialog.querySelector('.t-dialog__close');
          if (closeBtn) closeBtn.click();
          await sleep(250);
          await closeImportDialog(currentDialog);
          throw new Error(message || '导入失败');
        }

        // 点击「导入」后 3 秒内未出现任一票种的完整参数，立即判定官网解析失败
        if (Date.now() - clickedAt > 3000 && !vatReady && !digitalReady) {
          const failHit = watcher.hits.find(hit => IMPORT_FAIL_PATTERN.test(hit.text) && !/导入成功/.test(hit.text));
          await closeImportDialog(currentDialog);
          throw new Error(
            failHit ? failHit.text : '导入后 3 秒内未完整填充发票参数（文件可能无效或解析失败）'
          );
        }
        if (!currentDialog) await dismissNoticeDialogs();
        await sleep(200);
      }
    } finally {
      watcher.stop();
    }
    const pendingDialog = findImportDialog();
    const dialogText = pendingDialog ? cleanText(pendingDialog).slice(0, 120) : '';
    await closeImportDialog(pendingDialog);
    throw new Error(`导入解析超时${dialogText ? `：${dialogText}` : ''}`);
  }

  function normalizeHeader(value) {
    return String(value ?? '')
      .replace(/\s+/g, '')
      .replace(/[（）()：:]/g, '')
      .toLowerCase();
  }

  function normalizeDateValue(value) {
    if (value instanceof Date && !Number.isNaN(value.getTime())) {
      return `${value.getFullYear()}${pad(value.getMonth() + 1)}${pad(value.getDate())}`;
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      // Excel 序列日期（1899-12-30 起算）
      const date = new Date(Math.round((value - 25569) * 86400 * 1000));
      if (!Number.isNaN(date.getTime())) {
        return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}`;
      }
    }
    const text = String(value ?? '').trim();
    if (!text) return '';
    const ymd = text.match(/^(\d{4})\D+(\d{1,2})\D+(\d{1,2})/);
    if (ymd) return `${ymd[1]}${pad(ymd[2])}${pad(ymd[3])}`;
    if (/^\d{8}$/.test(text)) return text;
    const parsed = new Date(text);
    if (!Number.isNaN(parsed.getTime())) {
      return `${parsed.getFullYear()}${pad(parsed.getMonth() + 1)}${pad(parsed.getDate())}`;
    }
    return '';
  }

  function normalizeAmountValue(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    const text = String(value ?? '')
      .replace(/[¥￥,\s]/g, '')
      .trim();
    const match = text.match(/-?\d+(?:\.\d+)?/);
    return match ? match[0] : '';
  }

  async function parseExcelFile(file) {
    if (typeof XLSX === 'undefined') throw new Error('Excel 解析库未加载');
    const buffer = await file.arrayBuffer();
    const workbook = XLSX.read(buffer, { type: 'array', cellDates: true });
    const sheetName = workbook.SheetNames?.[0];
    if (!sheetName) throw new Error('Excel 中没有工作表');
    const sheet = workbook.Sheets[sheetName];
    const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', raw: true });
    if (!rows.length) throw new Error('Excel 中没有数据');

    let headerIndex = -1;
    let cols = null;
    for (let i = 0; i < Math.min(rows.length, 10); i++) {
      const cells = (rows[i] || []).map(normalizeHeader);
      const code = cells.findIndex(c => c.includes('发票代码') || c === 'fpdm');
      const no = cells.findIndex(c => c.includes('发票号码') || c.includes('发票号') || c === 'fphm');
      const checkCode = cells.findIndex(c => c.includes('校验码') || c === 'jym');
      const date = cells.findIndex(c => c.includes('开票日期') || c.includes('日期') || c === 'kprq');
      const amount = cells.findIndex(
        c => c.includes('价税合计') || c.includes('开具金额') || c.includes('金额') || c === 'kpje'
      );
      if (no >= 0 && date >= 0 && (amount >= 0 || checkCode >= 0)) {
        headerIndex = i;
        cols = { code, no, checkCode, date, amount };
        break;
      }
    }
    if (headerIndex < 0 || !cols) {
      throw new Error(
        'Excel 表头需包含：发票号码、开票日期，以及价税合计（数电发票）或 发票代码 + 校验码（增值税发票）'
      );
    }

    const cellText = (row, col) => (col >= 0 ? row[col] : '');
    const result = [];
    for (let i = headerIndex + 1; i < rows.length; i++) {
      const row = rows[i] || [];
      const fpdm = String(cellText(row, cols.code) ?? '').replace(/\s+/g, '').trim();
      const fphm = String(cellText(row, cols.no) ?? '').replace(/\s+/g, '').trim();
      const jym = String(cellText(row, cols.checkCode) ?? '').replace(/\s+/g, '').trim();
      if (!fpdm && !fphm && !jym) continue;
      const kprq = normalizeDateValue(cellText(row, cols.date));
      if (!kprq) throw new Error(`第 ${i + 1} 行开票日期无效：${cellText(row, cols.date)}`);

      // 12 位发票代码 + 8 位发票号码 + 校验码后 6 位 => 增值税发票；只有 20 位发票号码 + 价税合计 => 数电发票
      const looksLikeVat = Boolean(fpdm || jym || (fphm && fphm.length !== 20));
      if (looksLikeVat) {
        if (!/^\d{12}$/.test(fpdm)) {
          throw new Error(
            `第 ${i + 1} 行增值税发票需填写 12 位发票代码（当前：${cellText(row, cols.code) || '空'}）`
          );
        }
        if (!/^\d{8}$/.test(fphm)) {
          throw new Error(
            `第 ${i + 1} 行增值税发票需填写 8 位发票号码（当前：${fphm || '空'}）`
          );
        }
        if (!/^\d{6}$/.test(jym)) {
          throw new Error(
            `第 ${i + 1} 行增值税发票校验码需填写后 6 位数字（当前：${cellText(row, cols.checkCode) || '空'}）`
          );
        }
        result.push({ rowIndex: i + 1, invoiceType: 'vat', fpdm, fphm, jym, kprq, kpje: '' });
        continue;
      }

      if (!/^\d{20}$/.test(fphm)) {
        throw new Error(`第 ${i + 1} 行数电发票需填写 20 位发票号码（当前：${fphm || '空'}）`);
      }
      const kpje = normalizeAmountValue(cellText(row, cols.amount));
      if (!kpje) throw new Error(`第 ${i + 1} 行数电发票价税合计无效：${cellText(row, cols.amount)}`);
      result.push({ rowIndex: i + 1, invoiceType: 'digital', fpdm: '', fphm, jym: '', kprq, kpje });
    }
    if (!result.length) throw new Error('Excel 中没有填写发票号码的有效数据行');
    return result;
  }

  async function clearFormFields() {
    // 先清校验码/号码等，最后清空发票代码，避免增值税模式残留字段
    for (const key of ['yzm', 'jym', 'kpje', 'fphm', 'fpdm']) {
      const field = findFieldInput(key);
      if (field) setInputElement(field, '');
    }
    await sleep(120);
  }

  async function fillFormForRow(row) {
    await waitFor(() => findFieldInput('fphm'), 8000);
    await clearFormFields();

    if (row.invoiceType === 'vat') {
      const fpdmInput = findFieldInput('fpdm');
      if (!fpdmInput) throw new Error('找不到发票代码输入框');
      setInputElement(fpdmInput, row.fpdm);
      const jymInput = await waitFor(() => findFieldInput('jym'), 5000, 100);
      if (!jymInput) throw new Error('填写 12 位发票代码后未出现「校验码」输入框');
      await setDateViaPicker(row.kprq);
      setInputElement(findFieldInput('fphm'), row.fphm);
      setInputElement(findFieldInput('jym'), row.jym);
    } else {
      const kpjeInput = await waitFor(() => findFieldInput('kpje'), 5000, 100);
      if (!kpjeInput) throw new Error('未出现「价税合计」输入框（数电发票表单未就绪）');
      await setDateViaPicker(row.kprq);
      setInputElement(findFieldInput('fphm'), row.fphm);
      setInputElement(findFieldInput('kpje'), row.kpje);
    }
    const yzm = findFieldInput('yzm');
    if (yzm) setInputElement(yzm, '');
    await sleep(250);
  }

  /** 校验码在输入时由官网实时校验；发现「校验码有误」返回提示文本，否则返回空串 */
  async function waitCheckCodeError(task) {
    if (!(task?.invoiceType === 'vat' || task?.jym)) return '';
    await sleep(350);
    const immediate = findCheckCodeError();
    if (immediate) return immediate;
    return (await waitFor(findCheckCodeError, 350, 50)) || '';
  }

  async function verifyCurrentInvoice(task, total, currentIndex) {
    // 增值税发票校验码错误时官网禁用「查验」按钮，直接判定不通过，不执行验证码识别
    const checkCodeError = await waitCheckCodeError(task);
    if (checkCodeError) {
      setProgress(`(${currentIndex}/${total}) ${task.sourceRef} ${checkCodeError}，不通过，跳过验证码识别`);
      return {
        captcha: '',
        attempts: 0,
        status: '不通过',
        resultText: checkCodeError,
        screenshotPath: '',
        error: ''
      };
    }
    let attempts = 0;
    let lastAnswer = '';
    while (true) {
      attempts += 1;
      setProgress(
        `(${currentIndex}/${total}) ${task.sourceRef} 第 ${attempts} 次验证码` +
          `（连续识别失败 ${consecutiveCaptchaFailures}/${MAX_CONSECUTIVE_CAPTCHA_FAILURES}）`
      );

      let img;
      let color;
      try {
        img = await refreshAndWaitCaptcha();
        color = readColorParam();
        for (let attempt = 0; color === 'yellow' && attempt < 2; attempt++) {
          img = await refreshAndWaitCaptcha();
          color = readColorParam();
        }
        if (color === 'yellow') throw new Error('题面为黄色干扰色，刷新 3 次仍未变化');
      } catch (err) {
        consecutiveCaptchaFailures += 1;
        if (consecutiveCaptchaFailures >= MAX_CONSECUTIVE_CAPTCHA_FAILURES) {
          throw makeBatchAbort(
            `连续 ${MAX_CONSECUTIVE_CAPTCHA_FAILURES} 次验证码识别失败（最后一次：${err?.message || err}）`
          );
        }
        continue;
      }

      const imageB64 = imageToBase64(img);
      const tempRecord = await sendMessage({ type: 'SAVE_CAPTCHA_TEMP', image_b64: imageB64, color });
      const solved = await sendSolveRequest(imageB64, color);
      if (!solved.ok) {
        await finalizeTemp(tempRecord?.ok ? tempRecord : null, false, {
          reason: 'api_error',
          toast: solved.error || '',
          invoiceNo: task.fphm,
          source: task.sourceRef
        });
        if (solved.fatal) {
          throw makeBatchAbort(solved.error || '打码服务异常');
        }
        consecutiveCaptchaFailures += 1;
        if (consecutiveCaptchaFailures >= MAX_CONSECUTIVE_CAPTCHA_FAILURES) {
          throw makeBatchAbort(
            `连续 ${MAX_CONSECUTIVE_CAPTCHA_FAILURES} 次验证码识别失败（最后一次 API：${solved.error || '识别失败'}）`
          );
        }
        continue;
      }

      const answer = String(solved.text || '').trim();
      if (!answer) {
        await finalizeTemp(tempRecord?.ok ? tempRecord : null, false, {
          reason: 'empty_answer',
          invoiceNo: task.fphm,
          source: task.sourceRef
        });
        consecutiveCaptchaFailures += 1;
        if (consecutiveCaptchaFailures >= MAX_CONSECUTIVE_CAPTCHA_FAILURES) {
          throw makeBatchAbort(`连续 ${MAX_CONSECUTIVE_CAPTCHA_FAILURES} 次验证码识别失败（识别结果为空）`);
        }
        continue;
      }
      lastAnswer = answer;

      setInputElement(findFieldInput('yzm'), answer);
      await sleep(280);
      setProgress(`(${currentIndex}/${total}) ${task.sourceRef} 提交查验（验证码 ${answer}）…`);
      const result = await clickSubmitAndWait();

      if (result.outcome === 'success') {
        await finalizeTemp(tempRecord?.ok ? tempRecord : null, true, { answer });
        consecutiveCaptchaFailures = 0;
        const dialog = findInvoiceDialog();
        const dialogText = cleanText(dialog);
        const mismatch = MISMATCH_PATTERN.test(dialogText);
        const correct = !mismatch;
        let resultText = '';
        const statusWrap = dialog?.querySelector('.invoice-check-status--left');
        if (statusWrap) {
          const statusLine = Array.from(statusWrap.querySelectorAll('span'))
            .map(span => cleanText(span))
            .find(text => /查验结果/.test(text));
          if (statusLine) resultText = statusLine;
        }
        if (!resultText) {
          resultText = mismatch ? '查验结果：经查验，发票信息不一致' : '发票详情（发票信息一致）';
        }

        let screenshotPath = '';
        let screenshotError = '';
        if (correct) {
          // 等弹窗入场动画完成（宽高/透明度稳定）再整标签截图
          await waitFor(
            () => {
              if (!dialog || !dialog.isConnected) return false;
              const rect = dialog.getBoundingClientRect();
              const style = window.getComputedStyle(dialog);
              return rect.width >= 300 && rect.height >= 200 && style.opacity !== '0';
            },
            2500,
            100
          );
          await sleep(450);
          const shot = await sendMessage({
            type: 'CAPTURE_TAB_SCREENSHOT',
            invoiceNo: task.fphm || '',
            timecode: ''
          });
          if (shot?.ok) screenshotPath = shot.path;
          else screenshotError = `截图失败：${shot?.error || '未知错误'}`;
        }
        await closeInvoiceDialog(dialog);
        return {
          captcha: answer,
          attempts,
          status: correct ? '正确' : '不一致',
          resultText,
          screenshotPath,
          error: screenshotError
        };
      }

      if (result.outcome === 'captcha_error') {
        await finalizeTemp(tempRecord?.ok ? tempRecord : null, false, {
          answer,
          toast: result.toast,
          reason: 'captcha_error',
          invoiceNo: task.fphm,
          source: task.sourceRef
        });
        consecutiveCaptchaFailures += 1;
        setProgress(
          `(${currentIndex}/${total}) 验证码错误（${answer}），连续失败 ${consecutiveCaptchaFailures}/${MAX_CONSECUTIVE_CAPTCHA_FAILURES}，继续重试…`
        );
        if (consecutiveCaptchaFailures >= MAX_CONSECUTIVE_CAPTCHA_FAILURES) {
          throw makeBatchAbort(
            `连续 ${MAX_CONSECUTIVE_CAPTCHA_FAILURES} 次验证码识别失败（最近一次提交：${answer}，提示：${
              result.toast || '验证码错误'
            }）`
          );
        }
        continue;
      }

      await finalizeTemp(tempRecord?.ok ? tempRecord : null, false, {
        answer,
        toast: result.toast || '',
        reason: result.outcome,
        invoiceNo: task.fphm,
        source: task.sourceRef
      });
      await sleep(500);
      const lateDialog = findInvoiceDialog();
      if (lateDialog) await closeInvoiceDialog(lateDialog);
      return {
        captcha: answer,
        attempts,
        status: '失败',
        resultText: result.toast || '',
        screenshotPath: '',
        error:
          result.outcome === 'timeout'
            ? '未检测到「发票详情」弹窗或验证码错误提示'
            : result.toast || '查验失败'
      };
    }
  }

  function summarize(rows, total, abortReason) {
    const correct = rows.filter(r => r.status === '正确').length;
    const mismatch = rows.filter(r => r.status === '不一致').length;
    const rejected = rows.filter(r => r.status === '不通过').length;
    const failed = rows.filter(r => r.status === '失败').length;
    const captchaAttempts = rows.reduce((sum, r) => sum + (Number(r.attempts) || 0), 0);
    return {
      total,
      processed: rows.length,
      correct,
      mismatch,
      rejected,
      failed,
      captchaAttempts,
      aborted: Boolean(abortReason),
      abortReason: abortReason || ''
    };
  }

  function base64ToFile(item, defaultMime = 'application/octet-stream') {
    const binary = atob(String(item?.b64 || ''));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const name = String(item?.name || 'file');
    const lower = name.toLowerCase();
    let mime = item?.type || defaultMime;
    if (lower.endsWith('.pdf')) mime = 'application/pdf';
    else if (lower.endsWith('.ofd')) mime = 'application/ofd';
    else if (lower.endsWith('.xlsx')) mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    else if (lower.endsWith('.xls')) mime = 'application/vnd.ms-excel';
    return new File([bytes], name, { type: mime });
  }

  function notifyDone(payload = {}) {
    try {
      chrome.runtime?.sendMessage?.({
        type: 'BATCH_DONE',
        jobId: currentJobId,
        ...payload
      })?.catch?.(() => {});
    } catch {
      // 忽略任务结束上报异常
    }
  }

  async function buildTasksFromJob(job) {
    if (job?.mode === 'pdf') {
      const files = Array.isArray(job.files) ? job.files : [];
      return files.map((item, i) => ({
        source: 'PDF/OFD',
        sourceRef: item?.name || `PDF-${i + 1}`,
        file: base64ToFile(item, 'application/pdf'),
        index: i + 1
      }));
    }
    if (job?.mode === 'excel') {
      const excelFile = base64ToFile(job.file || {}, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      const rows = await parseExcelFile(excelFile);
      return rows.map((row, i) => ({
        source: 'Excel',
        sourceRef: `第${row.rowIndex}行`,
        invoiceType: row.invoiceType,
        fpdm: row.fpdm || '',
        fphm: row.fphm,
        jym: row.jym || '',
        kprq: row.kprq,
        kpje: row.kpje || '',
        index: i + 1
      }));
    }
    throw new Error('未知的批量任务类型');
  }

  async function runBatch(job = {}) {
    if (running) throw new Error('当前页面已有任务正在运行');
    running = true;
    currentJobId = job.id || `job-${Date.now()}`;
    consecutiveCaptchaFailures = 0;

    const rows = [];
    let abortReason = '';
    let fatalError = '';
    let total = 0;
    let reportPath = '';

    try {
      const tasks = await buildTasksFromJob(job);
      if (!tasks.length) {
        throw new Error(job.mode === 'excel' ? 'Excel 中没有有效的发票记录' : '未选择 PDF/OFD 文件');
      }
      total = tasks.length;
      setProgress(`官网查验页已就绪，共 ${total} 条任务，准备开始…`);
      await waitFor(() => findFieldInput('fphm'), 12000);
      await dismissNoticeDialogs();

      for (let i = 0; i < tasks.length; i++) {
        const task = tasks[i];
        setProgress(`正在处理 ${i + 1}/${total}：${task.sourceRef}`);
        let attempts = 0;
        try {
          if (task.source === 'PDF/OFD') {
            setProgress(`(${i + 1}/${total}) 调用官网「导入」解析 ${task.sourceRef} …`);
            const imported = await importPdfOrOfd(task.file);
            task.invoiceType = imported.invoiceType;
            task.fpdm = imported.fpdm;
            task.fphm = imported.fphm;
            task.kprq = imported.kprq;
            task.kpje = imported.kpje;
            task.jym = imported.jym;
          } else {
            const typeLabel = task.invoiceType === 'vat' ? '增值税发票' : '数电发票';
            const detail =
              task.invoiceType === 'vat'
                ? `${task.fpdm} / ${task.fphm} / 校验码${task.jym} / ${task.kprq}`
                : `${task.fphm} / ${task.kprq} / ${task.kpje}`;
            setProgress(`(${i + 1}/${total}) 填写 ${task.sourceRef}（${typeLabel}）：${detail}`);
            await fillFormForRow(task);
          }
          const result = await verifyCurrentInvoice(task, total, i + 1);
          attempts = result.attempts || 0;
          const verifiedAt = formatDateTime();
          rows.push({
            index: i + 1,
            source: task.source,
            sourceRef: task.sourceRef,
            invoiceType: task.invoiceType || '',
            fpdm: task.fpdm || '',
            fphm: task.fphm || '',
            jym: task.jym || '',
            kprq: task.kprq || '',
            kpje: task.kpje || '',
            captcha: result.captcha || '',
            attempts,
            verifiedAt,
            status: result.status,
            conclusion: buildConclusion(result.status, result.error || ''),
            resultText: result.resultText || '',
            screenshotPath: result.screenshotPath || '',
            error: result.error || '',
            finishedAt: verifiedAt
          });
          setProgress(
            `(${i + 1}/${total}) ${task.sourceRef} 完成：${result.status}` +
              (result.screenshotPath ? `\n截图：${result.screenshotPath}` : '')
          );
        } catch (err) {
          const message = err?.message || String(err);
          if (err?.name === 'BatchAbortError') {
            abortReason = message;
            const failedAt = formatDateTime();
            rows.push({
              index: i + 1,
              source: task.source,
              sourceRef: task.sourceRef,
              invoiceType: task.invoiceType || '',
              fpdm: task.fpdm || '',
              fphm: task.fphm || '',
              jym: task.jym || '',
              kprq: task.kprq || '',
              kpje: task.kpje || '',
              captcha: '',
              attempts,
              verifiedAt: failedAt,
              status: '失败',
              conclusion: buildConclusion('失败', message),
              resultText: '',
              screenshotPath: '',
              error: message,
              finishedAt: failedAt
            });
            break;
          }
          const failedAt = formatDateTime();
          rows.push({
            index: i + 1,
            source: task.source,
            sourceRef: task.sourceRef,
            invoiceType: task.invoiceType || '',
            fpdm: task.fpdm || '',
            fphm: task.fphm || '',
            jym: task.jym || '',
            kprq: task.kprq || '',
            kpje: task.kpje || '',
            captcha: '',
            attempts,
            verifiedAt: failedAt,
            status: '失败',
            conclusion: buildConclusion('失败', message),
            resultText: '',
            screenshotPath: '',
            error: message,
            finishedAt: failedAt
          });
          setProgress(`(${i + 1}/${total}) ${task.sourceRef} 处理失败：${message}`);
          await closeAnyDialog();
        }
      }
    } catch (err) {
      fatalError = err?.message || String(err);
      abortReason = fatalError;
    } finally {
      running = false;
      const summary = summarize(rows, total, abortReason);
      try {
        const saved = await sendMessage({
          type: 'SAVE_REPORT',
          jobId: currentJobId,
          rows,
          summary,
          abortReason,
          url: location.href
        });
        if (saved?.ok) {
          reportPath = saved.csvPath || '';
        } else {
          console.warn('[AntiCap] 保存报告失败:', saved?.error);
        }
      } catch (err) {
        console.warn('[AntiCap] 保存报告异常:', err);
      }
      const lines = [
        abortReason
          ? `已中止：${abortReason}`
          : `批量查验完成：共 ${total} 条，正确 ${summary.correct}，不一致 ${summary.mismatch}，不通过 ${summary.rejected ?? 0}，失败 ${summary.failed}`,
        `已处理 ${summary.processed}/${total}，验证码尝试 ${summary.captchaAttempts} 次`,
        reportPath ? `报告：${reportPath}` : ''
      ].filter(Boolean);
      setProgress(lines.join('\n'), abortReason ? 'err' : 'ok');
      notifyDone({ summary, abortReason, fatalError, reportPath });
    }
  }

  async function closeAnyDialog() {
    for (let i = 0; i < 2; i++) {
      try {
        const invoiceDialog = findInvoiceDialog();
        if (invoiceDialog) await closeInvoiceDialog(invoiceDialog);
        const importDialog = findImportDialog();
        if (importDialog) await closeImportDialog(importDialog);
        await dismissNoticeDialogs();
        if (!findInvoiceDialog() && !findImportDialog()) return;
      } catch {
        // 忽略关闭异常
      }
      await sleep(250);
    }
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type !== 'RUN_BATCH') return false;
    if (running) {
      sendResponse({ ok: false, error: '当前页面已有任务正在运行' });
      return true;
    }
    runBatch(message.job || {}).catch(err => {
      running = false;
      const messageText = err?.message || String(err);
      notifyDone({
        summary: summarize([], 0, messageText),
        abortReason: messageText,
        fatalError: messageText,
        reportPath: ''
      });
    });
    sendResponse({ ok: true });
    return true;
  });

  if (onInvoicePage()) {
    try {
      chrome.runtime?.sendMessage?.({ type: 'CONTENT_READY', url: location.href })?.catch?.(() => {});
    } catch {
      // 忽略就绪通知异常
    }
  }
})();
