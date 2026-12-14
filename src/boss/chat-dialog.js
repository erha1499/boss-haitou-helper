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

export function findLimitDialog() {
  return [...document.querySelectorAll(BOSS.limitDialog)].find(visible);
}

// 限制提醒也会使用 cancel-btn。只认同一可见弹窗内的按钮组合或发送成功标题。
export function findGreetingClose() {
  for (const dialog of document.querySelectorAll(BOSS.greetingDialog)) {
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
