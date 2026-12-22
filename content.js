/**
 * 增值税发票批量自动化查验助手（AniCap v0.4）
 *
 * 页面：https://inv-veri.chinatax.gov.cn/fpcygzfw/national-invoice-check
 *
 * 支持两种批量任务：
 *   1. PDF / OFD 批量：一次选择多个 PDF/OFD 发票文件，逐个调用官网「导入」按钮，
 *      自动填充表单 → 刷新/识别验证码 → 提交查验 → 结果判定 → 关闭弹窗 → 下一个文件；
 *   2. Excel 批量：下载模板填写 发票号码 / 开票日期 / 价税合计，逐行填写表单并自动查验。
 *
 * 关键规则：
 *   - 验证码错误：沿用临时保存/失败归档逻辑（AniCap-captcha/corrections/），继续重试；
 *     连续 10 次验证码识别失败则中止整批任务并报告原因；
 *   - 验证码正确必弹「发票详情」：若弹窗不含「经查验，发票信息不一致」则判定发票正确，
 *     对整标签截图保存到 AniCap-captcha/invoices/；否则判定不一致；
 *   - 无论正确/不一致/失败，处理完都点击「关闭」弹窗，等待下一任务；
 *   - 每次验证码正确都记录结果项，整批结束后生成 CSV + JSON 报告到 AniCap-captcha/reports/。
 */
