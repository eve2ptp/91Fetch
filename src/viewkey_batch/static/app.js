const UI_STATE_KEY = "viewkey-ui-state";

function savedUiState() {
  try { return JSON.parse(localStorage.getItem(UI_STATE_KEY) || "{}"); }
  catch (_) { return {}; }
}

const saved = savedUiState();
const state = {
  videos: [],
  statuses: {},
  downloadedKeys: new Set(),
  downloads: [],
  downloadCounts: {},
  settings: null,
  downloadPollTimer: null,
  selected: new Set(),
  downloadSelected: new Set(),
  mode: saved.mode === "direct" ? "category" : (saved.mode || "category"),
  activeView: saved.activeView || "catalog",
  category: saved.category || "latest",
  page: Number(saved.page) || 1,
  pagination: {has_previous: false, has_next: false},
  browseRequest: 0,
  resolveRequest: 0,
  resolveTimer: null,
  lastResolvedKey: "",
  pendingResolveKey: "",
  animationTimer: null,
  jobId: null,
  jobTimer: null,
  captchaSid: null,
  captchaMode: "slider",
  captchaRequest: 0,
  slider: {
    w: 320,
    h: 160,
    p: 60,
    y: 0,
    maxX: 260,
    cur: 0,
    drag: false,
    sx: 0,
    sy: 0,
    t0: 0,
    track: [],
    busy: false,
    passed: false,
    ptype: "-",
    reloadTimer: null,
  },
  downloadSignature: "",
  downloadFilter: "pending",
  settingsSection: saved.settingsSection || "settingsAccount",
  lastErrorToast: "",
  lastErrorAt: 0,
};

const $ = (selector) => document.querySelector(selector);
const escapeHtml = (value = "") => String(value).replace(/[&<>'"]/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;","'":"&#39;",'"':"&quot;"})[c]);

function toast(message, error = false) {
  if (error) {
    const now = Date.now();
    if (state.lastErrorToast === message && now - state.lastErrorAt < 8000) return;
    state.lastErrorToast = message;
    state.lastErrorAt = now;
  }
  const node = document.createElement("div");
  node.className = `toast${error ? " error" : ""}`;
  node.textContent = message;
  $("#toastRegion").append(node);
  setTimeout(() => node.remove(), 4200);
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: {"Content-Type": "application/json"},
    cache: "no-store",
    ...options,
  });
  const body = await response.text();
  let data = {};
  try { data = body ? JSON.parse(body) : {}; } catch (_) { data = {detail: body || "服务器未返回 JSON"}; }
  if (!response.ok) throw new Error(`服务器返回异常（HTTP ${response.status}）：${data.detail || "请求失败"}`);
  return data;
}

// identity 是后端的去重主键；旧数据没有 identity 字段时回退到 viewkey
const videoKey = (video) => video.identity || video.viewkey;

// 提取用户输入中的 viewkey（支持纯 viewkey、viewkey=... 及视频详情页 URL）
function extractLookupViewkey(raw, { strictAuto = false } = {}) {
  const text = (raw || "").trim();
  if (!text) return "";
  const paramMatch = text.match(/(?:^|[?&\s])viewkey=([a-zA-Z0-9_-]{6,64})/i);
  if (paramMatch) return paramMatch[1];
  if (strictAuto) {
    // 自动触发时要求纯十六进制且至少包含数字，避免误把普通英文关键词当作 viewkey
    return /^(?=[0-9a-fA-F]{8,64}$)(?=.*\d)[0-9a-fA-F]+$/.test(text) ? text : "";
  }
  return /^[a-zA-Z0-9_-]{6,64}$/.test(text) ? text : "";
}

function visibleVideos() {
  const rawQuery = $("#searchInput").value.trim();
  const query = rawQuery.toLowerCase();
  const lookupKey = extractLookupViewkey(rawQuery).toLowerCase();
  return state.videos.filter(video => {
    const sources = video.sources?.length ? video.sources : [video.source];
    const inSource = state.mode !== "category" || sources.includes(state.category);
    if (!query) return inSource;
    const haystack = `${video.title} ${video.author} ${video.viewkey} ${video.page_url || ""}`.toLowerCase();
    const matches = haystack.includes(query) || (lookupKey && String(video.viewkey || "").toLowerCase().includes(lookupKey));
    return inSource && matches;
  });
}

function persistUiState() {
  localStorage.setItem(UI_STATE_KEY, JSON.stringify({
    activeView: state.activeView,
    mode: state.mode,
    category: state.category,
    page: state.page,
    settingsSection: state.settingsSection,
    search: $("#searchInput")?.value || "",
  }));
}

function syncRoute(replace = false) {
  const params = new URLSearchParams({category: state.category, page: String(state.page)});
  const hash = state.activeView === "downloads" ? "#/downloads" : state.activeView === "settings" ? "#/settings" : `#/catalog?${params}`;
  history[replace ? "replaceState" : "pushState"](null, "", hash);
  persistUiState();
}

