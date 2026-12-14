import { REPO_URL } from "./config.js";

const repo = REPO_URL.replace("https://github.com/", "");
const raw = `https://raw.githubusercontent.com/${repo}/main`;
const file = "boss-haitou-helper.user.js";
// 安装链接始终指向仓库中的脚本，远程响应和本地缓存只能提供版本号、文字。
export const INSTALL_URL = `${raw}/${file}`;
export const HISTORY_URL = `${REPO_URL}/commits/main/${file}`;
export const CHECK_INTERVAL = 30 * 60 * 1000;
export const UPDATE_KEY = "zdlUpdateCheckV1";

const validVersion = (value) => typeof value === "string" && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(value);

export function isNewer(candidate, installed) {
  if (!validVersion(candidate) || !validVersion(installed)) return false;
  const a = candidate.split(".").map(Number);
  const b = installed.split(".").map(Number);
  return a[0] !== b[0] ? a[0] > b[0] : a[1] !== b[1] ? a[1] > b[1] : a[2] > b[2];
}

async function request(url) {
  const response = await fetch(url, {
    credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store", signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error("无法访问 GitHub");
  return response;
}

export async function fetchVersion() {
  const response = await request(`${raw}/src/meta.js`);
  const meta = await response.text();
  const version = meta.match(/^\/\/[ \t]+@version[ \t]+(\S+)[ \t]*$/m)?.[1];
  if (!validVersion(version)) throw new Error("无法读取版本号");
  return version;
}

export async function recentChanges() {
  const response = await request(`https://api.github.com/repos/${repo}/commits?sha=main&path=${file}&per_page=12`);
  const commits = await response.json();
  return commits.map((item) => item.commit.message.split(/\r?\n/, 1)[0].trim().slice(0, 180))
    .filter((line) => line && !/^bump version to\b/i.test(line)).slice(0, 5);
}

// 刷新换批和多标签页共用检查时间。失败时保留已发现的版本，稍后重试。
export function readUpdateCache() {
  let value;
  try { value = JSON.parse(localStorage.getItem(UPDATE_KEY)); } catch {}
  const age = Date.now() - value?.time;
  return {
    version: validVersion(value?.version) ? value.version : "",
    fresh: age >= 0 && age < (value?.failed ? 5 * 60 * 1000 : CHECK_INTERVAL),
  };
}
