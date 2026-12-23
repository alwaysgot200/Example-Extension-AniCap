(() => {
  const MAX_PDF_BYTES = 500 * 1024;
  const $ = id => document.getElementById(id);

  const pdfInput = $('pdfInput');
  const excelInput = $('excelInput');
  const pdfListEl = $('pdfList');
  const excelListEl = $('excelList');
  const startBtn = $('startBtn');
  const statusBox = $('statusBox');
  const envInfo = $('envInfo');
  const openSettingsBtn = $('openSettings');
  const settingsModal = $('settingsModal');
  const apiKeyInput = $('apiKeyInput');
  const correctionDirInput = $('correctionDirInput');
  const invoiceDirInput = $('invoiceDirInput');
  const apiBaseInput = $('apiBaseInput');
  const serverUrlEl = $('serverUrl');
  const settingsStatus = $('settingsStatus');
  const correctionDirHint = $('correctionDirHint');
  const invoiceDirHint = $('invoiceDirHint');
  const openServerLinkBtn = $('openServerLink');

  let selectedMode = '';
  let pdfFiles = [];
  let excelFile = null;
  let busy = false;
  let jobRunning = false;
  let activeConfig = {
    env: '',
    apiBase: '',
    apiKey: '',
    correctionDir: '',
    invoiceDir: '',
    defaultCorrectionDir: 'AntiCap-captcha/corrections',
    defaultInvoiceDir: 'AntiCap-captcha/invoices'
  };
  let platformDownloadBase = 'Downloads';

  function updatePlatformDefaults(os) {
    if (os === 'win') platformDownloadBase = '%USERPROFILE%\\Downloads';
    else if (os === 'mac' || os === 'linux') platformDownloadBase = '~/Downloads';
    else if (os === 'cros') platformDownloadBase = 'Downloads';
    else platformDownloadBase = 'Downloads';
  }

  function joinDisplayPath(base, relative) {
    const separator = base.includes('\\') ? '\\' : '/';
    const rel = String(relative || '').replace(/\\/g, '/').replace(/\//g, separator);
    if (!rel) return base;
    return base.endsWith('\\') || base.endsWith('/') ? `${base}${rel}` : `${base}${separator}${rel}`;
  }

  function updateDirHints(correctionDir, invoiceDir) {
    const defaultCorrection = activeConfig.defaultCorrectionDir || 'AntiCap-captcha/corrections';
    const defaultInvoice = activeConfig.defaultInvoiceDir || 'AntiCap-captcha/invoices';
    const effectiveCorrection = String(correctionDir || '').trim() || defaultCorrection;
    const effectiveInvoice = String(invoiceDir || '').trim() || defaultInvoice;
    correctionDirHint.textContent =
      `验证码错误时的错误图片与说明 JSON 保存到此目录；相对浏览器默认下载目录，留空使用默认 ${defaultCorrection}。` +
      `当前系统默认位置：${joinDisplayPath(platformDownloadBase, effectiveCorrection)}`;
    invoiceDirHint.textContent =
      `验证成功且发票信息一致时的整标签截图保存到此目录；相对浏览器默认下载目录，留空使用默认 ${defaultInvoice}。` +
      `当前系统默认位置：${joinDisplayPath(platformDownloadBase, effectiveInvoice)}`;
  }

  function send(message) {
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage(message, response => {
          const lastError = chrome.runtime.lastError;
          if (lastError) {
            reject(new Error(lastError.message));
            return;
          }
          resolve(response);
        });
      } catch (err) {
        reject(err);
      }
    });
  }

  function formatSize(bytes) {
    const value = Number(bytes) || 0;
    if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(2)}MB`;
    return `${Math.max(1, Math.round(value / 1024))}KB`;
  }

  function setStatus(text, kind = '') {
    statusBox.textContent = text || '';
    statusBox.className = `status${kind ? ' ' + kind : ''}`;
    statusBox.hidden = !text;
  }

  function fileToBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const value = String(reader.result || '');
        const comma = value.indexOf(',');
        resolve(comma >= 0 ? value.slice(comma + 1) : value);
      };
      reader.onerror = () => reject(reader.error || new Error(`读取文件失败：${file.name}`));
      reader.readAsDataURL(file);
    });
  }

  function renderSelections() {
    if (pdfFiles.length) {
      pdfListEl.textContent =
        `已选择 ${pdfFiles.length} 个文件：\n` +
        pdfFiles
          .slice(0, 8)
          .map((f, i) => `${i + 1}. ${f.name}（${formatSize(f.size)}）`)
          .join('\n') +
        (pdfFiles.length > 8 ? `\n… 其余 ${pdfFiles.length - 8} 个` : '');
    } else {
      pdfListEl.textContent = '';
    }
    if (excelFile) {
      excelListEl.textContent = `已选择：${excelFile.name}（${formatSize(excelFile.size)}）\n提交后将在官网标签页中解析并逐行查验`;
    } else {
      excelListEl.textContent = '';
    }
    const ready =
      selectedMode === 'pdf' ? pdfFiles.length > 0 : selectedMode === 'excel' && Boolean(excelFile);
    startBtn.disabled = busy || jobRunning || !ready;
    startBtn.textContent = busy ? '正在提交…' : jobRunning ? '任务运行中…' : '开始查验';
  }

  async function refreshState() {
    try {
      const res = await send({ type: 'GET_STATE' });
      if (!res?.ok) return;
      jobRunning = Boolean(res.running);
      renderSelections();
    } catch {
      // 弹窗关闭过程中可能无法通信，忽略
    }
  }

  async function refreshActiveConfig() {
    const res = await send({ type: 'GET_ACTIVE_CONFIG' });
    if (!res?.ok) return null;
    activeConfig = {
      env: res.env || '',
      apiBase: res.apiBase || '',
      apiKey: res.apiKey || '',
      correctionDir: res.correctionDir || '',
      invoiceDir: res.invoiceDir || '',
      defaultCorrectionDir: res.defaultCorrectionDir || 'AntiCap-captcha/corrections',
      defaultInvoiceDir: res.defaultInvoiceDir || 'AntiCap-captcha/invoices'
    };
    updateDirHints(activeConfig.correctionDir, activeConfig.invoiceDir);
    return activeConfig;
  }

  async function loadEnvInfo() {
    try {
      const config = await refreshActiveConfig();
      if (!config) return;
      let host = config.apiBase || '';
      try {
        host = new URL(config.apiBase).host || host;
      } catch {
        // 保留原始地址
      }
      envInfo.textContent = `${config.env === 'production' ? '生产环境' : '开发环境'} · ${host}`;
    } catch {
      envInfo.textContent = '环境配置读取失败';
    }
  }

  function setSettingsStatus(text, kind = '') {
    settingsStatus.textContent = text || '';
    settingsStatus.className = `modal-status${kind ? ' ' + kind : ''}`;
    settingsStatus.hidden = !text;
  }

  function serverKeyManageUrl(apiBase) {
    let base = String(apiBase || '').trim().replace(/\/+$/, '').replace(/\/api\/v1$/i, '');
    if (!/^https?:\/\//i.test(base)) return '';
    return `${base}/admin/api-key/manage`;
  }

  async function openSettingsModal() {
    setSettingsStatus('');
    settingsModal.hidden = false;
    try {
      const config = await refreshActiveConfig();
      apiKeyInput.value = config?.apiKey || '';
      correctionDirInput.value = config?.correctionDir || '';
      invoiceDirInput.value = config?.invoiceDir || '';
      apiBaseInput.value = config?.apiBase || '';
    } catch {
      apiKeyInput.value = activeConfig.apiKey || '';
      correctionDirInput.value = activeConfig.correctionDir || '';
      invoiceDirInput.value = activeConfig.invoiceDir || '';
      apiBaseInput.value = activeConfig.apiBase || '';
    }
    updateDirHints(correctionDirInput.value, invoiceDirInput.value);
    serverUrlEl.textContent = apiBaseInput.value || '未配置';
    serverUrlEl.title = apiBaseInput.value || '';
    apiKeyInput.focus();
    apiKeyInput.select();
  }

  function closeSettingsModal() {
    settingsModal.hidden = true;
    setSettingsStatus('');
  }

  openSettingsBtn.addEventListener('click', openSettingsModal);
  $('closeSettings').addEventListener('click', closeSettingsModal);
  $('cancelSettings').addEventListener('click', closeSettingsModal);
  settingsModal.addEventListener('click', event => {
    if (event.target === settingsModal) closeSettingsModal();
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !settingsModal.hidden) closeSettingsModal();
  });

  apiBaseInput.addEventListener('input', () => {
    const preview = apiBaseInput.value.trim() || '未配置';
    serverUrlEl.textContent = preview;
    serverUrlEl.title = preview;
  });
  correctionDirInput.addEventListener('input', () => updateDirHints(correctionDirInput.value, invoiceDirInput.value));
  invoiceDirInput.addEventListener('input', () => updateDirHints(correctionDirInput.value, invoiceDirInput.value));

  openServerLinkBtn.addEventListener('click', async () => {
    const url = serverKeyManageUrl(apiBaseInput.value || activeConfig.apiBase);
    if (!url) {
      setSettingsStatus('服务器地址无效，无法打开密钥管理页面', 'err');
      return;
    }
    try {
      await chrome.tabs.create({ url });
    } catch {
      window.open(url, '_blank');
    }
  });

  $('saveSettings').addEventListener('click', async () => {
    const apiBase = apiBaseInput.value.trim();
    const apiKey = apiKeyInput.value.trim();
    const correctionDir = correctionDirInput.value.trim();
    const invoiceDir = invoiceDirInput.value.trim();
    try {
      const res = await send({ type: 'SAVE_SETTINGS', apiBase, apiKey, correctionDir, invoiceDir });
      if (!res?.ok) {
        setSettingsStatus(res?.error || '保存失败', 'err');
        return;
      }
      activeConfig.apiBase = res.apiBase || '';
      activeConfig.apiKey = res.apiKey || '';
      activeConfig.correctionDir = res.correctionDir || '';
      activeConfig.invoiceDir = res.invoiceDir || '';
      closeSettingsModal();
      loadEnvInfo();
      setStatus(apiKey ? '设置已保存' : '设置已保存（API Key 为空，请填写后再使用）', apiKey ? 'ok' : '');
    } catch (err) {
      setSettingsStatus(`保存失败：${err?.message || err}`, 'err');
    }
  });

  $('pickPdf').addEventListener('click', () => pdfInput.click());
  $('pickExcel').addEventListener('click', () => excelInput.click());

  pdfInput.addEventListener('change', () => {
    const files = Array.from(pdfInput.files || []);
    if (!files.length) return;
    const valid = [];
    const invalid = [];
    for (const file of files) {
      const lower = file.name.toLowerCase();
      if (!lower.endsWith('.pdf') && !lower.endsWith('.ofd')) {
        invalid.push(`${file.name}（格式不支持）`);
      } else if (file.size > MAX_PDF_BYTES) {
        invalid.push(`${file.name}（超过 500KB）`);
      } else {
        valid.push(file);
      }
    }
    if (valid.length) {
      selectedMode = 'pdf';
      pdfFiles = valid;
      excelFile = null;
      excelInput.value = '';
      if (invalid.length) {
        setStatus(`已忽略无效文件：\n${invalid.join('\n')}`, 'err');
      } else {
        setStatus('');
      }
    } else {
      selectedMode = '';
      pdfFiles = [];
      pdfInput.value = '';
      setStatus(`未找到有效 PDF/OFD 文件：\n${invalid.join('\n')}`, 'err');
    }
    renderSelections();
  });

  excelInput.addEventListener('change', () => {
    const file = excelInput.files?.[0] || null;
    if (!file) return;
    const lower = file.name.toLowerCase();
    if (!lower.endsWith('.xlsx') && !lower.endsWith('.xls')) {
      excelInput.value = '';
      setStatus('请选择 .xlsx 或 .xls 格式的 Excel 文件', 'err');
      return;
    }
    selectedMode = 'excel';
    excelFile = file;
    pdfFiles = [];
    pdfInput.value = '';
    setStatus('');
    renderSelections();
  });

  $('downloadTpl').addEventListener('click', async () => {
    try {
      const res = await send({ type: 'DOWNLOAD_EXCEL_TEMPLATE' });
      if (res?.ok) setStatus(`Excel 模板已下载：${res.path}`, 'ok');
      else setStatus(`下载模板失败：${res?.error || '未知错误'}`, 'err');
    } catch (err) {
      setStatus(`下载模板失败：${err?.message || err}`, 'err');
    }
  });

  startBtn.addEventListener('click', async () => {
    if (busy || jobRunning) return;
    if (selectedMode === 'pdf' && !pdfFiles.length) return;
    if (selectedMode === 'excel' && !excelFile) return;
    busy = true;
    renderSelections();
    setStatus('');
    try {
      let res;
      if (selectedMode === 'pdf') {
        const files = [];
        for (const file of pdfFiles) {
          files.push({
            name: file.name,
            size: file.size,
            type: file.type || 'application/pdf',
            b64: await fileToBase64(file)
          });
        }
        res = await send({ type: 'START_BATCH', mode: 'pdf', files });
      } else {
        res = await send({
          type: 'START_BATCH',
          mode: 'excel',
          file: {
            name: excelFile.name,
            size: excelFile.size,
            type: excelFile.type || '',
            b64: await fileToBase64(excelFile)
          }
        });
      }
      if (res?.ok) {
        setStatus('任务已提交，正在打开官网查验页…', 'ok');
        setTimeout(() => window.close(), 150);
      } else {
        setStatus(`启动失败：${res?.error || '未知错误'}`, 'err');
      }
    } catch (err) {
      setStatus(`启动失败：${err?.message || err}`, 'err');
    } finally {
      busy = false;
      renderSelections();
      refreshState();
    }
  });

  chrome.runtime
    .getPlatformInfo()
    .then(info => updatePlatformDefaults(info?.os || ''))
    .catch(() => updatePlatformDefaults(''))
    .finally(() => updateDirHints(activeConfig.correctionDir, activeConfig.invoiceDir));

  loadEnvInfo();
  refreshState();
  setInterval(refreshState, 1000);
})();