(() => {
  const PAGE_PATH = '/fpcygzfw/national-invoice-check';
  const FIELD_LABELS = {
    fpdm: '发票代码',
    fphm: '发票号码',
    kprq: '开票日期',
    kpje: '价税合计',
    yzm: '验证码'
  };
  const ERROR_PATTERN =
    /(验证码.{0,12}(错误|不正确|有误|失效|过期|失败|不一致|不匹配|已过期|超时)|验证码校验失败|验证码输入错误|请输入正确的验证码)/;
  const MISMATCH_PATTERN = /经查验[，,]?\s*发票信息不一致|查验结果[：:]\s*[^，。\n]*不一致/;
  const IMPORT_FAIL_PATTERN =
    /(导入失败|上传失败|解析失败|导入异常|上传异常|文件.{0,8}(失败|错误|无效|格式|不支持|过大|超过|异常)|格式.{0,6}(错误|不支持|不正确)|不支持|无效文件|不合法|不正确|超过\s*500|大于\s*500|失败)/;
  const SUCCESS_PATTERN = /发票详情/;
  const MAX_CONSECUTIVE_CAPTCHA_FAILURES = 10;
  const IMPORT_MAX_BYTES = 500 * 1024;
  const TOAST_SELECTORS = ['.t-message', '.t-notification', '.t-toast', '.popup-message'].join(',');

  let host = null;
  let shadow = null;
  let ball = null;
  let statusEl = null;
  let overlayEl = null;
  let progressEl = null;
  let reportBarEl = null;
  let reportTextEl = null;
  let startBtn = null;
  let stopBtn = null;
  let pdfInput = null;
  let excelInput = null;
  let pdfListEl = null;
  let excelListEl = null;
  let running = false;
  let abortRequested = false;
  let selectedMode = '';
  let selectedPdfFiles = [];
  let selectedExcelFile = null;
  let excelRows = [];
  let lastReport = null;
  let consecutiveCaptchaFailures = 0;

  function onInvoicePage() {
    return location.pathname.includes(PAGE_PATH) || location.pathname.includes('national-invoice-check');
  }

  function ensureFloatBall() {
    if (host) {
      host.style.display = onInvoicePage() ? 'block' : 'none';
      return;
    }
    host = document.createElement('div');
    host.id = 'moni-tax-invoice-helper';
    host.style.cssText =
      'position:fixed;right:max(20px,env(safe-area-inset-right,0px));' +
      'bottom:max(92px,calc(env(safe-area-inset-bottom,0px) + 84px));' +
      'z-index:2147483647;display:block;';
    shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
        [hidden]{display:none !important}
        *{box-sizing:border-box}
        .wrap{display:flex;flex-direction:column;align-items:flex-end;gap:10px;font-family:system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
        .ball{position:relative;width:60px;height:60px;border-radius:50%;border:1px solid rgba(255,255,255,.4);cursor:pointer;
          background:linear-gradient(145deg,#3b82f6 0%,#2563eb 48%,#1d4ed8 100%);color:#fff;padding:0;
          box-shadow:0 10px 28px rgba(37,99,235,.42),0 3px 10px rgba(15,23,42,.22),inset 0 1px 0 rgba(255,255,255,.35);
          display:flex;align-items:center;justify-content:center;outline:none;touch-action:manipulation;
          -webkit-tap-highlight-color:transparent;transition:transform .18s ease,box-shadow .18s ease,filter .18s ease}
        .ball svg{width:30px;height:30px;display:block;filter:drop-shadow(0 1px 2px rgba(15,23,42,.18))}
        .ball::after{content:"";position:absolute;inset:-6px;border-radius:50%;border:1px solid rgba(59,130,246,.3);
          pointer-events:none;animation:ballPulse 2.8s ease-out infinite}
        .ball:hover{transform:translateY(-2px) scale(1.04);box-shadow:0 14px 34px rgba(37,99,235,.48),0 4px 12px rgba(15,23,42,.24),inset 0 1px 0 rgba(255,255,255,.4)}
        .ball:active{transform:scale(.96)}
        .ball:focus-visible{box-shadow:0 0 0 4px rgba(59,130,246,.35),0 10px 28px rgba(37,99,235,.42)}
        .ball.busy{background:linear-gradient(145deg,#fbbf24,#f59e0b 50%,#d97706);
          box-shadow:0 10px 28px rgba(245,158,11,.42),0 3px 10px rgba(15,23,42,.22),inset 0 1px 0 rgba(255,255,255,.4);
          animation:ballBusy 1.2s ease-in-out infinite}
        .ball.busy::after{border-color:rgba(245,158,11,.4)}
        @keyframes ballPulse{0%{transform:scale(.92);opacity:.7}70%{transform:scale(1.18);opacity:0}100%{opacity:0}}
        @keyframes ballBusy{0%,100%{filter:brightness(1)}50%{filter:brightness(1.08)}}
        .status{display:none;max-width:min(420px,calc(100vw - 32px));padding:10px 12px;border-radius:12px;
          background:rgba(15,23,42,.94);border:1px solid rgba(255,255,255,.12);color:#fff;font-size:12.5px;line-height:1.6;
          box-shadow:0 10px 28px rgba(15,23,42,.3);white-space:pre-wrap;word-break:break-word;
          backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px)}
        .status.show{display:block}
        .status.ok{background:rgba(20,83,45,.95);border-color:rgba(134,239,172,.28)}
        .status.err{background:rgba(127,29,29,.95);border-color:rgba(252,165,165,.28)}
        .overlay{position:fixed;inset:0;z-index:2147483646;padding:16px;background:rgba(15,23,42,.46);
          backdrop-filter:blur(3px);-webkit-backdrop-filter:blur(3px);display:flex;align-items:center;justify-content:center}
        .panel{width:min(560px,100%);max-height:min(760px,calc(100dvh - 32px));display:flex;flex-direction:column;
          overflow:hidden;background:#fff;border:1px solid rgba(226,232,240,.9);border-radius:20px;color:#0f172a;
          box-shadow:0 28px 70px rgba(15,23,42,.32),0 4px 14px rgba(15,23,42,.08)}
        .panel-head{display:flex;align-items:center;gap:12px;padding:16px 18px;flex-shrink:0;
          background:linear-gradient(135deg,#eff6ff 0%,#f0f9ff 55%,#ecfeff 100%);border-bottom:1px solid #e2e8f0}
        .brand-icon{width:40px;height:40px;border-radius:12px;flex-shrink:0;display:flex;align-items:center;justify-content:center;
          background:linear-gradient(145deg,#3b82f6,#1d4ed8);box-shadow:0 4px 12px rgba(37,99,235,.28)}
        .brand-icon svg{width:24px;height:24px;display:block}
        .head-text{flex:1;min-width:0}
        .panel-title{font-size:15px;font-weight:700;letter-spacing:.2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
        .panel-sub{font-size:11.5px;color:#64748b;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
        .close-btn{width:32px;height:32px;border-radius:50%;border:none;background:transparent;color:#64748b;font-size:20px;
          line-height:1;cursor:pointer;display:flex;align-items:center;justify-content:center;flex-shrink:0;
          transition:background .15s ease,color .15s ease}
        .close-btn:hover{background:rgba(15,23,42,.07);color:#0f172a}
        .panel-body{padding:16px 18px 18px;display:flex;flex-direction:column;gap:12px;overflow-y:auto;
          background:#f8fafc;overscroll-behavior:contain}
        .mode-card{border:1px solid #e2e8f0;border-radius:14px;padding:14px;background:#fff;box-shadow:0 1px 2px rgba(15,23,42,.04)}
        .mode-head{display:flex;align-items:center;gap:8px;margin-bottom:6px}
        .step-badge{width:24px;height:24px;border-radius:8px;background:#dbeafe;color:#1d4ed8;font-size:12px;font-weight:700;
          display:flex;align-items:center;justify-content:center;flex-shrink:0}
        .mode-title{font-size:13.5px;font-weight:700;color:#0f172a}
        .mode-desc{font-size:12px;line-height:1.65;color:#64748b;margin:0 0 10px}
        .row-btns{display:flex;flex-wrap:wrap;gap:8px}
        .btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:36px;padding:0 14px;
          border-radius:10px;border:1px solid #cbd5e1;background:#fff;color:#334155;font-size:12.5px;font-weight:600;
          cursor:pointer;white-space:nowrap;touch-action:manipulation;-webkit-tap-highlight-color:transparent;
          transition:border-color .15s ease,color .15s ease,background .15s ease,box-shadow .15s ease,transform .1s ease}
        .btn:hover{border-color:#93c5fd;color:#1d4ed8;background:#f8fbff}
        .btn:active{transform:translateY(1px)}
        .btn.primary{background:linear-gradient(135deg,#3b82f6,#2563eb);border-color:transparent;color:#fff;
          box-shadow:0 4px 12px rgba(37,99,235,.28)}
        .btn.primary:hover{background:linear-gradient(135deg,#2563eb,#1d4ed8);color:#fff;box-shadow:0 6px 16px rgba(37,99,235,.34)}
        .btn.secondary{background:#f1f5f9;border-color:#e2e8f0;color:#334155}
        .btn.secondary:hover{background:#e2e8f0;border-color:#cbd5e1;color:#0f172a}
        .btn.danger{background:linear-gradient(135deg,#ef4444,#dc2626);border-color:transparent;color:#fff;
          box-shadow:0 4px 12px rgba(220,38,38,.22)}
        .btn.danger:hover{background:linear-gradient(135deg,#dc2626,#b91c1c);color:#fff}
        .btn:disabled{opacity:.48;cursor:not-allowed;box-shadow:none;transform:none}
        .file-list{margin-top:10px;padding:9px 11px;border-radius:10px;background:#f1f5f9;border-left:3px solid #60a5fa;
          font-size:12px;line-height:1.7;color:#334155;white-space:pre-wrap;word-break:break-word;max-height:150px;overflow:auto}
        .file-list:empty{display:none}
        .panel-actions{display:flex;gap:10px;justify-content:flex-end;align-items:center;padding-top:2px}
        .panel-actions .btn{min-height:40px;padding:0 20px;font-size:13px}
        .progress{border-radius:12px;background:#eff6ff;border:1px solid #bfdbfe;padding:11px 12px;font-size:12px;
          line-height:1.65;color:#1e40af;white-space:pre-wrap;word-break:break-word;max-height:160px;overflow:auto}
        .report-bar{display:flex;align-items:center;justify-content:space-between;gap:10px;border-radius:12px;
          background:#f0fdf4;border:1px solid #bbf7d0;padding:10px 12px;font-size:12px;line-height:1.55;color:#166534;
          white-space:pre-wrap;word-break:break-word}
        .report-bar .btn{flex-shrink:0;min-height:32px;padding:0 12px}
        @media (max-width:640px), (hover:none) and (pointer:coarse){
          .ball{width:54px;height:54px}
          .ball svg{width:27px;height:27px}
          .overlay{align-items:flex-end;padding:0}
          .panel{width:100%;max-width:100%;max-height:calc(100dvh - 6px);border-radius:20px 20px 0 0;border-bottom:none}
          .panel-head{padding:14px 16px}
          .panel-body{padding:14px 16px calc(16px + env(safe-area-inset-bottom,0px));gap:10px}
          .mode-card{padding:12px;border-radius:12px}
          .row-btns{flex-direction:column}
          .row-btns .btn{width:100%;min-height:44px;font-size:13px}
          .panel-actions{position:sticky;bottom:-14px;margin:0 -16px;padding:10px 16px 4px;
            background:linear-gradient(180deg,rgba(248,250,252,0),#f8fafc 26%)}
          .panel-actions .btn{flex:1;min-height:44px}
          .report-bar{flex-wrap:wrap}
          .report-bar .btn{width:100%;min-height:40px}
          .status{font-size:12px}
        }
        @media (max-width:360px){
          .panel-title{font-size:14px}
          .mode-desc{font-size:11.5px}
        }
      </style>
      <div class="wrap">
        <div class="status" id="status"></div>
        <button class="ball" id="ball" type="button" title="增值税发票批量查验助手" aria-label="打开批量自动化发票查验面板">
          <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path d="M6 3.5h9.5L19 7v11.2c0 .8-.7 1.5-1.5 1.5H6.5c-.8 0-1.5-.7-1.5-1.5V5c0-.8.7-1.5 1.5-1.5Z" fill="#fff" fill-opacity=".96"/>
            <path d="M15.5 3.5V7H19" stroke="#1d4ed8" stroke-width="1.4" stroke-linejoin="round"/>
            <path d="M8 9.5h6M8 12.5h5M8 15.5h3" stroke="#2563eb" stroke-width="1.5" stroke-linecap="round"/>
            <circle cx="17" cy="17" r="4.6" fill="#22c55e" stroke="#fff" stroke-width="1.6"/>
            <path d="m14.9 17.1 1.4 1.4 2.6-2.8" stroke="#fff" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </button>
      </div>
      <div class="overlay" id="overlay" hidden>
        <div class="panel" role="dialog" aria-modal="true" aria-label="批量自动化发票查验">
          <div class="panel-head">
            <div class="brand-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none">
                <path d="M6 3.5h9.5L19 7v11.2c0 .8-.7 1.5-1.5 1.5H6.5c-.8 0-1.5-.7-1.5-1.5V5c0-.8.7-1.5 1.5-1.5Z" fill="#fff" fill-opacity=".96"/>
                <path d="M15.5 3.5V7H19" stroke="#1d4ed8" stroke-width="1.4" stroke-linejoin="round"/>
                <path d="M8 9.5h6M8 12.5h5M8 15.5h3" stroke="#2563eb" stroke-width="1.5" stroke-linecap="round"/>
                <circle cx="17" cy="17" r="4.6" fill="#22c55e" stroke="#fff" stroke-width="1.6"/>
                <path d="m14.9 17.1 1.4 1.4 2.6-2.8" stroke="#fff" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
            </div>
            <div class="head-text">
              <div class="panel-title">批量自动化发票查验</div>
              <div class="panel-sub" id="panelSub">PDF/OFD 官网导入解析 · Excel 逐条查验</div>
            </div>
            <button class="close-btn" id="closePanel" type="button" title="收起" aria-label="收起面板">×</button>
          </div>
          <div class="panel-body">
            <div class="mode-card">
              <div class="mode-head"><span class="step-badge">1</span><span class="mode-title">PDF / OFD 批量导入</span></div>
              <div class="mode-desc">一次选择多个 PDF/OFD 发票文件（单个 ≤500KB）。点击「开始查验」后，程序逐个点击官网「导入」按钮，由官网自动解析并填写表单，再自动识别验证码完成查验。</div>
              <div class="row-btns">
                <input type="file" id="pdfInput" accept=".pdf,.ofd,.PDF,.OFD" multiple hidden>
                <button class="btn" id="pickPdf" type="button">选择多个 PDF / OFD 文件</button>
              </div>
              <div class="file-list" id="pdfList"></div>
            </div>
            <div class="mode-card">
              <div class="mode-head"><span class="step-badge">2</span><span class="mode-title">Excel 批量查验</span></div>
              <div class="mode-desc">下载模板并填写「发票号码 / 开票日期 / 价税合计」，程序逐行填写官网表单并自动识别验证码查验。</div>
              <div class="row-btns">
                <button class="btn secondary" id="downloadTpl" type="button">下载 Excel 模板</button>
                <input type="file" id="excelInput" accept=".xlsx,.xls" hidden>
                <button class="btn" id="pickExcel" type="button">选择 Excel 文件</button>
              </div>
              <div class="file-list" id="excelList"></div>
            </div>
            <div class="panel-actions">
              <button class="btn danger" id="stopBtn" type="button" hidden>停止</button>
              <button class="btn primary" id="startBtn" type="button" disabled>开始查验</button>
            </div>
            <div class="progress" id="progress" hidden></div>
            <div class="report-bar" id="reportBar" hidden>
              <span id="reportText"></span>
              <button class="btn secondary" id="downloadReportBtn" type="button">下载报告</button>
            </div>
          </div>
        </div>
      </div>`;
    ball = shadow.getElementById('ball');
    statusEl = shadow.getElementById('status');
    overlayEl = shadow.getElementById('overlay');
    progressEl = shadow.getElementById('progress');
    reportBarEl = shadow.getElementById('reportBar');
    reportTextEl = shadow.getElementById('reportText');
    startBtn = shadow.getElementById('startBtn');
    stopBtn = shadow.getElementById('stopBtn');
    pdfInput = shadow.getElementById('pdfInput');
    excelInput = shadow.getElementById('excelInput');
    pdfListEl = shadow.getElementById('pdfList');
    excelListEl = shadow.getElementById('excelList');

    ball.addEventListener('click', () => {
      overlayEl.hidden = !overlayEl.hidden;
    });
    shadow.getElementById('closePanel').addEventListener('click', () => {
      overlayEl.hidden = true;
    });
    overlayEl.addEventListener('click', event => {
      if (event.target === overlayEl) overlayEl.hidden = true;
    });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && overlayEl && !overlayEl.hidden) overlayEl.hidden = true;
    });
    chrome.runtime?.onMessage?.addListener(message => {
      if (message?.type === 'TOGGLE_PANEL' && onInvoicePage()) {
        overlayEl.hidden = !overlayEl.hidden;
      }
    });
    shadow.getElementById('pickPdf').addEventListener('click', () => pdfInput.click());
    shadow.getElementById('pickExcel').addEventListener('click', () => excelInput.click());
    shadow.getElementById('downloadTpl').addEventListener('click', async () => {
      const res = await sendMessage({ type: 'DOWNLOAD_EXCEL_TEMPLATE' });
      if (res?.ok) {
        setStatus(`Excel 模板已下载：${res.path}`, 'ok');
        setProgress(`Excel 模板已下载：${res.path}`);
      } else {
        setStatus(`下载模板失败：${res?.error || '未知错误'}`, 'err');
      }
    });
    startBtn.addEventListener('click', () => {
      if (!running) startBatch();
    });
    stopBtn.addEventListener('click', () => {
      if (running) {
        abortRequested = true;
        setProgress('收到停止指令，正在结束当前步骤…');
      }
    });
    shadow.getElementById('downloadReportBtn').addEventListener('click', async () => {
      if (!lastReport) return;
      const res = await sendMessage({
        type: 'SAVE_REPORT',
        rows: lastReport.rows,
        summary: lastReport.summary,
        abortReason: lastReport.abortReason,
        url: location.href
      });
      if (res?.ok) {
        lastReport.csvPath = res.csvPath;
        showReportBar(res.csvPath, lastReport.summary, lastReport.abortReason);
        setStatus(`报告已重新下载：${res.csvPath}`, 'ok');
      } else {
        setStatus(`下载报告失败：${res?.error || '未知错误'}`, 'err');
      }
    });

    pdfInput.addEventListener('change', () => {
      selectedPdfFiles = Array.from(pdfInput.files || []);
      if (selectedPdfFiles.length) {
        selectedMode = 'pdf';
        selectedExcelFile = null;
        excelRows = [];
        excelInput.value = '';
      }
      renderSelections();
    });
    excelInput.addEventListener('change', async () => {
      const file = excelInput.files?.[0] || null;
      if (!file) return;
      selectedMode = 'excel';
      selectedExcelFile = file;
      selectedPdfFiles = [];
      pdfInput.value = '';
      excelRows = [];
      setProgress(`正在解析 Excel：${file.name} …`);
      try {
        excelRows = await parseExcelFile(file);
        setProgress(`Excel 解析成功：${file.name}，共 ${excelRows.length} 条有效发票记录`);
      } catch (err) {
        excelRows = [];
        selectedMode = '';
        setStatus(`Excel 解析失败：${err?.message || err}`, 'err');
        setProgress(`Excel 解析失败：${err?.message || err}`);
      }
      renderSelections();
    });

    document.documentElement.appendChild(host);
    if (!onInvoicePage()) host.style.display = 'none';
    renderSelections();
    sendMessage({ type: 'GET_ACTIVE_CONFIG' })
      .then(res => {
        const panelSubEl = shadow.getElementById('panelSub');
        if (!res?.ok || !panelSubEl) return;
        let hostLabel = res.apiBase || '';
        try {
          hostLabel = new URL(res.apiBase).host || hostLabel;
        } catch {
          // 保留原始地址
        }
        const envLabel = res.env === 'production' ? '生产环境' : '开发环境';
        panelSubEl.textContent = `${envLabel} · ${hostLabel} · PDF/OFD 官网导入解析`;
      })
      .catch(() => {});
  }

  function setStatus(text, kind) {
    if (!statusEl) return;
    statusEl.textContent = text || '';
    statusEl.className = `status${text ? ' show' : ''}${kind ? ' ' + kind : ''}`;
  }

  function setProgress(text, kind) {
    if (progressEl) {
      progressEl.hidden = !text;
      progressEl.textContent = text || '';
    }
    setStatus(text, kind);
  }

  function renderSelections() {
    if (pdfListEl) {
      if (selectedPdfFiles.length) {
        pdfListEl.textContent =
          `已选择 ${selectedPdfFiles.length} 个文件：\n` +
          selectedPdfFiles
            .slice(0, 8)
            .map((f, i) => `${i + 1}. ${f.name}（${Math.max(1, Math.round(f.size / 1024))}KB）`)
            .join('\n') +
          (selectedPdfFiles.length > 8 ? `\n… 其余 ${selectedPdfFiles.length - 8} 个` : '');
      } else {
        pdfListEl.textContent = '';
      }
    }
    if (excelListEl) {
      if (selectedExcelFile && excelRows.length) {
        excelListEl.textContent =
          `已选择：${selectedExcelFile.name}\n有效记录 ${excelRows.length} 条：\n` +
          excelRows
            .slice(0, 4)
            .map(r => `第${r.rowIndex}行  ${r.fphm}  ${r.kprq}  ${r.kpje}`)
            .join('\n') +
          (excelRows.length > 4 ? `\n… 其余 ${excelRows.length - 4} 条` : '');
      } else if (selectedExcelFile) {
        excelListEl.textContent = `已选择：${selectedExcelFile.name}（无有效记录）`;
      } else {
        excelListEl.textContent = '';
      }
    }
    if (startBtn) {
      const ready = selectedMode === 'pdf' ? selectedPdfFiles.length > 0 : selectedMode === 'excel' && excelRows.length > 0;
      startBtn.disabled = running || !ready;
    }
    if (stopBtn) stopBtn.hidden = !running;
    if (ball) ball.classList.toggle('busy', running);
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
    return error ? `查验失败：${error}` : '查验失败';
  }

  function findFieldInput(key) {
    const byClass = document.querySelector(`.t-form-item__${key} input`);
    if (byClass) return byClass;
    const label = FIELD_LABELS[key];
    if (!label) return null;
    for (const item of document.querySelectorAll('.t-form__item, .t-form-item')) {
      const labelEl = item.querySelector('.t-form__label');
      if (!labelEl || !cleanText(labelEl).includes(label)) continue;
      const input = item.querySelector('input');
      if (input) return input;
    }
    return null;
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
      const candidate =
        document.querySelector('form.t-form button[type="submit"]') || document.querySelector('form button[type="submit"]');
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
      console.warn('[AniCap] 归档验证码图片失败:', result.error);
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

  function makeAbort(message) {
    const error = new Error(message);
    error.name = 'AbortError';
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
    for (const key of ['fpdm', 'fphm', 'kprq', 'kpje', 'yzm']) {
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
        if (abortRequested) throw makeAbort('用户手动停止');
        const fphm = findFieldInput('fphm')?.value?.trim() || '';
        const kpje = findFieldInput('kpje')?.value?.trim() || '';
        const kprq = findFieldInput('kprq')?.value?.trim() || '';
        // 官网导入成功后表单会填充参数并保留验证码区域（题面颜色提示可能需刷新后才出现）
        const captchaReady = Boolean(findCaptchaImg() || findFieldInput('yzm'));
        const currentDialog = findImportDialog();
        // 官网解析成功的判据：验证码 + 发票号码/开票日期/价税合计参数均已出现
        if (fphm && kprq && kpje && captchaReady) {
          if (currentDialog) await closeImportDialog(currentDialog);
          await sleep(250);
          return { fphm, kprq, kpje };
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

        // 点击「导入」后 3 秒内未出现价税合计（或参数/验证码未就绪），立即判定官网解析失败
        if (Date.now() - clickedAt > 3000) {
          const failHit = watcher.hits.find(hit => IMPORT_FAIL_PATTERN.test(hit.text) && !/导入成功/.test(hit.text));
          await closeImportDialog(currentDialog);
          if (!kpje) {
            throw new Error(failHit ? failHit.text : '导入后 3 秒内未出现价税合计（文件可能无效或解析失败）');
          }
          throw new Error(failHit ? failHit.text : '导入后 3 秒内未完整填充发票参数（文件可能无效或解析失败）');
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
      const no = cells.findIndex(c => c.includes('发票号码') || c.includes('发票号') || c === 'fphm');
      const date = cells.findIndex(c => c.includes('开票日期') || c.includes('日期') || c === 'kprq');
      const amount = cells.findIndex(
        c => c.includes('价税合计') || c.includes('开具金额') || c.includes('金额') || c === 'kpje'
      );
      if (no >= 0 && date >= 0 && amount >= 0) {
        headerIndex = i;
        cols = { no, date, amount };
        break;
      }
    }
    if (headerIndex < 0 || !cols) {
      throw new Error('Excel 表头需包含：发票号码、开票日期、价税合计');
    }

    const result = [];
    for (let i = headerIndex + 1; i < rows.length; i++) {
      const row = rows[i] || [];
      const fphm = String(row[cols.no] ?? '').replace(/\s+/g, '').trim();
      if (!fphm) continue;
      const kprq = normalizeDateValue(row[cols.date]);
      if (!kprq) throw new Error(`第 ${i + 1} 行开票日期无效：${row[cols.date]}`);
      const kpje = normalizeAmountValue(row[cols.amount]);
      if (!kpje) throw new Error(`第 ${i + 1} 行价税合计无效：${row[cols.amount]}`);
      result.push({ rowIndex: i + 1, fphm, kprq, kpje });
    }
    if (!result.length) throw new Error('Excel 中没有填写发票号码的有效数据行');
    return result;
  }

  async function fillFormForRow(row) {
    await waitFor(() => findFieldInput('fphm'), 8000);
    const fpdm = findFieldInput('fpdm');
    if (fpdm) setInputElement(fpdm, '');
    await setDateViaPicker(row.kprq);
    setInputElement(findFieldInput('fphm'), row.fphm);
    setInputElement(findFieldInput('kpje'), row.kpje);
    const yzm = findFieldInput('yzm');
    if (yzm) setInputElement(yzm, '');
    await sleep(250);
  }

  async function verifyCurrentInvoice(task, total, currentIndex) {
    let attempts = 0;
    let lastAnswer = '';
    while (true) {
      if (abortRequested) throw makeAbort('用户手动停止');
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
    const failed = rows.filter(r => r.status === '失败').length;
    const captchaAttempts = rows.reduce((sum, r) => sum + (Number(r.attempts) || 0), 0);
    return {
      total,
      processed: rows.length,
      correct,
      mismatch,
      failed,
      captchaAttempts,
      aborted: Boolean(abortReason),
      abortReason: abortReason || ''
    };
  }

  function showReportBar(path, summary, abortReason) {
    if (!reportBarEl || !reportTextEl) return;
    reportBarEl.hidden = false;
    reportTextEl.textContent =
      `报告已生成：${path}\n正确 ${summary.correct}，不一致 ${summary.mismatch}，失败 ${summary.failed}，共 ${summary.processed}/${summary.total} 条` +
      (abortReason ? `\n中止原因：${abortReason}` : '');
  }

  async function startBatch() {
    if (running) return;
    const tasks =
      selectedMode === 'pdf'
        ? selectedPdfFiles.map((file, i) => ({
            source: 'PDF/OFD',
            sourceRef: file.name,
            file,
            index: i + 1
          }))
        : excelRows.map((row, i) => ({
            source: 'Excel',
            sourceRef: `第${row.rowIndex}行`,
            fphm: row.fphm,
            kprq: row.kprq,
            kpje: row.kpje,
            index: i + 1
          }));
    if (!tasks.length) return;

    running = true;
    abortRequested = false;
    consecutiveCaptchaFailures = 0;
    lastReport = null;
    if (reportBarEl) reportBarEl.hidden = true;
    renderSelections();

    const rows = [];
    let abortReason = '';
    let fatalError = '';
    const total = tasks.length;

    try {
      await waitFor(() => findFieldInput('fphm'), 10000);
      await dismissNoticeDialogs();

      for (let i = 0; i < tasks.length; i++) {
        if (abortRequested) {
          abortReason = '用户手动停止';
          break;
        }
        const task = tasks[i];
        setProgress(`正在处理 ${i + 1}/${total}：${task.sourceRef}`);
        let attempts = 0;
        try {
          if (task.source === 'PDF/OFD') {
            setProgress(`(${i + 1}/${total}) 调用官网「导入」解析 ${task.sourceRef} …`);
            const imported = await importPdfOrOfd(task.file);
            task.fphm = imported.fphm;
            task.kprq = imported.kprq;
            task.kpje = imported.kpje;
          } else {
            setProgress(`(${i + 1}/${total}) 填写 ${task.sourceRef}：${task.fphm} / ${task.kprq} / ${task.kpje}`);
            await fillFormForRow(task);
          }
          const result = await verifyCurrentInvoice(task, total, i + 1);
          attempts = result.attempts || 0;
          const verifiedAt = formatDateTime();
          rows.push({
            index: i + 1,
            source: task.source,
            sourceRef: task.sourceRef,
            fphm: task.fphm || '',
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
              fphm: task.fphm || '',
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
          if (err?.name === 'AbortError') {
            abortReason = '用户手动停止';
            break;
          }
          const failedAt = formatDateTime();
          rows.push({
            index: i + 1,
            source: task.source,
            sourceRef: task.sourceRef,
            fphm: task.fphm || '',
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
      renderSelections();
      const summary = summarize(rows, total, abortReason);
      lastReport = { rows, summary, abortReason };
      let reportPath = '';
      try {
        const saved = await sendMessage({
          type: 'SAVE_REPORT',
          rows,
          summary,
          abortReason,
          url: location.href
        });
        if (saved?.ok) {
          reportPath = saved.csvPath;
          lastReport.csvPath = reportPath;
          showReportBar(reportPath, summary, abortReason);
        } else {
          console.warn('[AniCap] 保存报告失败:', saved?.error);
        }
      } catch (err) {
        console.warn('[AniCap] 保存报告异常:', err);
      }
      const lines = [
        abortReason
          ? `已中止：${abortReason}`
          : `批量查验完成：共 ${total} 条，正确 ${summary.correct}，不一致 ${summary.mismatch}，失败 ${summary.failed}`,
        `已处理 ${summary.processed}/${total}，验证码尝试 ${summary.captchaAttempts} 次`,
        reportPath ? `报告：${reportPath}` : ''
      ].filter(Boolean);
      setProgress(lines.join('\n'), abortReason ? 'err' : 'ok');
      if (overlayEl) overlayEl.hidden = false;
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

  ensureFloatBall();
  setInterval(ensureFloatBall, 1000);
})();
