(() => {
  const MAX_PDF_BYTES = 500 * 1024;
  const $ = id => document.getElementById(id);

  const pdfInput = $('pdfInput');
  const excelInput = $('excelInput');
  const pdfListEl = $('pdfList');
  const excelListEl = $('excelList');
  const startBtn = $('startBtn');
  const statusBox = $('statusBox');
  const progressBox = $('progressBox');
  const reportBar = $('reportBar');
  const reportText = $('reportText');
  const envInfo = $('envInfo');

  let selectedMode = '';
  let pdfFiles = [];
  let excelFile = null;
  let busy = false;
  let jobRunning = false;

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

  function renderJobState(res) {
    if (!res?.ok) return;
    const state = res.state || {};
    jobRunning = Boolean(res.running);
    if (jobRunning) {
      progressBox.hidden = false;
      progressBox.textContent =
        (state.text || '正在官网标签页自动查验…') + '\n\n可关闭本弹窗，后台会继续运行；完成后自动关闭官网标签并下载报告。';
      setStatus('');
    } else {
      progressBox.hidden = true;
      if (state.id && (state.status === 'done' || state.status === 'error')) {
        setStatus(state.text || (state.status === 'done' ? '批量查验完成' : '任务失败'), state.status === 'done' ? 'ok' : 'err');
      }
    }
    const reportPath = state.reportPath || res.lastReport?.csvPath || '';
    if (reportPath || res.hasLastReport) {
      reportBar.hidden = false;
      const summary = state.summary || res.lastReport?.summary || {};
      const summaryText =
        summary.total != null
          ? `（共 ${summary.total} 条：正确 ${summary.correct ?? 0}，不一致 ${summary.mismatch ?? 0}，失败 ${summary.failed ?? 0}）`
          : '';
      reportText.textContent = reportPath ? `最近报告：${reportPath}${summaryText}` : `最近报告可下载${summaryText}`;
    } else {
      reportBar.hidden = true;
    }
    renderSelections();
  }

  async function refreshState() {
    try {
      const res = await send({ type: 'GET_STATE' });
      renderJobState(res);
    } catch {
      // 弹窗关闭过程中可能无法通信，忽略
    }
  }

  async function loadEnvInfo() {
    try {
      const res = await send({ type: 'GET_ACTIVE_CONFIG' });
      if (!res?.ok) return;
      let host = res.apiBase || '';
      try {
        host = new URL(res.apiBase).host || host;
      } catch {
        // 保留原始地址
      }
      envInfo.textContent = `${res.env === 'production' ? '生产环境' : '开发环境'} · ${host}`;
    } catch {
      envInfo.textContent = '环境配置读取失败';
    }
  }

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

  $('downloadReportBtn').addEventListener('click', async () => {
    try {
      const res = await send({ type: 'DOWNLOAD_LAST_REPORT' });
      if (res?.ok) setStatus(`报告已下载：${res.path}`, 'ok');
      else setStatus(`下载报告失败：${res?.error || '未知错误'}`, 'err');
    } catch (err) {
      setStatus(`下载报告失败：${err?.message || err}`, 'err');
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

  loadEnvInfo();
  refreshState();
  setInterval(refreshState, 1000);
})();