function readRoute() {
  const match = location.hash.match(/^#\/(catalog|downloads|settings)(?:\?(.*))?$/);
  if (!match) return;
  state.activeView = match[1];
  const params = new URLSearchParams(match[2] || "");
  if (params.get("category")) state.category = params.get("category");
  if (/^\d+$/.test(params.get("page") || "")) state.page = Math.max(1, Number(params.get("page")));
}

function stateText(status) {
  const labels = {queued: "等待下载", downloading: "正在下载", completed: "下载完成", failed: "下载失败"};
  return labels[status?.state] || "";
}

function formatBytes(bytes) {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** index).toFixed(index > 1 ? 1 : 0)} ${units[index]}`;
}

function render(animate = false) {
  const videos = visibleVideos();
  const resultCount = $("#resultCount");
  if (resultCount) resultCount.textContent = videos.length;
  $("#selectedCount").textContent = state.selected.size;
  $("#catalogBadge").textContent = state.videos.length;
  $("#downloadButton").disabled = state.selected.size === 0;
  $("#removeButton").disabled = state.selected.size === 0;
  $("#selectAll").checked = videos.length > 0 && videos.every(v => state.selected.has(videoKey(v)));
  $("#selectAll").indeterminate = videos.some(v => state.selected.has(videoKey(v))) && !$("#selectAll").checked;
  $("#emptyState").classList.toggle("hidden", videos.length > 0);
  $("#videoGrid").classList.toggle("hidden", videos.length === 0);
  $("#pagination")?.classList.toggle("hidden", state.mode === "direct");

  const grid = $("#videoGrid");
  const existing = new Map([...grid.children].map(card => [card.dataset.key, card]));
  videos.forEach((video, index) => {
    const key = videoKey(video);
    const selected = state.selected.has(key);
    const status = state.statuses[key];
    let card = existing.get(key);
    const contentSignature = JSON.stringify([video.title, video.author, video.thumbnail_url, video.duration, video.views]);
    if (card && card.dataset.contentSignature !== contentSignature) {
      card.remove();
      card = null;
    }
    if (!card) {
      const template = document.createElement("template");
      template.innerHTML = `<article class="video-card" data-key="${escapeHtml(key)}">
        <div class="thumb">
          <img src="${escapeHtml(video.thumbnail_url)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display='none'">
          <div class="downloaded-badge-slot"></div>
          <label class="card-select check-control" title="选择视频">
            <input type="checkbox"><span></span>
          </label>
          ${video.duration ? `<span class="duration">${escapeHtml(video.duration)}</span>` : ""}
        </div>
        <div class="card-body">
          <h3 class="video-title" title="${escapeHtml(video.title)}">${escapeHtml(video.title || "未命名视频")}</h3>
          <div class="metadata">
            <span class="author">${escapeHtml(video.author || video.source || "未知作者")}</span>
            ${video.views ? `<span>${escapeHtml(video.views)} 次播放</span>` : ""}
            <span class="key">${escapeHtml((video.viewkey || video.identity || "").slice(0, 8))}</span>
          </div>
        </div>
      </article>`;
      card = template.content.firstElementChild;
      card.dataset.contentSignature = contentSignature;
      const image = card.querySelector(".thumb img");
      const showImage = () => image.classList.add("is-loaded");
      if (image.complete) showImage();
      else image.addEventListener("load", showImage, {once: true});
      card.querySelector("input").addEventListener("change", event => {
      event.target.checked ? state.selected.add(card.dataset.key) : state.selected.delete(card.dataset.key);
      render();
      });
    }
    existing.delete(key);
    card.style.setProperty("--card-index", Math.min(index, 12));
    card.classList.toggle("selected", selected);
    card.querySelector("input").checked = selected;
    card.querySelector(".downloaded-badge-slot").innerHTML = state.downloadedKeys.has(key)
      ? '<span class="downloaded-badge"><i data-lucide="check"></i>已下载</span>'
      : "";
    grid.append(card);
  });
  existing.forEach(card => card.remove());
  if (animate && videos.length) {
    grid.classList.remove("animate-in");
    void grid.offsetWidth;
    grid.classList.add("animate-in");
    clearTimeout(state.animationTimer);
    state.animationTimer = setTimeout(() => grid.classList.remove("animate-in"), 900);
  }
  if (window.lucide) lucide.createIcons();
}

// 侧栏任务分类的统一筛选规则，工具栏全选也复用
function downloadsMatchingFilter(filter) {
  return state.downloads.filter(item => {
    switch (filter) {
      case "pending": return item.state !== "completed";
      case "downloading": return item.state === "downloading";
      case "queued": return item.state === "queued";
      case "failed": return item.state === "failed";
      case "completed": return item.state === "completed";
      default: return true;
    }
  });
}

function updateDownloadSidebar(counts) {
  const pending = counts.queued + counts.downloading + counts.failed;
  $("#filterPendingBadge").textContent = pending;
  $("#filterCompletedBadge").textContent = counts.completed;
  $("#filterFailedBadge").textContent = counts.failed;
  document.querySelectorAll("#downloadFilterSection .category-item").forEach(item => {
    item.classList.toggle("active", item.dataset.filter === state.downloadFilter);
  });
}

function renderDownloads(totalSize = 0) {
  const visibleDownloads = downloadsMatchingFilter(state.downloadFilter);
  const counts = {queued: 0, downloading: 0, completed: 0, failed: 0, ...state.downloadCounts};
  $("#queuedCount").textContent = counts.queued;
  $("#downloadingCount").textContent = counts.downloading;
  $("#completedCount").textContent = counts.completed;
  $("#failedCount").textContent = counts.failed;
  $("#retryAllButton").disabled = counts.failed === 0;
  $("#totalDiskUsage").textContent = formatBytes(totalSize);
  $("#totalDiskUsage").dataset.bytes = totalSize;
  const active = counts.queued + counts.downloading;
  $("#activeDownloadBadge").textContent = active;
  $("#activeDownloadBadge").classList.toggle("hidden", active === 0);
  updateDownloadSidebar(counts);
  $("#downloadEmpty").classList.toggle("hidden", visibleDownloads.length > 0);
  $("#downloadList").classList.toggle("hidden", visibleDownloads.length === 0);
  $("#downloadEmpty h2").textContent = state.downloads.length ? "当前筛选没有任务" : "还没有下载任务";
  $("#downloadEmpty p").textContent = state.downloads.length ? "切换到其他状态查看下载任务。" : "在视频目录中勾选内容，然后点击“下载所选”。";
  const downloadKeys = new Set(state.downloads.map(item => item.viewkey));
  state.downloadSelected.forEach(key => { if (!downloadKeys.has(key)) state.downloadSelected.delete(key); });
  const selectAllDownloads = $("#selectAllDownloads");
  selectAllDownloads.checked = visibleDownloads.length > 0 && visibleDownloads.every(item => state.downloadSelected.has(item.viewkey));
  selectAllDownloads.indeterminate = visibleDownloads.some(item => state.downloadSelected.has(item.viewkey)) && !selectAllDownloads.checked;
  $("#selectedDownloadCount").textContent = state.downloadSelected.size;
  $("#removeDownloadsButton").disabled = state.downloadSelected.size === 0;
  $("#downloadSelectedButton").disabled = state.downloadSelected.size === 0;

  const signature = state.downloads.map(item => item.viewkey).join("|");
  if (signature !== state.downloadSignature) {
    state.downloadSignature = signature;
    $("#downloadList").innerHTML = state.downloads.map(item => `
    <div class="download-row ${escapeHtml(item.state)}" data-key="${escapeHtml(item.viewkey)}" data-action-state="">
      <label class="check-control download-row-select" title="选择任务"><input class="download-checkbox" data-key="${escapeHtml(item.viewkey)}" type="checkbox"><span></span></label>
      <div class="download-thumb"><img src="${escapeHtml(item.thumbnail_url)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.classList.add('is-hidden')"></div>
      <div class="download-info">
        <strong class="download-title" title="${escapeHtml(item.title)}">${escapeHtml(item.title || item.viewkey)}</strong>
        <span class="download-meta"><span class="meta-file"></span><span class="meta-sep" hidden>·</span><span class="meta-size"></span><span class="meta-sep" hidden>·</span><span class="meta-extra"></span></span>
        <div class="row-progress"><span style="width:${item.percent || 0}%"></span></div>
      </div>
      <div class="download-side">
        <span class="download-state"></span>
        <div class="row-action"></div>
      </div>
    </div>
    `).join("");
  }

  const rows = new Map([...document.querySelectorAll(".download-row")].map(row => [row.dataset.key, row]));
  state.downloads.forEach(item => {
    const row = rows.get(item.viewkey);
    if (!row) return;
    row.classList.toggle("hidden", !visibleDownloads.some(entry => entry.viewkey === item.viewkey));
    row.classList.toggle("failed", item.state === "failed");
    row.querySelector(".download-checkbox").checked = state.downloadSelected.has(item.viewkey);
    const metaFile = row.querySelector(".meta-file");
    metaFile.textContent = item.file_name || "等待生成文件";
    const metaSize = row.querySelector(".meta-size");
    const metaExtra = row.querySelector(".meta-extra");
    const separators = row.querySelectorAll(".meta-sep");
    const extraText = item.state === "downloading" && item.speed ? item.speed : item.state === "failed" && item.error ? item.error : "";
    metaSize.textContent = item.file_size ? formatBytes(item.file_size) : "";
    metaExtra.textContent = extraText;
    metaExtra.classList.toggle("is-error", item.state === "failed" && Boolean(item.error));
    let parts = [metaFile.textContent, metaSize.textContent, extraText].filter(Boolean).length;
    let shown = 0;
    separators.forEach(sep => { shown += 1; sep.hidden = shown >= parts; });
    const stateNode = row.querySelector(".download-state");
    stateNode.className = `download-state ${item.state}`;
    stateNode.textContent = item.state === "downloading" ? `${stateText(item)} ${item.percent || 0}%` : stateText(item);
    row.querySelector(".row-progress span").style.width = `${item.percent || 0}%`;
    if (row.dataset.actionState !== item.state) {
      row.dataset.actionState = item.state;
      row.querySelector(".row-action").innerHTML = `${item.state === "failed"
        ? `<button class="icon-button retry-download" data-key="${escapeHtml(item.viewkey)}" title="重新下载"><i data-lucide="rotate-ccw"></i></button>`
        : `<span class="row-action-placeholder"></span>`}
        <button class="icon-button delete-download" data-key="${escapeHtml(item.viewkey)}" title="删除任务"><i data-lucide="trash-2"></i></button>`;
    }
  });
  if (state.activeView === "downloads") $("#viewSubtitle").textContent = `${state.downloads.length} 个下载任务`;

  document.querySelectorAll(".retry-download:not([data-bound])").forEach(button => {
    button.dataset.bound = "true";
    button.addEventListener("click", async () => {
      try {
        watchJob(await api("/api/downloads", {method: "POST", body: JSON.stringify({viewkeys: [button.dataset.key], workers: state.settings?.workers || 2, fragments: state.settings?.fragments || 4})}));
      } catch (error) { toast(error.message, true); }
    });
  });
  document.querySelectorAll(".download-checkbox:not([data-bound])").forEach(checkbox => {
    checkbox.dataset.bound = "true";
    checkbox.addEventListener("change", () => {
      checkbox.checked ? state.downloadSelected.add(checkbox.dataset.key) : state.downloadSelected.delete(checkbox.dataset.key);
      renderDownloads(totalSize);
    });
  });
  document.querySelectorAll(".delete-download:not([data-bound])").forEach(button => {
    button.dataset.bound = "true";
    button.addEventListener("click", async () => {
      if (!confirm("从下载管理删除此任务？本地视频文件不会删除。")) return;
      try {
        await api("/api/downloads/remove", {method: "POST", body: JSON.stringify({viewkeys: [button.dataset.key]})});
        state.downloadSelected.delete(button.dataset.key);
        await loadDownloads();
      } catch (error) { toast(error.message, true); }
    });
  });
  if (window.lucide) lucide.createIcons();
}

async function loadCatalog() {
  const requestId = ++state.browseRequest;
  const refreshButton = $("#refreshButton");
  const grid = $("#videoGrid");
  refreshButton.disabled = true;
  refreshButton.classList.add("is-loading");
  grid.classList.add("is-refreshing");
  try {
    const data = await api(`/api/browse?category=${encodeURIComponent(state.category)}&page=${state.page}`);
    if (requestId !== state.browseRequest) return;
    state.videos = data.videos;
    state.statuses = data.download_status;
    state.downloadedKeys = new Set(data.downloaded_keys || []);
    state.pagination = data.pagination;
    $("#pageNumber").value = state.page;
    $("#previousPage").disabled = !data.pagination.has_previous;
    $("#nextPage").disabled = !data.pagination.has_next;
    const keys = new Set(state.videos.map(videoKey));
    state.selected.forEach(key => { if (!keys.has(key)) state.selected.delete(key); });
    render(true);
  } catch (error) {
    if (requestId !== state.browseRequest) return;
    toast(error.message, true);
  } finally {
    if (requestId === state.browseRequest) {
      refreshButton.disabled = false;
      refreshButton.classList.remove("is-loading");
      grid.classList.remove("is-refreshing");
    }
  }
}

async function resolveVideoByQuery(rawQuery) {
  const text = (rawQuery || "").trim();
  const lookupKey = extractLookupViewkey(text);
  if (!lookupKey) return false;
  const normalizedKey = lookupKey.toLowerCase();
  const requestId = ++state.resolveRequest;
  state.pendingResolveKey = normalizedKey;
  // 使正在进行中的分类浏览请求失效，防止旧响应覆盖解析结果
  state.browseRequest += 1;
  const button = $("#searchResolveButton");
  const grid = $("#videoGrid");
  if (button) { button.disabled = true; button.textContent = "解析中…"; }
  grid?.classList.add("is-refreshing");
  try {
    const data = await api(`/api/videos/resolve?q=${encodeURIComponent(text)}`);
    if (requestId !== state.resolveRequest) return true;
    state.mode = "direct";
    state.lastResolvedKey = normalizedKey;
    state.videos = [data.video];
    state.statuses = {...state.statuses, ...(data.download_status || {})};
    state.downloadedKeys = new Set([...state.downloadedKeys, ...(data.downloaded_keys || [])]);
    state.selected.clear();
    setView("catalog", {replace: true});
    render(true);
    toast(`已解析视频：${data.video.title || data.video.viewkey}`);
    return true;
  } catch (error) {
    if (requestId !== state.resolveRequest) return true;
    toast(error.message, true);
    return true;
  } finally {
    if (requestId === state.resolveRequest) {
      state.pendingResolveKey = "";
      if (button) { button.disabled = false; button.textContent = "解析"; }
      grid?.classList.remove("is-refreshing");
    }
  }
}

async function loadDownloads() {
  try {
    const data = await api("/api/downloads");
    state.downloads = data.downloads;
    state.downloadCounts = data.counts;
    state.downloadedKeys = new Set(data.downloads.filter(item => item.state === "completed").map(item => item.viewkey));
    data.downloads.forEach(item => { state.statuses[item.viewkey] = item; });
    renderDownloads(data.total_size);
    if (state.activeView === "catalog") render();
  } catch (error) {
    toast(error.message, true);
  }
}

// 采集任务进行中时从本地库刷新，避免高频轮询打目标站触发人机验证
async function refreshCatalogFromStore() {
  try {
    const data = await api("/api/catalog");
    state.videos = data.videos;
    state.statuses = {...state.statuses, ...data.download_status};
    const keys = new Set(state.videos.map(videoKey));
    state.selected.forEach(key => { if (!keys.has(key)) state.selected.delete(key); });
    render();
  } catch (_) { /* 轮询失败不打断任务 */ }
}

function fillSettings(data) {
  state.settings = data;
  $("#settingDownloadDir").value = data.download_dir || "";
  $("#settingFolderMode").value = data.folder_mode || "flat";
  $("#settingPreferHd").checked = Boolean(data.prefer_hd);
  $("#settingWorkers").value = data.workers;
  $("#settingFragments").value = data.fragments;
  $("#settingUiRefresh").value = data.ui_refresh_seconds;
}

async function loadSettings() {
  try {
    const data = await api("/api/settings");
    fillSettings(data);
    return data;
  } catch (error) { toast(error.message, true); return null; }
}

function restartDownloadPolling() {
  clearInterval(state.downloadPollTimer);
  const seconds = Math.max(1, Number(state.settings?.ui_refresh_seconds || 3));
  state.downloadPollTimer = setInterval(() => loadDownloads(), seconds * 1000);
}

// ---- 账号登录 ----

function setEmailVerifyMsg(text, kind = "") {
  const node = $("#emailVerifyMsg");
  if (!node) return;
  node.textContent = text || "";
  node.className = `email-verify-msg${kind ? ` is-${kind}` : ""}`;
}

function updateEmailVerifyBox(data) {
  const box = $("#emailVerifyBox");
  if (!box) return;
  const needed = Boolean(data?.needs_email_verify);
  box.classList.toggle("hidden", !needed);
  if (!needed) {
    setEmailVerifyMsg("");
    return;
  }
  const prompt = $("#emailVerifyPrompt");
  if (prompt) {
    prompt.textContent = data.email_prompt || "为了防止账号被盗，请输入你在本站所使用的邮箱";
  }
  const hint = (data.email_hint || "").trim();
  const hintNode = $("#emailVerifyHint");
  if (hintNode) {
    hintNode.textContent = hint ? `站点邮箱提示：${hint}` : "";
    hintNode.classList.toggle("hidden", !hint);
  }
  const input = $("#accountVerifyEmail");
  if (input) {
    input.placeholder = hint ? `请输入完整邮箱（提示：${hint}）` : "请输入在本站注册的完整邮箱";
  }
  if (window.lucide) lucide.createIcons();
}

function updateAccountStatus(data) {
  const node = $("#accountStatus");
  if (!node) return;
  if (data.logged_in === true && data.needs_email_verify) {
    node.textContent = `已登录（${data.cookie_count || 0} 条 Cookie），但站点要求先完成邮箱验证`;
    node.className = "is-warning";
  } else if (data.logged_in === true) {
    node.textContent = `已登录（${data.cookie_count || 0} 条 Cookie）`;
    node.className = "is-ok";
  } else if (data.has_cookies) {
    node.textContent = `已保存 ${data.cookie_count} 条 Cookie，未验证是否有效，可点击「检测登录状态」`;
    node.className = "";
  } else {
    node.textContent = "未登录。VIP 高清视频需要登录后才能下载";
    node.className = "";
  }
  updateEmailVerifyBox(data);
}

async function loadAccount() {
  try {
    updateAccountStatus(await api("/api/account"));
  } catch (_) { /* 状态获取失败不打断页面 */ }
}

function webglRenderer() {
  try {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl") || canvas.getContext("experimental-webgl");
    if (!gl) return "none";
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    return ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : String(gl.getParameter(gl.RENDERER));
  } catch (_) {
    return "err";
  }
}

function buildSliderDeviceInfo(ptype) {
  const gl = webglRenderer().slice(0, 60).replace(/[^\x20-\x7e]/g, "");
  const payload = {
    gl,
    sw: window.screen?.width || 1920,
    sh: window.screen?.height || 1080,
    tz: new Date().getTimezoneOffset(),
    wd: navigator.webdriver ? 1 : 0,
    pt: ptype || "-",
  };
  return btoa(JSON.stringify(payload)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function sliderScale() {
  const stage = $("#sliderStage");
  const width = stage?.clientWidth || state.slider.w || 320;
  return width / (state.slider.w || 320);
}

function sliderBarWidth() {
  const bar = $("#sliderBar");
  return Math.max(1, (bar?.clientWidth || state.slider.w || 320) - 52);
}

function setSliderMessage(text, kind = "") {
  const node = $("#sliderMsg");
  if (!node) return;
  node.textContent = text || "";
  node.className = `slider-msg${kind ? ` is-${kind}` : ""}`;
}

function setSliderX(x) {
  const sl = state.slider;
  sl.cur = Math.max(0, Math.min(sl.maxX, x));
  const k = sliderScale();
  const bw = sliderBarWidth();
  const piece = $("#sliderPiece");
  const knob = $("#sliderKnob");
  if (piece) {
    piece.style.width = `${sl.p * k}px`;
    piece.style.top = `${sl.y * k}px`;
    piece.style.left = `${sl.cur * k}px`;
  }
  if (knob) {
    knob.style.left = `${sl.maxX > 0 ? (sl.cur * bw / sl.maxX) : 0}px`;
  }
}

function resetSliderKnobUi() {
  const knob = $("#sliderKnob");
  const tip = $("#sliderTip");
  if (knob) {
    knob.classList.remove("is-passed", "is-dragging");
    knob.textContent = "→";
  }
  if (tip) tip.classList.remove("hidden");
}

async function refreshCaptcha({ reuse = false } = {}) {
  const sl = state.slider;
  clearTimeout(sl.reloadTimer);
  const requestId = ++state.captchaRequest;
  sl.busy = true;
  sl.drag = false;
  sl.passed = false;
  resetSliderKnobUi();
  setSliderMessage("正在加载验证…");
  try {
    const query = reuse && state.captchaSid ? `?sid=${encodeURIComponent(state.captchaSid)}` : "";
    const data = await api(`/api/account/captcha${query}`);
    if (requestId !== state.captchaRequest) return;
    state.captchaSid = data.sid;
    state.captchaMode = data.mode || (data.image ? "image" : "slider");
    const isSlider = state.captchaMode === "slider";
    $("#sliderCaptchaWrap").classList.toggle("hidden", !isSlider);
    $("#imageCaptchaRow").classList.toggle("hidden", isSlider);
    if (isSlider) {
      sl.w = Number(data.w) || 320;
      sl.h = Number(data.h) || 160;
      sl.p = Number(data.p) || 60;
      sl.y = Number(data.y) || 0;
      sl.maxX = Math.max(1, sl.w - sl.p);
      const stage = $("#sliderStage");
      if (stage) stage.style.paddingBottom = `${(sl.h / sl.w) * 100}%`;
      $("#sliderBg").src = data.bg || "";
      $("#sliderPiece").src = data.piece || "";
      setSliderMessage("");
      setSliderX(0);
    } else {
      $("#captchaImage").src = data.image || "";
      setSliderMessage("");
    }
  } catch (error) {
    if (requestId !== state.captchaRequest) return;
    state.captchaSid = null;
    setSliderMessage("加载验证失败，请点击「换一张」重试", "error");
    toast(error.message, true);
  } finally {
    if (requestId === state.captchaRequest) sl.busy = false;
  }
}

function pointerPoint(event) {
  const touch = event.touches?.[0] || event.changedTouches?.[0] || event;
  return {x: touch.clientX, y: touch.clientY};
}

function bindSliderControls() {
  const sl = state.slider;
  const knob = $("#sliderKnob");
  if (!knob) return;

  const onDown = (event) => {
    if (sl.busy || sl.passed || !state.captchaSid || state.captchaMode !== "slider") return;
    sl.ptype = event.type.startsWith("touch") ? "touch" : "mouse";
    const pt = pointerPoint(event);
    sl.drag = true;
    sl.sx = pt.x - sl.cur * sliderBarWidth() / sl.maxX;
    sl.sy = pt.y;
    sl.t0 = Date.now();
    sl.track = [[0, 0, 0]];
    knob.classList.add("is-dragging");
    $("#sliderTip")?.classList.add("hidden");
    setSliderMessage("");
    event.preventDefault();
  };

  const onMove = (event) => {
    if (!sl.drag) return;
    const pt = pointerPoint(event);
    const bw = sliderBarWidth();
    const kx = Math.max(0, Math.min(bw, pt.x - sl.sx));
    setSliderX(kx * sl.maxX / bw);
    sl.track.push([Date.now() - sl.t0, Math.round(sl.cur * 10) / 10, Math.round(pt.y - sl.sy)]);
    event.preventDefault();
  };

  const onUp = async () => {
    if (!sl.drag) return;
    sl.drag = false;
    knob.classList.remove("is-dragging");
    if (sl.cur <= 1 && sl.track.length <= 2) {
      setSliderX(0);
      $("#sliderTip")?.classList.remove("hidden");
      return;
    }
    const sidAtSubmit = state.captchaSid;
    let reloading = false;
    sl.busy = true;
    setSliderMessage("正在校验…");
    try {
      const result = await api("/api/account/captcha/check", {
        method: "POST",
        body: JSON.stringify({
          sid: sidAtSubmit,
          x: sl.cur,
          track: sl.track,
          dv: buildSliderDeviceInfo(sl.ptype),
        }),
      });
      if (sidAtSubmit !== state.captchaSid) return;
      if (result.ok) {
        sl.passed = true;
        knob.classList.add("is-passed");
        knob.textContent = "✓";
        setSliderMessage(result.message || "验证通过", "ok");
      } else {
        setSliderMessage(result.message || "验证失败，请重试", "error");
        if (result.again) {
          reloading = true;
          sl.reloadTimer = setTimeout(() => refreshCaptcha({reuse: true}), 700);
        } else {
          setSliderX(0);
          $("#sliderTip")?.classList.remove("hidden");
        }
      }
    } catch (error) {
      if (sidAtSubmit !== state.captchaSid) return;
      setSliderMessage(error.message || "网络错误，请重试", "error");
      setSliderX(0);
      $("#sliderTip")?.classList.remove("hidden");
      if (String(error.message || "").includes("过期")) {
        reloading = true;
        state.captchaSid = null;
        sl.reloadTimer = setTimeout(() => refreshCaptcha(), 700);
      }
    } finally {
      if (!reloading && sidAtSubmit === state.captchaSid) sl.busy = false;
    }
  };

  knob.addEventListener("mousedown", onDown);
  document.addEventListener("mousemove", onMove);
  document.addEventListener("mouseup", onUp);
  knob.addEventListener("touchstart", onDown, {passive: false});
  document.addEventListener("touchmove", onMove, {passive: false});
  document.addEventListener("touchend", onUp);
  $("#sliderReload")?.addEventListener("click", () => {
    if (!sl.busy) refreshCaptcha({reuse: true});
  });
  $("#sliderBg")?.addEventListener("load", () => setSliderX(sl.cur));
  window.addEventListener("resize", () => {
    if (state.captchaMode === "slider") setSliderX(sl.cur);
  });
}

function bindAccountControls() {
  bindSliderControls();
  $("#captchaImage").addEventListener("click", () => refreshCaptcha({reuse: true}));
  $("#loginButton").addEventListener("click", async () => {
    const username = $("#accountUsername").value.trim();
    const password = $("#accountPassword").value;
    if (!username || !password) { toast("请填写用户名和密码", true); return; }
    if (!state.captchaSid) { toast("请先等待验证码加载", true); return; }
    if (state.captchaMode === "slider") {
      if (state.slider.busy) { toast("正在校验滑块，请稍候", true); return; }
      if (!state.slider.passed) {
        setSliderMessage("请先完成滑块验证", "error");
        toast("请先完成滑块验证", true);
        return;
      }
    }
    const captcha = $("#accountCaptcha").value.trim();
    if (state.captchaMode === "image" && !captcha) { toast("请填写验证码", true); return; }
    const payload = {sid: state.captchaSid, username, password, captcha};
    const button = $("#loginButton");
    button.disabled = true;
    try {
      const result = await api("/api/account/login", {method: "POST", body: JSON.stringify(payload)});
      toast(result.message, !result.ok || Boolean(result.needs_email_verify));
      if (result.ok) {
        $("#accountPassword").value = "";
        $("#accountCaptcha").value = "";
        updateAccountStatus({
          logged_in: true,
          has_cookies: true,
          cookie_count: result.cookie_count,
          needs_email_verify: Boolean(result.needs_email_verify),
          email_hint: result.email_hint || "",
          email_prompt: result.email_prompt || "",
        });
        if (result.needs_email_verify) $("#accountVerifyEmail")?.focus();
      } else {
        loadAccount();
      }
      state.captchaSid = null;
      refreshCaptcha();
    } catch (error) {
      toast(error.message, true);
      state.captchaSid = null;
      refreshCaptcha();
    } finally {
      button.disabled = false;
    }
  });
  $("#verifyLoginButton").addEventListener("click", async () => {
    try {
      const data = await api("/api/account/verify", {method: "POST"});
      updateAccountStatus(data);
      toast(data.message, data.logged_in !== true || Boolean(data.needs_email_verify));
      if (data.needs_email_verify) $("#accountVerifyEmail")?.focus();
    } catch (error) { toast(error.message, true); }
  });
  const submitEmailVerify = async () => {
    const input = $("#accountVerifyEmail");
    const email = (input?.value || "").trim();
    if (!email) {
      setEmailVerifyMsg("请输入你在本站使用的完整邮箱", "error");
      toast("请输入你在本站使用的完整邮箱", true);
      input?.focus();
      return;
    }
    if (email.includes("*") || !email.includes("@")) {
      setEmailVerifyMsg("请输入完整邮箱地址，不要包含星号", "error");
      toast("请输入完整邮箱地址，不要包含星号", true);
      input?.focus();
      return;
    }
    const button = $("#verifyEmailButton");
    button.disabled = true;
    setEmailVerifyMsg("正在提交邮箱验证…");
    try {
      const result = await api("/api/account/email-verify", {
        method: "POST",
        body: JSON.stringify({email}),
      });
      if (result.ok) {
        if (input) input.value = "";
        setEmailVerifyMsg("");
        updateAccountStatus({
          logged_in: true,
          has_cookies: true,
          cookie_count: result.cookie_count,
          needs_email_verify: false,
        });
        toast(result.message || "邮箱验证成功");
      } else {
        setEmailVerifyMsg(result.message || "邮箱验证失败，请重试", "error");
        toast(result.message || "邮箱验证失败，请重试", true);
        if (result.needs_email_verify === false) {
          updateAccountStatus({
            logged_in: Boolean(result.logged_in),
            has_cookies: result.logged_in === true,
            cookie_count: result.cookie_count || 0,
            needs_email_verify: false,
          });
          loadAccount();
        } else if (result.email_hint || result.email_prompt) {
          updateEmailVerifyBox(result);
        }
      }
    } catch (error) {
      setEmailVerifyMsg(error.message || "网络错误，请重试", "error");
      toast(error.message, true);
    } finally {
      button.disabled = false;
    }
  };
  $("#verifyEmailButton")?.addEventListener("click", submitEmailVerify);
  $("#accountVerifyEmail")?.addEventListener("keydown", event => {
    if (event.key === "Enter") {
      event.preventDefault();
      submitEmailVerify();
    }
  });
  $("#logoutButton").addEventListener("click", async () => {
    if (!confirm("退出登录并清除已保存的 Cookie？")) return;
    try {
      await api("/api/account/cookies", {method: "DELETE"});
      state.captchaSid = null;
      if ($("#accountVerifyEmail")) $("#accountVerifyEmail").value = "";
      loadAccount();
      refreshCaptcha();
      toast("已退出登录");
    } catch (error) { toast(error.message, true); }
  });
  $("#saveCookiesButton").addEventListener("click", async () => {
    const content = $("#settingCookies").value.trim();
    if (!content) { toast("请先粘贴 Cookie 内容", true); return; }
    try {
      const result = await api("/api/account/cookies", {method: "POST", body: JSON.stringify({content})});
      $("#settingCookies").value = "";
      toast(`已保存 ${result.cookie_count} 条 Cookie`);
      loadAccount();
    } catch (error) { toast(error.message, true); }
  });
}

async function downloadSelectedTasks() {
  const keys = [...state.downloadSelected];
  if (!keys.length) return;
  try {
    const settings = state.settings || await loadSettings() || {};
    const job = await api("/api/downloads", {
      method: "POST",
      body: JSON.stringify({viewkeys: keys, workers: settings.workers || 2, fragments: settings.fragments || 4}),
    });
    state.downloadSelected.clear();
    watchJob(job);
  } catch (error) { toast(error.message, true); }
}

function collectSettings() {
  return {
    download_dir: $("#settingDownloadDir").value.trim(),
    folder_mode: $("#settingFolderMode").value,
    prefer_hd: $("#settingPreferHd").checked,
    workers: Number($("#settingWorkers").value),
    fragments: Number($("#settingFragments").value),
    ui_refresh_seconds: Number($("#settingUiRefresh").value),
  };
}

function setView(view, {sync = true, replace = false} = {}) {
    state.activeView = view;
  document.querySelectorAll(".side-nav-item").forEach(tab => tab.classList.toggle("active", tab.dataset.view === view));
  $("#catalogView").classList.toggle("hidden", view !== "catalog");
  $("#downloadsView").classList.toggle("hidden", view !== "downloads");
  $("#settingsView").classList.toggle("hidden", view !== "settings");
  $("#searchBox").classList.toggle("hidden", view !== "catalog");
  // 左侧分类区跟随视图切换：目录→视频分类，下载→任务分类，设置→设置分类
  $("#categorySection").classList.toggle("hidden", view !== "catalog");
  $("#downloadFilterSection").classList.toggle("hidden", view !== "downloads");
  $("#settingsNavSection").classList.toggle("hidden", view !== "settings");
  $("#viewTitle").textContent = view === "catalog" ? "视频目录" : view === "downloads" ? "下载管理" : "设置中心";
  $("#viewSubtitle").innerHTML = view === "catalog"
    ? `<span id="resultCount">${visibleVideos().length}</span> 个采集结果`
    : view === "downloads" ? `${state.downloads.length} 个下载任务` : "下载目录、性能和界面设置";
  if (sync) syncRoute(replace);
  if (view === "settings" && state.captchaMode === "slider") requestAnimationFrame(() => setSliderX(state.slider.cur));
  if (window.lucide) lucide.createIcons();
}

function applyControlState() {
  document.querySelectorAll(".side-nav-item").forEach(tab => tab.classList.toggle("active", tab.dataset.view === state.activeView));
  document.querySelectorAll("#categorySection .category-item").forEach(item => item.classList.toggle("active", item.dataset.category === state.category));
  document.querySelectorAll("#downloadFilterSection .category-item").forEach(item => item.classList.toggle("active", item.dataset.filter === state.downloadFilter));
  document.querySelectorAll("#settingsNavSection .category-item").forEach(item => item.classList.toggle("active", item.dataset.settingsSection === state.settingsSection));
  document.querySelectorAll(".mode-tab").forEach(tab => tab.classList.toggle("active", tab.dataset.mode === state.mode));
  document.querySelectorAll(".source-pane").forEach(pane => pane.classList.toggle("hidden", pane.dataset.pane !== state.mode));
}

// 设置中心按左侧分类真正分区：同一时间只显示一个设置分区
function applySettingsSection() {
  ["settingsAccount", "settingsStorage", "settingsRefresh"].forEach(id => {
    document.getElementById(id)?.classList.toggle("hidden", id !== state.settingsSection);
  });
  if (state.settingsSection === "settingsAccount" && state.captchaMode === "slider") {
    requestAnimationFrame(() => setSliderX(state.slider.cur));
  }
}

function setJob(job) {
  const panel = $("#jobPanel");
  panel.classList.remove("empty");
  $("#jobTitle").textContent = job.kind === "crawl" ? "采集任务" : "下载任务";
  $("#jobMessage").textContent = job.error || job.message;
  const percent = job.total ? Math.round(job.current * 100 / job.total) : (job.status === "completed" ? 100 : 35);
  $("#jobProgress").style.width = `${percent}%`;
  const crawlButton = $("#crawlButton");
  if (crawlButton) crawlButton.disabled = job.status === "queued" || job.status === "running";
}

function watchJob(job) {
  state.jobId = job.id;
  setJob(job);
  clearInterval(state.jobTimer);
  state.jobTimer = setInterval(async () => {
    try {
      const current = await api(`/api/jobs/${state.jobId}`);
      setJob(current);
      if (current.kind === "crawl") {
        // 任务未结束时只读本地库，结束后由下方完成分支做一次真实翻页刷新
        if (!["completed", "failed"].includes(current.status)) await refreshCatalogFromStore();
      }
      else await loadDownloads();
      if (["completed", "failed"].includes(current.status)) {
        clearInterval(state.jobTimer);
        const crawlButton = $("#crawlButton");
        if (crawlButton) crawlButton.disabled = false;
        if (current.kind === "crawl") await loadCatalog();
        await loadDownloads();
        toast(current.error || current.message, current.status === "failed");
      }
    } catch (error) {
      clearInterval(state.jobTimer);
      toast(error.message, true);
    }
  }, 1200);
}

document.addEventListener("DOMContentLoaded", () => {
  readRoute();
  $("#searchInput").value = saved.search || "";
  applyControlState();
  applySettingsSection();
  setView(state.activeView, {sync: false});
  syncRoute(true);
  if (window.lucide) lucide.createIcons();
  $("#themeToggle").addEventListener("click", () => {
    const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    localStorage.setItem("viewkey-theme", next);
    if (window.lucide) lucide.createIcons();
  });

  document.querySelectorAll(".side-nav-item").forEach(tab => tab.addEventListener("click", () => {
    setView(tab.dataset.view);
    if (tab.dataset.view === "catalog" && state.videos.length === 0) loadCatalog();
    if (tab.dataset.view === "downloads") loadDownloads();
    if (tab.dataset.view === "settings") { loadSettings(); loadAccount(); if (!state.captchaSid) refreshCaptcha(); }
  }));
  bindAccountControls();
  loadAccount();
  document.querySelectorAll("#categorySection .category-item").forEach(item => item.addEventListener("click", () => {
    clearTimeout(state.resolveTimer);
    $("#searchInput").value = "";
    state.lastResolvedKey = "";
    state.mode = "category";
    state.category = item.dataset.category;
    state.page = 1;
    state.selected.clear();
    applyControlState();
    setView("catalog");
    loadCatalog();
  }));

  $("#searchBox").addEventListener("submit", async event => {
    event.preventDefault();
    clearTimeout(state.resolveTimer);
    const raw = $("#searchInput").value.trim();
    if (!raw) {
      state.lastResolvedKey = "";
      if (state.mode === "direct") {
        state.mode = "category";
        state.selected.clear();
        await loadCatalog();
      } else {
        render();
      }
      return;
    }
    if (extractLookupViewkey(raw)) {
      await resolveVideoByQuery(raw);
      return;
    }
    render();
    setView("catalog", {replace: true});
    if (visibleVideos().length === 0) {
      toast("当前页未匹配到关键词；如需联网解析单个视频，请输入 viewkey 或视频链接", true);
    }
  });

  $("#searchInput").addEventListener("paste", () => {
    clearTimeout(state.resolveTimer);
    setTimeout(() => {
      const raw = $("#searchInput").value.trim();
      if (extractLookupViewkey(raw, {strictAuto: true})) {
        void resolveVideoByQuery(raw);
      }
    }, 0);
  });

  $("#searchInput").addEventListener("input", () => {
    clearTimeout(state.resolveTimer);
    const raw = $("#searchInput").value.trim();
    if (!raw) {
      state.lastResolvedKey = "";
      if (state.mode === "direct") {
        state.mode = "category";
        state.selected.clear();
        void loadCatalog();
        return;
      }
      render();
      setView("catalog", {replace: true});
      return;
    }
    render();
    setView("catalog", {replace: true});
    const autoKey = extractLookupViewkey(raw, {strictAuto: true});
    const normalizedAuto = autoKey.toLowerCase();
    if (autoKey && normalizedAuto !== state.lastResolvedKey && normalizedAuto !== state.pendingResolveKey) {
      const hasExact = visibleVideos().some(video => String(video.viewkey || "").toLowerCase() === normalizedAuto);
      if (!hasExact) {
        state.resolveTimer = setTimeout(() => {
          void resolveVideoByQuery($("#searchInput").value);
        }, 550);
      }
    }
  });

  $("#refreshButton").addEventListener("click", async () => {
    if (state.mode === "direct" && extractLookupViewkey($("#searchInput").value)) {
      await resolveVideoByQuery($("#searchInput").value);
    } else {
      await loadCatalog();
    }
    await loadDownloads();
  });
  $("#previousPage").addEventListener("click", async () => {
    if (state.page <= 1) return;
    state.page -= 1;
    state.selected.clear();
    syncRoute();
    await loadCatalog();
  });
  $("#nextPage").addEventListener("click", async () => {
    if (!state.pagination.has_next) return;
    state.page += 1;
    state.selected.clear();
    syncRoute();
    await loadCatalog();
  });
  $("#pageJumpForm").addEventListener("submit", async event => {
    event.preventDefault();
    state.page = Math.min(10000, Math.max(1, Number($("#pageNumber").value) || 1));
    state.selected.clear();
    syncRoute();
    await loadCatalog();
  });
  $("#settingsForm").addEventListener("submit", async event => {
    event.preventDefault();
    const payload = collectSettings();
    try {
      const data = await api("/api/settings", {method: "PUT", body: JSON.stringify(payload)});
      fillSettings(data);
      restartDownloadPolling();
      $("#settingsSaveMessage").textContent = "已保存";
      setTimeout(() => { $("#settingsSaveMessage").textContent = ""; }, 3000);
    } catch (error) { toast(error.message, true); }
  });
  $("#selectAllDownloads").addEventListener("change", event => {
    downloadsMatchingFilter(state.downloadFilter).forEach(item => event.target.checked
      ? state.downloadSelected.add(item.viewkey)
      : state.downloadSelected.delete(item.viewkey));
    renderDownloads(Number($("#totalDiskUsage").dataset.bytes || 0));
  });
  document.querySelectorAll("#downloadFilterSection .category-item").forEach(button => button.addEventListener("click", () => {
    state.downloadFilter = button.dataset.filter;
    $("#selectAllDownloads").checked = false;
    applyControlState();
    renderDownloads(Number($("#totalDiskUsage").dataset.bytes || 0));
    window.scrollTo({top: 0});
  }));
  document.querySelectorAll("#settingsNavSection .category-item").forEach(button => button.addEventListener("click", () => {
    state.settingsSection = button.dataset.settingsSection;
    persistUiState();
    applyControlState();
    applySettingsSection();
  }));
  $("#removeDownloadsButton").addEventListener("click", async () => {
    if (!state.downloadSelected.size) return;
    if (!confirm(`从下载管理移除 ${state.downloadSelected.size} 个任务？本地视频文件不会删除。`)) return;
    try {
      await api("/api/downloads/remove", {method: "POST", body: JSON.stringify({viewkeys: [...state.downloadSelected]})});
      state.downloadSelected.clear();
      await loadDownloads();
      toast("已删除所选下载任务");
    } catch (error) { toast(error.message, true); }
  });
  $("#downloadSelectedButton").addEventListener("click", downloadSelectedTasks);
  $("#downloadMissingButton").addEventListener("click", async () => {
    const completed = new Set(state.downloads.filter(item => item.state === "completed").map(item => item.viewkey));
    try {
      const catalog = await api("/api/catalog");
      const missing = catalog.videos.filter(item => !completed.has(videoKey(item))).map(videoKey);
      if (!missing.length) return toast("全部视频都已下载完成");
      const job = await api("/api/downloads", {
        method: "POST",
        body: JSON.stringify({viewkeys: missing, workers: state.settings?.workers || 2, fragments: state.settings?.fragments || 4}),
      });
      watchJob(job);
    } catch (error) { toast(error.message, true); }
  });
  $("#retryAllButton").addEventListener("click", async () => {
    const failed = state.downloads.filter(item => item.state === "failed").map(item => item.viewkey);
    if (!failed.length) return;
    try {
      const job = await api("/api/downloads", {
        method: "POST",
        body: JSON.stringify({viewkeys: failed, workers: state.settings?.workers || 2, fragments: state.settings?.fragments || 4}),
      });
      watchJob(job);
    } catch (error) { toast(error.message, true); }
  });

  $("#selectAll").addEventListener("change", event => {
    visibleVideos().forEach(video => event.target.checked ? state.selected.add(videoKey(video)) : state.selected.delete(videoKey(video)));
    render();
  });

  $("#downloadButton").addEventListener("click", async () => {
    try {
      const job = await api("/api/downloads", {
        method: "POST",
        body: JSON.stringify({viewkeys: [...state.selected], workers: state.settings?.workers || 2, fragments: state.settings?.fragments || 4}),
      });
      watchJob(job);
      state.selected.clear();
      render();
      toast(`已加入 ${job.total || 0} 个下载任务，可继续选择视频`);
    } catch (error) { toast(error.message, true); }
  });

  $("#removeButton").addEventListener("click", async () => {
    if (!confirm(`从目录移出 ${state.selected.size} 个视频？已下载文件不会删除。`)) return;
    try {
      await api("/api/catalog/remove", {method: "POST", body: JSON.stringify({viewkeys: [...state.selected]})});
      state.selected.clear();
      await loadCatalog();
    } catch (error) { toast(error.message, true); }
  });

  // Keep the interface interactive while a slow listing page is loading.
  void (async () => {
    try {
      const config = await api("/api/config");
      $("#siteHost").textContent = new URL(config.base_url).host;
    } catch (_) {}
    await loadSettings();
    restartDownloadPolling();
    if (state.activeView === "downloads") await loadDownloads();
    else if (state.activeView === "catalog") { await loadCatalog(); await loadDownloads(); }
    else if (state.activeView === "settings") { await loadAccount(); if (!state.captchaSid) await refreshCaptcha(); }
  })();
});

window.addEventListener("popstate", () => {
  readRoute();
  applyControlState();
  applySettingsSection();
  state.selected.clear();
  render();
  setView(state.activeView, {sync: false});
  persistUiState();
  if (state.activeView === "catalog") loadCatalog();
  if (state.activeView === "downloads") loadDownloads();
  if (state.activeView === "settings") { loadSettings(); loadAccount(); if (!state.captchaSid) refreshCaptcha(); }
});
