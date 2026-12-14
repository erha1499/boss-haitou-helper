import { BOSS } from "./selectors.js";

function visible(el) {
  if (el.closest('[hidden], [aria-hidden="true"], dialog:not([open])')) return false;
  if (el.checkVisibility) return el.checkVisibility({ visibilityProperty: true });
  for (let node = el; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden") return false;
  }
  return true;
}

const normalize = (text) => text.replace(/[\s\u200b-\u200d\ufeff]/g, "");
const label = (el) => normalize(el.innerText ?? el.textContent);
const matches = (el, text) => label(el) === text && visible(el);

// 只识别沟通额度文案。不能仅凭“温馨提示”、数字 150 或一个“好”按钮确认。
function quotaKind(text) {
  if (/已与120位BOSS沟通[，,。！!]?还剩30次沟通机会|已沟通120次/i.test(text)) return "reminder";
  if (/已与150位BOSS沟通|沟通.{0,12}(?:已达(?:到)?(?:150次)?上限|次数已用完)|(?:今天|今日).{0,10}无法进行沟通/i.test(text)) return "limit";
  return null;
}

function acknowledgement(dialog) {
  const acceptable = (el) => BOSS.limitAcknowledge.includes(label(el)) && visible(el)
    && !el.matches(':disabled, [aria-disabled="true"]');
  return [...dialog.querySelectorAll(BOSS.greetingAction)].find(acceptable)
    || [...dialog.querySelectorAll("span, div")].find((el) =>
      !el.childElementCount && !el.closest(BOSS.greetingAction) && acceptable(el));
}

export function findLimitDialog() {
  let pending = null;
  for (const dialog of document.querySelectorAll(BOSS.chatDialog)) {
    if (!visible(dialog)) continue;
    const text = label(dialog);
    const kind = quotaKind(text);
    if (kind) {
      const confirm = acknowledgement(dialog);
      if (confirm || kind === "limit") return { kind, confirm };
      pending = { kind };
      continue;
    }
    // 旧版容器也用来提示其他限制，不能随意点它的主按钮。
    if (dialog.matches(BOSS.limitDialog)) {
      if (/休息一下|无法进行沟通/.test(text)) return { kind: "limit", confirm: acknowledgement(dialog) };
      return { kind: "unknown" };
    }
  }

  // 外层类名和按钮标签都变了时，从标题往上找同时包含正文和按钮的小容器。
  if (!document.body.textContent.includes("温馨提示")) return pending;
  for (const title of document.querySelectorAll("h2, h3, h4, [role=heading], div, span, p")) {
    if (normalize(title.textContent) !== "温馨提示" || !visible(title)) continue;
    for (let box = title.parentElement; box && box !== document.body; box = box.parentElement) {
      const text = label(box);
      if (text.length > 160) break;
      const kind = quotaKind(text);
      if (kind) return { kind, confirm: acknowledgement(box) };
    }
  }
  return pending;
}

// 限制提醒也会使用 cancel-btn。只认同一可见弹窗内的按钮组合或发送成功标题。
export function findGreetingClose() {
  for (const dialog of document.querySelectorAll(BOSS.chatDialog)) {
    if (dialog.closest(BOSS.limitDialog) || !visible(dialog)) continue;
    const actions = [...dialog.querySelectorAll(BOSS.greetingAction)];
    const button = (text) => actions.find((el) => matches(el, text))
      || [...dialog.querySelectorAll("span, div")].find((el) => !el.childElementCount && matches(el, text));
    const stay = button(BOSS.stayOnPageText);
    const sent = [...dialog.querySelectorAll(BOSS.greetingTitle)]
      .some((el) => matches(el, BOSS.greetingTitleText));
    if (stay && (sent || button(BOSS.chatButtonContacted))) return stay;
    if (sent) {
      const close = dialog.querySelector(BOSS.greetingClose);
      if (close && visible(close)) return close;
    }
  }

  // 弹窗外层改名时，仅接受并排的两个操作按钮，不能拿详情区的“继续沟通”凑对。
  for (const stay of document.querySelectorAll(BOSS.greetingAction)) {
    if (normalize(stay.textContent) !== BOSS.stayOnPageText || stay.closest(BOSS.limitDialog) || !visible(stay)) continue;
    const other = stay.nextElementSibling || stay.previousElementSibling;
    if (other?.matches(BOSS.greetingAction) && !other.matches(BOSS.chatButton) && matches(other, BOSS.chatButtonContacted)) return stay;
  }
  return null;
}

// 只用于超时诊断，不依赖开发者工具，也不把招呼语或页面正文写进日志。
export function hasGreetingHint() {
  const text = normalize(document.body.innerText ?? document.body.textContent);
  return text.includes(BOSS.greetingTitleText) || text.includes(BOSS.stayOnPageText);
}
