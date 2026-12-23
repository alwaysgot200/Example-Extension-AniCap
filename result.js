(() => {
  const $ = id => document.getElementById(id);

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

  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatTime(value) {
    if (!value) return '';
    if (typeof value === 'string') return value.replace('T', ' ').replace(/\.\d+Z?$/, '').replace(/Z$/, '');
    try {
      const d = new Date(value);
      if (Number.isNaN(d.getTime())) return String(value);
      const pad = n => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    } catch {
      return String(value);
    }
  }

  function statusClass(status) {
    if (status === '正确') return 'ok';
    if (status === '不一致') return 'warn';
    if (status === '不通过') return 'reject';
    return 'err';
  }

  function setReportStatus(text, isError = false) {
    const el = $('reportStatus');
    el.textContent = text || '';
    el.className = `report-status${isError ? ' err' : ''}`;
    el.hidden = !text;
  }

  function render(state = {}, report = {}) {
    const summary = state.summary || report.summary || {};
    const rows = Array.isArray(report.rows) ? report.rows : [];
    const finishedAt = state.finishedAt || (report.savedAt ? new Date(report.savedAt).toISOString() : '');
    $('finishedAt').textContent = finishedAt ? `完成时间：${formatTime(finishedAt)}` : '查验结果';

    $('sumTotal').textContent = summary.total ?? rows.length;
    $('sumCorrect').textContent = summary.correct ?? 0;
    $('sumMismatch').textContent = summary.mismatch ?? 0;
    $('sumRejected').textContent = summary.rejected ?? 0;
    $('sumFailed').textContent = summary.failed ?? 0;

    const metaLines = [];
    if (summary.processed != null) {
      metaLines.push(`已处理：${summary.processed}/${summary.total ?? rows.length}`);
    }
    if (summary.captchaAttempts != null) {
      metaLines.push(`验证码尝试：${summary.captchaAttempts} 次`);
    }
    if (state.mode) {
      metaLines.push(`任务类型：${state.mode === 'excel' ? 'Excel 批量查验' : 'PDF/OFD 批量导入'}`);
    }
    $('metaInfo').textContent = metaLines.join('  ·  ');
    $('metaInfo').hidden = metaLines.length === 0;

    const banner = $('banner');
    if (state.fatalError || state.error) {
      banner.textContent = `任务异常：${state.fatalError || state.error}`;
      banner.className = 'banner';
      banner.hidden = false;
    } else if (state.abortReason) {
      banner.textContent = `任务已中止：${state.abortReason}`;
      banner.className = 'banner info';
      banner.hidden = false;
    } else {
      banner.hidden = true;
    }

    const body = $('resultBody');
    if (!rows.length) {
      body.innerHTML = '';
      $('emptyTip').hidden = false;
    } else {
      $('emptyTip').hidden = true;
      body.innerHTML = rows
        .map(row => {
          const cls = statusClass(row.status);
          const conclusion = row.conclusion || row.resultText || '';
          const extraNotes = [];
          if (row.screenshotPath) {
            extraNotes.push(`<div class="sub-text">截图：${escapeHtml(row.screenshotPath)}</div>`);
          }
          if (row.error) {
            extraNotes.push(`<div class="sub-text err">错误：${escapeHtml(row.error)}</div>`);
          }
          if (row.resultText && row.resultText !== conclusion) {
            extraNotes.push(`<div class="sub-text">说明：${escapeHtml(row.resultText)}</div>`);
          }
          return `
            <tr>
              <td>${escapeHtml(row.index ?? '')}</td>
              <td class="wrap">${escapeHtml(row.sourceRef || row.source || '')}</td>
              <td>${escapeHtml(row.fpdm || '')}</td>
              <td>${escapeHtml(row.fphm || '')}</td>
              <td>${escapeHtml(row.jym || '')}</td>
              <td>${escapeHtml(row.kprq || '')}</td>
              <td>${escapeHtml(row.kpje || '')}</td>
              <td>${escapeHtml(row.verifiedAt || row.finishedAt || '')}</td>
              <td><span class="badge ${cls}">${escapeHtml(row.status || '失败')}</span></td>
              <td class="wrap">${escapeHtml(conclusion)}</td>
              <td class="wrap">${extraNotes.length ? extraNotes.join('') : '<span class="sub-text">—</span>'}</td>
            </tr>`;
        })
        .join('');
    }
    $('rowCount').textContent = `共 ${rows.length} 条`;

    const paths = [];
    const csvPath = state.reportPath || report.csvPath || '';
    const jsonPath = state.report?.jsonPath || report.jsonPath || '';
    if (csvPath) paths.push(`CSV：${csvPath}`);
    if (jsonPath) paths.push(`JSON：${jsonPath}`);
    $('reportPaths').textContent = paths.length ? paths.join('\n') : '报告已生成，可点击右侧按钮重新下载';
  }

  async function loadResult() {
    try {
      const store = await chrome.storage.local.get(['anicapJobState', 'anicapLastReport']);
      render(store.anicapJobState || {}, store.anicapLastReport || {});
    } catch (err) {
      setReportStatus(`读取查验结果失败：${err?.message || err}`, true);
    }
  }

  async function download(format) {
    setReportStatus('');
    try {
      const res = await send({ type: 'DOWNLOAD_LAST_REPORT', format });
      if (res?.ok) {
        setReportStatus(`${format === 'json' ? 'JSON' : 'CSV'} 报告已下载：${res.path}`);
      } else {
        setReportStatus(`下载报告失败：${res?.error || '未知错误'}`, true);
      }
    } catch (err) {
      setReportStatus(`下载报告失败：${err?.message || err}`, true);
    }
  }

  $('downloadCsvBtn').addEventListener('click', () => download('csv'));
  $('downloadJsonBtn').addEventListener('click', () => download('json'));
  $('closeBtn').addEventListener('click', () => window.close());
  $('closeBtn2').addEventListener('click', () => window.close());

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && (changes.anicapJobState || changes.anicapLastReport)) {
      loadResult();
    }
  });

  loadResult();
})();
