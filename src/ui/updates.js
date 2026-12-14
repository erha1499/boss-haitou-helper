import { isJobsPage } from "../config.js";
import { HISTORY_URL, INSTALL_URL, UPDATE_KEY, fetchVersion, isNewer, readUpdateCache, recentChanges } from "../updates.js";

export function initUpdates(panel, mini, current) {
  const trigger = panel.querySelector(".zdl-version");
  const banner = document.createElement("div");
  banner.className = "zdl-update-banner";
  banner.hidden = true;
  banner.setAttribute("role", "status");
  banner.innerHTML = `<strong></strong><button type="button" aria-haspopup="dialog">更新日志</button>
    <a href="${INSTALL_URL}" target="_blank" rel="noopener noreferrer">立即更新 ↗</a>`;
  panel.querySelector(".zdl-kpi").before(banner);

  const dialog = document.createElement("dialog");
  dialog.className = "zdl-import-dialog zdl-updates";
  dialog.setAttribute("aria-labelledby", "zdl-updates-title");
  dialog.innerHTML = `<div class="zdl-settings-header"><h4 id="zdl-updates-title">版本更新</h4>
      <button type="button" class="zdl-icon-btn" aria-label="关闭">×</button></div>
    <div class="zdl-import-body">
      <p class="zdl-confirm-message" role="status"></p>
      <div class="zdl-update-heading"><strong>最近更新</strong>
        <a href="${HISTORY_URL}" target="_blank" rel="noopener noreferrer">全部提交 ↗</a></div>
      <ul></ul>
      <p class="zdl-config-scope" hidden>在脚本管理器中确认更新，投递结束后刷新职位页生效。</p>
    </div>
    <div class="zdl-import-footer">
      <button type="button" class="zdl-config-btn">重新检查</button>
      <a class="zdl-config-btn zdl-config-primary" href="${INSTALL_URL}" target="_blank" rel="noopener noreferrer" hidden>立即更新 ↗</a>
    </div>`;
  panel.append(dialog);
  const status = dialog.querySelector('[role="status"]');
  const install = dialog.querySelector(".zdl-config-primary");
  const retry = dialog.querySelector(".zdl-import-footer button");
  const list = dialog.querySelector("ul");
  let checking = false;
  let changesTime = 0;
  let loadingChanges = false;

  function render(version, failed = false) {
    const available = isNewer(version, current);
    banner.hidden = !available;
    if (available) banner.querySelector("strong").textContent = `新版 v${version}`;
    mini.classList.toggle("zdl-has-update", available);
    install.hidden = dialog.querySelector(".zdl-config-scope").hidden = !available;
    const message = available ? `发现新版 v${version}` : "暂无新版";
    status.textContent = `当前 v${current} · ${failed ? "检查失败，请稍后重试" : message}`;
  }

  async function check(manual = false) {
    if (checking || (!manual && (document.hidden || !isJobsPage()))) return;
    const cached = readUpdateCache();
    if (!manual && cached.fresh) return;
    checking = retry.disabled = true;
    status.textContent = `当前 v${current} · 正在检查…`;
    let version = cached.version;
    let failed = false;
    try { version = await fetchVersion(); } catch { failed = true; }
    try { localStorage.setItem(UPDATE_KEY, JSON.stringify({ version, time: Date.now(), failed })); } catch {}
    render(version, failed);
    checking = retry.disabled = false;
  }

  async function showChanges() {
    if (loadingChanges || Date.now() - changesTime < 60000) return;
    loadingChanges = true;
    list.textContent = "正在读取提交记录…";
    try {
      const lines = await recentChanges();
      list.replaceChildren(...lines.map((textContent) => Object.assign(document.createElement("li"), { textContent })));
      if (!lines.length) list.textContent = "暂无提交记录";
      changesTime = Date.now();
    } catch {
      list.textContent = "暂时无法读取提交记录，可在 GitHub 查看。";
    } finally {
      loadingChanges = false;
    }
  }

  function open() {
    dialog.showModal();
    check(true);
    showChanges();
  }
  trigger.addEventListener("click", open);
  banner.querySelector("button").addEventListener("click", open);
  dialog.querySelector(".zdl-icon-btn").addEventListener("click", () => dialog.close());
  retry.addEventListener("click", () => { check(true); showChanges(); });
  render(readUpdateCache().version);
  window.addEventListener("storage", (e) => {
    if (e.key === UPDATE_KEY) render(readUpdateCache().version);
  });
  document.addEventListener("visibilitychange", () => check());
  // 每分钟只核对本地时间，前台停留时也能在缓存到期后发现新版。
  setInterval(() => check(), 60000);
  check();
}
