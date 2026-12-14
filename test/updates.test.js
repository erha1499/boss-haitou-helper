import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { OUTPUT_FILE } from "../scripts/build.js";
import { INSTALL_URL, UPDATE_KEY, isNewer } from "../src/updates.js";
import { job, openFakeBoss } from "./support/fake-boss.js";

const installed = (await readFile(OUTPUT_FILE, "utf8")).match(/^\/\/\s+@version\s+(\S+)/m)[1];
const latest = "999.0.1";
const meta = (version) => ({ ok: true, text: async () => `// ==UserScript==\n// @version   ${version}\n// ==/UserScript==` });
const cached = (version) => ({ [UPDATE_KEY]: { version, time: Date.now() } });

test("版本逐段比较，忽略相同、旧版及异常数据", () => {
  assert.ok(isNewer("2.10.0", "2.9.9"));
  assert.ok(isNewer("3.0.0", "2.99.99"));
  assert.ok(isNewer("2.8.11", "2.8.2"));
  for (const older of ["2.8.2", "2.8.1", "2.7.99", "3.0", "3.0.0-dev", "<img>", null]) {
    assert.equal(isNewer(older, "2.8.2"), false);
  }
});

test("完整脚本自动检查并显示更新入口，打开日志时才获取提交标题", async () => {
  const requests = [];
  const fetch = async (url, options) => {
    requests.push({ url, options });
    if (url.includes("/src/meta.js")) return meta(latest);
    const messages = ["处理 120 次提醒（v999.0.1）\n详细正文", "Bump version to 2.7.0", "<img src=x>已沟通120次"];
    return { ok: true, json: async () => messages.map((message) => ({ commit: { message } })) };
  };
  const page = await openFakeBoss({ jobs: [job(1)], storage: { zdlTargetCount: "1" }, fetch });
  try {
    const doc = page.document;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, "https://raw.githubusercontent.com/erha1499/boss-haitou-helper/main/src/meta.js");
    assert.ok(doc.querySelector(".zdl-version").textContent.includes(installed));
    const banner = doc.querySelector(".zdl-update-banner");
    assert.equal(banner.hidden, false);
    assert.ok(banner.textContent.includes(latest));
    assert.ok(doc.querySelector(".zdl-mini-icon.zdl-has-update"));
    const install = banner.querySelector("a");
    assert.equal(install.href, INSTALL_URL);
    assert.equal(install.target, "_blank");
    assert.ok((await readFile(OUTPUT_FILE, "utf8")).match(/^\/\/\s+@downloadURL\s+(\S+)/m)[1] === install.href);
    banner.querySelector("button").click();
    await new Promise((resolve) => setImmediate(resolve));
    const dialog = doc.querySelector(".zdl-updates[open]");
    assert.deepEqual([...dialog.querySelectorAll("li")].map((li) => li.textContent),
      ["处理 120 次提醒（v999.0.1）", "<img src=x>已沟通120次"]);
    assert.equal(dialog.querySelector("img"), null);
    assert.ok(requests.some((r) => r.url.includes("commits?sha=main&path=boss-haitou-helper.user.js")));
    for (const { options } of requests) {
      assert.equal(options.credentials, "omit");
      assert.equal(options.referrerPolicy, "no-referrer");
    }
    await page.run();
    assert.equal(page.stats().dailyCount, 1);
    dialog.querySelector(".zdl-icon-btn").click();
    assert.equal(dialog.open, false);
  } finally { page.close(); }
});

test("换批复用缓存，手动检查可以跳过缓存，日志不可用时保留安装入口", async () => {
  let requests = 0;
  const page = await openFakeBoss({ jobs: [job(1)], storage: cached(installed), fetch: async (url) => {
    requests++;
    if (url.includes("/commits?")) return { ok: false };
    return meta(latest);
  } });
  try {
    const doc = page.document;
    doc.dispatchEvent(new page.window.Event("visibilitychange"));
    assert.equal(requests, 0);
    assert.equal(doc.querySelector(".zdl-update-banner").hidden, true);
    doc.querySelector(".zdl-version").click();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(requests, 2);
    assert.equal(doc.querySelector(".zdl-update-banner").hidden, false);
    assert.match(doc.querySelector(".zdl-updates ul").textContent, /无法读取/);
    assert.equal(doc.querySelector(".zdl-updates .zdl-config-primary").hidden, false);
    assert.equal(JSON.parse(page.window.localStorage.getItem(UPDATE_KEY)).version, latest);
  } finally { page.close(); }
});

test("检查超时或数据异常时不报假更新，手动重试后能恢复", async () => {
  let result = null;
  const page = await openFakeBoss({ jobs: [job(1)], fetch: async () => {
    if (!result) throw new Error("连接超时");
    return meta(result);
  } });
  try {
    const doc = page.document;
    result = "9.9.9<script>";
    doc.querySelector(".zdl-version").click();
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(doc.querySelector(".zdl-updates").textContent, /检查失败/);
    assert.equal(doc.querySelector(".zdl-update-banner").hidden, true);
    result = installed;
    doc.querySelector(".zdl-updates .zdl-import-footer button").click();
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(doc.querySelector(".zdl-updates").textContent, /暂无新版/);
    assert.equal(doc.querySelector(".zdl-update-banner").hidden, true);
  } finally { page.close(); }
});
