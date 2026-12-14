import { findGreetingClose, findLimitDialog, hasGreetingHint } from "./boss/chat-dialog.js";
import { cleanDesc, findInDetail, getDetailRoot, highlightCard } from "./boss/page.js";
import { BOSS } from "./boss/selectors.js";
import { checkJobCards, createStreakGuard, streakStopMessage } from "./boss/self-check.js";
import { AutoRefresh, MAX_EMPTY_REFRESHES } from "./auto-refresh.js";
import { CONFIG, RECRUITER_STATUS_OPTIONS, isJobsPage } from "./config.js";
import { ContactedJobs } from "./contacted.js";
import { DELIVERY_LOCK_NAME, Delivery } from "./delivery.js";
import { ExpectTabs } from "./expect-tabs.js";
import { coarseExplain, coarseRejectReason, hasFilterRules, jobTypeAccepted, jobTypeFilterActive, readCardInfo } from "./filters.js";
import { industryBatches } from "./rules/industries.js";
import { classifyJob, degreeRejectBy, onlyIntern } from "./rules/job-type.js";
import { describeRecommendFilters, recommendFilters } from "./rules/recommend-filter.js";
import { isSalaryFilterActive } from "./rules/salary.js";
import { keywordSnippet, matchKeyword } from "./rules/keywords.js";
import { RunStatus } from "./run-status.js";
import { CONFIG_FIELD_LABELS, formatConfigValue, getCurrentConfig } from "./settings-store.js";
import { SkippedJobs } from "./skipped.js";
import { saveLogEntries, state } from "./state.js";
import { UI } from "./ui/index.js";
import { showNotification } from "./ui/notify.js";

// 打开过详情的岗位卡片会记下“哪个账号、用哪套规则判断过”。同一套规则下再开始投递时跳过，
// 中途停下再继续能接着投；改了规则后重新判断。详情加载超时的只在本次投递里跳过。
function rulesKey() {
  const { targetCount, ...rules } = getCurrentConfig();
  const text = JSON.stringify(rules);
  let hash = 5381;
  for (let i = 0; i < text.length; i++) hash = ((hash * 33) ^ text.charCodeAt(i)) >>> 0;
  return hash.toString(36);
}

// 按岗位 id 在当前页找卡片（补投、定位时用）
export const findCardById = (jobId) => (jobId
  ? Array.from(document.querySelectorAll(BOSS.jobCard)).find((card) => ContactedJobs.idOf(card) === jobId) || null
  : null);

// seen：自动刷新前已打开详情判断过的岗位，刷新后卡片上的标记没了，按岗位 id 认出来
const isHandled = (card, run) => card.dataset.zdlProcessed === run.mark || card.dataset.zdlTimeout === run.id
  || (run.seen.size > 0 && run.seen.has(ContactedJobs.idOf(card)));

// 开始投递时日志里的规则说明：第一行是摘要，其余行折叠起来，点开看每条规则的完整内容。
function filterSummary() {
  const config = getCurrentConfig();
  const count = (key) => config[key].length;
  const group = (label, keys) => {
    const parts = keys.filter(([key]) => count(key)).map(([key, name]) => `${name} ${count(key)}`);
    return parts.length ? `${label}${parts.join("/")}` : "";
  };
  const salary = isSalaryFilterActive(config.salaryFilter, config.jobTypeFilter.types);
  const activity = count("recruiterActivityStatus") < RECRUITER_STATUS_OPTIONS.length;
  const summary = [
    jobTypeFilterActive() ? formatConfigValue("jobTypeFilter", config.jobTypeFilter) : "",
    group("职位名 ", [["includeTags", "包含"], ["coarseRequiredTags", "必须"], ["coarseBlockedTags", "排除"]]),
    count("locationTags") ? `工作地 ${config.locationTags.join("、")}` : "",
    salary ? `薪资 ${formatConfigValue("salaryFilter", config.salaryFilter)}` : "",
    count("blockedCompanies") ? `排除公司 ${count("blockedCompanies")} 家` : "",
    count("industries") ? `公司行业 ${count("industries")} 个` : "",
    group("详情 ", [["detailOptionalTags", "包含"], ["detailRequiredTags", "必须"], ["detailBlockedTags", "排除"]]),
    count("recruiterIncludeTags") || activity ? "招聘者有限制" : "",
  ].filter(Boolean);
  if (!summary.length) return "筛选条件：未设置，列表里的岗位都会尝试沟通";
  const details = Object.keys(CONFIG_FIELD_LABELS)
    .filter((key) => key !== "targetCount" && (Array.isArray(config[key]) ? count(key) && !(key === "recruiterActivityStatus" && !activity) : true))
    .filter((key) => (key === "jobTypeFilter" ? jobTypeFilterActive() : key === "salaryFilter" ? salary : true))
    .map((key) => `${CONFIG_FIELD_LABELS[key]}：${formatConfigValue(key, config[key])}`);
  return `筛选条件：${summary.join(" · ")}\n${details.join("\n")}`;
}

// 列表里没有可投的岗位时，说清楚是投完了还是规则没匹配上。
function listExhaustedMessage(total, fresh, contacted, rejected) {
  if (!total) return { reason: "当前列表没有岗位", hint: "" };
  const hint = "可以换城市或搜索词继续";
  if (!fresh) return { reason: `当前列表的 ${total} 个岗位都已处理完`, hint };
  const reasons = Object.entries(rejected).sort((a, b) => b[1] - a[1]);
  const top = reasons.slice(0, 4).map(([label, n]) => `${label} ${n}`).join("、");
  const ruled = fresh - contacted;
  if (!ruled) return { reason: `列表已到底，剩下的 ${fresh} 个岗位都已沟通过`, hint };
  return {
    reason: `列表已到底，剩下的 ${ruled} 个新岗位都不符合筛选规则（${top}${reasons.length > 4 ? " 等" : ""}）`,
    hint: "可以在「筛选设置」顶部的预览里看哪条规则挡得最多，或换城市、搜索词继续",
  };
}

// 列表整个换了（改筛选、切栏目）：清掉初筛结果和计数，按新列表从头来
function resetJobList() {
  state.jobList = [];
  state.currentIndex = 0;
  state.jobIndexOffset = 0;
}

export const Core = {
  async startProcessing(run) {
    let roundIndex = 0;
    await this.prepareTabs(run);

    while (Delivery.isCurrent(run)) {
      if (state.delivery.dailyCount >= state.targetCount) {
        this.log(`已达到今日投递目标 ${state.targetCount} 次，自动停止`);
        stopProcess(run);
        return;
      }
      if (state.delivery.dailyCount >= CONFIG.DAILY_LIMIT) {
        this.log(`今日已投递 ${state.delivery.dailyCount} 次，已达每日上限 ${CONFIG.DAILY_LIMIT}，自动停止`);
        stopProcess(run);
        return;
      }

      const remaining = Math.max(state.targetCount - state.delivery.dailyCount, 0);
      const roundSize = roundIndex === 0
        ? Math.min(remaining, 150)
        : Math.max(Math.min(remaining, 150 - roundIndex * 30), 30);

      RunStatus.setActivity("正在加载岗位列表…");
      await this.autoScrollJobList(roundSize, run);
      if (!Delivery.isCurrent(run)) return;

      state.jobList = [];
      state.currentIndex = 0;

      while (Delivery.isCurrent(run)) {
        if (state.delivery.dailyCount >= state.targetCount || state.delivery.dailyCount >= CONFIG.DAILY_LIMIT) break;
        await this.processJobList(run);
        if (!Delivery.isCurrent(run) || run.tabSwitched) break;
        if (state.currentIndex >= state.jobList.length && state.jobList.length > 0) break;
        await this.delay(CONFIG.BASIC_INTERVAL);
      }

      if (!Delivery.isCurrent(run)) break;
      if (state.delivery.dailyCount >= state.targetCount || state.delivery.dailyCount >= CONFIG.DAILY_LIMIT) {
        this.log(state.delivery.dailyCount >= state.targetCount
          ? `已达到今日投递目标 ${state.targetCount} 次，自动停止`
          : `今日已投递 ${state.delivery.dailyCount} 次，已达每日上限 ${CONFIG.DAILY_LIMIT}，自动停止`);
        break;
      }

      // 换了栏目：新列表从头收集
      if (run.tabSwitched) {
        run.tabSwitched = false;
        roundIndex = 0;
        continue;
      }

      state.jobIndexOffset += state.jobList.length;
      roundIndex++;
      this.log(`正在收集第 ${roundIndex + 1} 轮岗位...`);
    }

    if (Delivery.isCurrent(run)) stopProcess(run);
  },

  async autoScrollJobList(roundSize, run) {
    return new Promise((resolve) => {
      const cardSelector = BOSS.jobCard;
      const maxHistory = 5;
      const baseWait = CONFIG.BASIC_INTERVAL + 500;
      let cardCountHistory = [];
      let adaptiveDelay = baseWait;
      let noChangeStreak = 0;

      const maxNeeded = Math.min(roundSize, Math.max(CONFIG.DAILY_LIMIT - state.delivery.dailyCount, 0));
      if (maxNeeded <= 0) {
        resolve({ hitBottom: false });
        return;
      }

      const countFiltered = () => {
        const contacted = ContactedJobs.setFor(run.uid);
        return Array.from(document.querySelectorAll(cardSelector)).filter((card) =>
          !isHandled(card, run) && !coarseRejectReason(readCardInfo(card), contacted)).length;
      };

      const scrollStep = async () => {
        if (!Delivery.isCurrent(run)) { resolve({ hitBottom: false }); return; }

        window.scrollTo({
          top: document.documentElement.scrollHeight,
          behavior: "smooth",
        });
        await this.delay(adaptiveDelay);
        if (!Delivery.isCurrent(run)) { resolve({ hitBottom: false }); return; }

        const cards = document.querySelectorAll(cardSelector);
        const currentCount = cards.length;
        cardCountHistory.push(currentCount);
        if (cardCountHistory.length > maxHistory) cardCountHistory.shift();

        // 自适应延迟：连续 2 次无变化才减半，最低 800ms，有新卡片时重置
        if (cardCountHistory.length >= 2 && cardCountHistory[cardCountHistory.length - 1] !== cardCountHistory[cardCountHistory.length - 2]) {
          adaptiveDelay = baseWait;
          noChangeStreak = 0;
        } else if (cardCountHistory.length >= 3 && cardCountHistory[cardCountHistory.length - 1] === cardCountHistory[cardCountHistory.length - 2]) {
          noChangeStreak++;
          if (noChangeStreak >= 2) {
            adaptiveDelay = Math.max(Math.floor(adaptiveDelay / 2), 800);
          }
        }

        const filtered = countFiltered();
        if (filtered >= maxNeeded) {
          resolve({ hitBottom: false });
          return;
        }

        if (
          cardCountHistory.length === maxHistory &&
          new Set(cardCountHistory).size === 1
        ) {
          this.log("当前页面岗位加载完成，开始沟通");
          resolve({ hitBottom: true });
          return;
        }

        scrollStep();
      };

      scrollStep();
    });
  },

  async processJobList(run) {
    if (!Delivery.isCurrent(run)) return;
    const activeStatusFilter = state.settings.recruiterActivityStatus;
    // 粗筛：只看列表卡片上的信息
    if (!state.jobList || state.jobList.length === 0) {
      const contacted = ContactedJobs.setFor(run.uid);
      const cards = document.querySelectorAll(BOSS.jobCard);
      let skippedContacted = 0;
      let fresh = 0;
      const rejected = {};
      // 粗筛没通过的只在本次投递、同一套规则下不再重复统计；投递中改了规则会重新判断
      const coarseMark = `${run.id}:${rulesKey()}`;
      state.jobList = [];
      cards.forEach((card) => {
        if (isHandled(card, run) || card.dataset.zdlCoarse === coarseMark) return;
        fresh++;
        const info = readCardInfo(card);
        const { reason, label } = coarseExplain(info, contacted);
        if (reason === "contacted") {
          skippedContacted++;
          card.dataset.zdlProcessed = run.mark;
        } else if (reason) {
          rejected[label] = (rejected[label] || 0) + 1;
          card.dataset.zdlCoarse = coarseMark;
        }
        if (reason) return;
        state.jobList.push({
          el: card, jobId: info.jobId, company: info.company, logo: info.logo,
          job: info.title, salary: info.salary, address: info.address, tags: info.tags,
        });
      });

      const contactedNote = skippedContacted ? `，跳过已沟通过的 ${skippedContacted} 个` : "";
      const scope = fresh === cards.length ? `共 ${cards.length} 个岗位` : `新加载 ${fresh} 个岗位（列表共 ${cards.length} 个）`;
      this.log(`筛选完成，${scope}，匹配 ${state.jobList.length} 个${contactedNote}`);
      if (!state.jobList.length) {
        await this.onListExhausted(run, cards.length, listExhaustedMessage(cards.length, fresh, skippedContacted, rejected));
        return;
      }
    }

    if (state.currentIndex >= state.jobList.length) {
      // jobList 已耗尽，返回让外层循环决定是否开始下一轮
      return;
    }

    // 细筛：打开详情后判断
    const item = state.jobList[state.currentIndex];
    const cardEl = item.el;
    // 列表被 BOSS 整个重新加载过（比如筛选条件晚生效），初筛的结果作废，按新列表重新筛
    if (!cardEl.isConnected) {
      this.log("岗位列表已刷新，按新列表重新筛选");
      resetJobList();
      return;
    }
    const cumulativeTotal = state.jobIndexOffset + state.jobList.length;
    const idx = state.jobIndexOffset + state.currentIndex + 1;
    const prefix = `第${idx}/${cumulativeTotal}个，[${item.address}][${item.company}][${item.job}][${item.salary}]`;
    // remediable：被规则挡掉或加载超时的岗位记进“可补投”，误跳过的可以事后补投
    const skip = (message, key = message, remediable = false) => {
      this.log(`${prefix}，${message}，已跳过`);
      run.skips[key] = (run.skips[key] || 0) + 1;
      state.currentIndex++;
      if (remediable) {
        SkippedJobs.add(run.uid, {
          jobId: item.jobId, title: item.job, company: item.company, salary: item.salary, address: item.address, reason: message,
        });
      }
      RunStatus.render();
    };
    highlightCard(cardEl);
    RunStatus.setActivity(`正在看：${item.company} · ${item.job}`);
    const detailReady = await this.openDetail(item, run);
    // 中途停止时不打标记，下次开始会重新处理这个岗位
    if (!Delivery.isCurrent(run)) return;
    if (!detailReady) {
      // 加载超时的岗位本次不再试，下次开始时重试
      cardEl.dataset.zdlTimeout = run.id;
      if (item.jobId) run.seen.add(item.jobId);
      skip("详情加载超时", "详情加载超时", true);
      this.stopIfBroken(run, "detail");
      return;
    }
    run.guard.ok("detail");
    cardEl.dataset.zdlProcessed = run.mark;
    if (item.jobId) run.seen.add(item.jobId);

    let activeTime = "未知";
    const onlineTag = findInDetail(BOSS.recruiterOnline);
    if (onlineTag && onlineTag.textContent.trim() === "在线") {
      activeTime = "在线";
    } else {
      activeTime = findInDetail(BOSS.recruiterActive)?.textContent?.trim() || "未知";
    }
    if (activeStatusFilter.length > 0 && !activeStatusFilter.includes(activeTime)) {
      return skip(`招聘者"${activeTime}"`, "招聘者活跃状态不符", true);
    }

    let matchReason = "";

    // 岗位类型与经验：加上职位描述后给出最终判断
    if (jobTypeFilterActive()) {
      const root = getDetailRoot();
      const detailTags = root === document ? []
        // 经验、学历在详情头部的 .tag-list 里；.job-label-list 是技能标签，不参与类型判断
        : Array.from(root.querySelectorAll(BOSS.detailTags), (li) => li.textContent.trim());
      const jobType = classifyJob({
        title: item.job,
        tags: [...(item.tags || []), ...detailTags],
        desc: cleanDesc(document.querySelector(BOSS.detailDesc)),
        salary: item.salary,
      });
      const degree = degreeRejectBy(detailTags.length ? [...(item.tags || []), ...detailTags] : item.tags || [], state.jobTypeFilter);
      if (degree) return skip(`学历要求"${degree}"`, `学历要求"${degree}"`, true);
      const internship = onlyIntern(state.jobTypeFilter) && jobType.internship;
      if (!jobTypeAccepted(jobType)) {
        if (internship) return skip(internship.reason, "实习条件不符", true);
        return skip(`岗位类型"${jobType.label}"不在投递范围${jobType.evidence ? `（${jobType.evidence}）` : ""}`, `岗位类型"${jobType.label}"`, true);
      }
      matchReason = internship ? `实习依据 ${internship.reason}` : `类型"${jobType.label}"`;
    }
    if (state.detailBlockedTags.length || state.detailRequiredTags.length || state.detailOptionalTags.length) {
      // 判断用小写文本，日志片段从原文截取（关键词正则不区分大小写，命中位置一致）
      const descRaw = cleanDesc(document.querySelector(BOSS.detailDesc));
      const descText = descRaw.toLowerCase();
      const quote = (text, kw) => {
        const snippet = keywordSnippet(text, kw);
        return snippet ? `（${snippet}）` : "";
      };

      // 排除词：只匹配职位描述
      const hitBlocked = state.detailBlockedTags.find((kw) => matchKeyword(descText, kw));
      if (hitBlocked) return skip(`命中排除词"${hitBlocked}"${quote(descRaw, hitBlocked)}`, `详情排除"${hitBlocked}"`, true);

      // 必须/任一：匹配职位描述、职位标签和职位名，只在详情区域内取，避免左侧列表干扰
      if (state.detailRequiredTags.length || state.detailOptionalTags.length) {
        const root = getDetailRoot();
        const join = (selector) => Array.from(root.querySelectorAll(selector))
          .map((li) => li.textContent.trim()).join(" ");
        const jobName = findInDetail(BOSS.detailTitle)?.textContent?.trim() || "";
        const wideRaw = [descRaw, join(BOSS.detailSkillTags), jobName, join(BOSS.detailTags)].filter(Boolean).join(" ");
        const wideText = wideRaw.toLowerCase();

        const missedRequired = state.detailRequiredTags.find((kw) => !matchKeyword(wideText, kw));
        if (missedRequired) return skip(`缺少必须词"${missedRequired}"`, `缺少"${missedRequired}"`, true);
        if (state.detailRequiredTags.length) matchReason = [matchReason, `必须"${state.detailRequiredTags.join("、")}"`].filter(Boolean).join("；");

        if (state.detailOptionalTags.length) {
          const matchedOptional = state.detailOptionalTags.filter((kw) => matchKeyword(wideText, kw));
          if (!matchedOptional.length) return skip("详情没有命中任一关键词", "详情没有命中任一关键词", true);
          matchReason = (matchReason ? matchReason + "；" : "") + `任一"${matchedOptional.join("、")}"${quote(wideRaw, matchedOptional[0])}`;
        }
      }

    }

    // 只投指定招聘者：读不到招聘者职位时不拦截，避免页面结构变化导致全部被跳过
    if (state.recruiterIncludeTags.length) {
      const bossRaw = (findInDetail(BOSS.recruiterTitle)?.textContent || "").replace(/\s+/g, " ").trim();
      if (bossRaw) {
        const hitRecruiter = state.recruiterIncludeTags.find((kw) => matchKeyword(bossRaw.toLowerCase(), kw));
        if (!hitRecruiter) return skip(`招聘者"${bossRaw}"不在只投范围`, "招聘者职位不符", true);
        matchReason = (matchReason ? matchReason + "；" : "") + `招聘者"${bossRaw}"`;
      } else {
        matchReason = (matchReason ? matchReason + "；" : "") + "未读到招聘者职位，未做招聘者筛选";
      }
    }

    const result = await this.contact(run, item);
    if (result === "contacted") return skip("之前已沟通过", "已沟通过");
    if (result === "nobutton") {
      skip("没有沟通按钮");
      this.stopIfBroken(run, "chat");
      return;
    }
    state.currentIndex++;
    this.logContactResult(run, result, prefix, `已投递${matchReason ? `，匹配 ${matchReason}` : ""}`);
  },

  // 在已打开的详情里点“立即沟通”，处理上限弹窗和投递成功弹窗。返回：
  // delivered 投递成功 / contacted 之前沟通过 / nobutton 没有沟通按钮 / target 已达今日目标或上限 /
  // limit 遇到 BOSS 150 次上限 / unconfirmed 点了但没确认成功 / stopped 投递已停止。
  async contact(run, item) {
    const chatBtn = findInDetail(BOSS.chatButton);
    const btnText = chatBtn?.textContent.trim() || "";
    if (btnText !== BOSS.chatButtonNew) {
      if (btnText !== BOSS.chatButtonContacted) return "nobutton";
      run.guard.ok("chat");
      ContactedJobs.add(run.uid, item.jobId);
      return "contacted";
    }
    run.guard.ok("chat");
    if (!Delivery.isCurrent(run)) return "stopped";
    if (state.delivery.dailyCount >= Math.min(state.targetCount, CONFIG.DAILY_LIMIT)) return "target";
    if (findGreetingClose() || findLimitDialog()) {
      this.log("上一次的沟通弹窗未关闭，已停止投递，请先手动处理");
      run.failed = true;
      stopProcess(run);
      return "stopped";
    }
    chatBtn.click();

    const result = await this.waitForChatResult(run);
    if (!Delivery.isCurrent(run, true)) return "stopped";
    if (result === "limit") return "limit";

    if (result === "sent" && await this.handleGreetingModal(item.company, item.logo, item.job, run)) {
      run.guard.ok("confirm");
      ContactedJobs.add(run.uid, item.jobId);
      SkippedJobs.remove(run.uid, [item.jobId]);
      run.delivered++;
      RunStatus.render();
      return "delivered";
    }
    return Delivery.isCurrent(run, true) ? "unconfirmed" : "stopped";
  },

  // 把 contact 的结果写进日志，需要停下来时停止投递。返回是否应继续处理下一个岗位。
  logContactResult(run, result, prefix, deliveredText) {
    if (result === "delivered") {
      this.log(`${prefix}，${deliveredText}`);
      return true;
    }
    if (result === "target") {
      this.log(state.delivery.dailyCount >= CONFIG.DAILY_LIMIT
        ? `${prefix}，今日已达每日上限 ${CONFIG.DAILY_LIMIT} 次，自动停止`
        : `${prefix}，已达今日目标 ${state.targetCount} 次，自动停止`);
      stopProcess(run);
      return false;
    }
    if (result === "limit") {
      this.log(`${prefix}，BOSS限制：今日沟通已达150次上限，自动停止`);
      stopProcess(run);
      return false;
    }
    if (result === "unconfirmed") {
      const hint = hasGreetingHint() ? "看到了沟通提示，但未识别出成功弹窗的关闭按钮" : "未检测到发送成功提示";
      this.log(`${prefix}，未确认投递成功，未增加次数（${hint}）`);
      return !this.stopIfBroken(run, "confirm");
    }
    return false;
  },

  // 补投：用户在“可补投”里选中的岗位，按岗位 id 在当前页找到卡片，打开详情后跳过细筛直接沟通。
  // 其余和正常投递一样：计入今日次数，到今日目标或每日上限就停。
  async processRemedy(run) {
    const items = run.remedy;
    for (let i = 0; i < items.length; i++) {
      if (!Delivery.isCurrent(run)) return;
      const saved = items[i];
      const prefix = `第${i + 1}/${items.length}个，[${saved.address}][${saved.company}][${saved.title}][${saved.salary}]`;
      const card = findCardById(saved.jobId);
      if (!card) {
        this.log(`${prefix}，不在当前页，无法补投，已跳过`);
        continue;
      }
      const info = readCardInfo(card);
      const item = { el: card, jobId: saved.jobId, company: info.company || saved.company, logo: info.logo, job: info.title || saved.title };
      highlightCard(card);
      RunStatus.setActivity(`正在补投：${item.company} · ${item.job}`);
      const ready = await this.openDetail(item, run);
      if (!Delivery.isCurrent(run)) return;
      if (!ready) {
        this.log(`${prefix}，详情加载超时，已跳过`);
        if (this.stopIfBroken(run, "detail")) return;
        continue;
      }
      run.guard.ok("detail");
      const result = await this.contact(run, item);
      if (result === "contacted") {
        SkippedJobs.remove(run.uid, [saved.jobId]);
        this.log(`${prefix}，之前已沟通过，已跳过`);
        continue;
      }
      if (result === "nobutton") {
        this.log(`${prefix}，没有沟通按钮，已跳过`);
        if (this.stopIfBroken(run, "chat")) return;
        continue;
      }
      if (!this.logContactResult(run, result, prefix, "已投递，补投")) return;
    }
    if (Delivery.isCurrent(run)) stopProcess(run);
  },

  // 开始投递时定好这次要投的栏目和顺序：
  // - 有求职意向：只投求职意向，不投「推荐」。停在某个求职意向上就从它开始，停在「推荐」上就从第一个开始，
  //   依次把所有求职意向投一遍
  // - 没有求职意向：只能投「推荐」，按岗位类型设好求职类型和工作经验，并提示去添加求职意向
  // 用户选了公司行业时，每个栏目再按行业 3 个一批依次筛选。都投完才刷新页面，刷新后按同一个起点重新来一遍。
  async prepareTabs(run) {
    const tabs = ExpectTabs.list();
    const expects = tabs.filter((tab) => !tab.recommend);
    const isCurrent = () => Delivery.isCurrent(run);
    let order;
    let startTab = "";
    if (!expects.length) {
      if (tabs.length && !run.chain) {
        this.log(`提示：还没有添加求职意向，这次只投「推荐」。「推荐」按定位列岗位，能投的往往不多；到 ${BOSS.expectSettingsUrl} `
          + "添加「期望职位」后，会改为按各个求职意向投递");
      }
      if (tabs.length && ExpectTabs.activeIndex(tabs) !== 0) {
        RunStatus.setActivity("正在切换到「推荐」…");
        await ExpectTabs.select(tabs[0], isCurrent);
        if (!isCurrent()) return;
      }
      order = [tabs[0]?.name || ""];
    } else {
      const active = ExpectTabs.activeIndex(tabs);
      let start = run.chain
        ? expects.findIndex((tab) => tab.name === run.chain.startTab)
        : expects.findIndex((tab) => tab === tabs[active]);
      if (start < 0) start = 0;
      if (tabs[active] !== expects[start]) {
        RunStatus.setActivity(`正在切换到「${expects[start].name}」…`);
        await ExpectTabs.select(expects[start], isCurrent);
        if (!isCurrent()) return;
      }
      order = [...expects.slice(start), ...expects.slice(0, start)].map((tab) => tab.name);
      startTab = order[0];
      const rest = order.slice(1).map((name) => `「${name}」`).join("");
      this.log(`只投求职意向，不投「推荐」。从「${order[0]}」开始${rest ? `，投完依次切换到：${rest}` : ""}`);
    }
    const batches = industryBatches(state.industries);
    run.tabs = {
      order, index: 0, startTab, recommend: !expects.length && !!tabs.length,
      batches, batch: 0, industriesOriginal: null, industriesApplied: false,
      original: null, applied: false,
    };
    if (batches.length) {
      this.log(`每个栏目按公司行业分 ${batches.length} 批筛选：${batches.map((batch) => `「${batch.join("、")}」`).join("")}`);
    }
    if (run.tabs.recommend) await this.applyRecommendFilters(run);
    await this.applyIndustryBatch(run);
  },

  // 「推荐」按用户定位列岗位，按岗位类型设置帮用户选好求职类型和工作经验，能投的会多一些
  async applyRecommendFilters(run) {
    const wanted = recommendFilters(state.jobTypeFilter);
    const desc = describeRecommendFilters(wanted);
    if (!desc) return;
    run.tabs.original = ExpectTabs.readFilters();
    RunStatus.setActivity("正在设置「推荐」的筛选条件…");
    run.tabs.applied = await ExpectTabs.applyFilters(wanted, () => Delivery.isCurrent(run));
    // 改了筛选列表就整个换了，之前初筛的结果不能再用
    if (run.tabs.applied) resetJobList();
    if (Delivery.isCurrent(run)) this.log(`「推荐」按岗位类型设置筛选：${desc}`);
  },

  // 把公司行业设成当前这一批（BOSS 切栏目时会带着行业条件，所以每到一个栏目都重新设）
  async applyIndustryBatch(run) {
    const tabs = run.tabs;
    if (!tabs.batches.length || !Delivery.isCurrent(run)) return;
    if (tabs.industriesOriginal === null) {
      tabs.industriesOriginal = ExpectTabs.readIndustries();
      if (tabs.industriesOriginal === null) {
        this.log("页面上没找到「公司行业」筛选，这次不按行业筛");
        tabs.batches = [];
        return;
      }
    }
    const batch = tabs.batches[tabs.batch];
    RunStatus.setActivity(`正在筛选公司行业：${batch.join("、")}…`);
    if (await ExpectTabs.applyIndustries(batch, () => Delivery.isCurrent(run))) tabs.industriesApplied = true;
    resetJobList();
  },

  // 结束投递或刷新页面前，把脚本改过的筛选条件改回去（BOSS 切栏目、刷新页面都会带着筛选条件）
  async restorePageFilters(run, isCurrent) {
    const tabs = run.tabs;
    if (!tabs) return;
    if (tabs.industriesApplied) {
      tabs.industriesApplied = false;
      await ExpectTabs.applyIndustries(tabs.industriesOriginal || [], isCurrent);
    }
    if (tabs.applied) {
      tabs.applied = false;
      await ExpectTabs.applyFilters(tabs.original, isCurrent);
    }
  },

  // 当前列表投完了，按顺序换下一批行业或下一个求职意向。换了返回 true，这次要投的都投完了返回 false
  async switchToNextTab(run, reason) {
    const tabs = run.tabs;
    if (!tabs) return false;
    const isCurrent = () => Delivery.isCurrent(run);
    const here = () => {
      const name = tabs.order[tabs.index] ? `「${tabs.order[tabs.index]}」` : "当前列表";
      return tabs.batches.length ? `${name}行业「${tabs.batches[tabs.batch].join("、")}」` : name;
    };
    if (tabs.batch < tabs.batches.length - 1) {
      const from = here();
      tabs.batch++;
      this.log(`${from}已投完（${reason}），换行业「${tabs.batches[tabs.batch].join("、")}」继续`);
      await this.applyIndustryBatch(run);
      run.tabSwitched = true;
      return true;
    }
    while (tabs.index < tabs.order.length - 1) {
      const from = here();
      tabs.index++;
      const name = tabs.order[tabs.index];
      const tab = ExpectTabs.list().find((item) => !item.recommend && item.name === name);
      if (!tab) {
        this.log(`没找到求职意向「${name}」，跳过`);
        continue;
      }
      this.log(`${from}已投完（${reason}），切换到求职意向「${name}」继续`);
      RunStatus.setActivity(`正在切换到「${name}」…`);
      await ExpectTabs.select(tab, isCurrent);
      tabs.batch = 0;
      await this.applyIndustryBatch(run);
      resetJobList();
      run.tabSwitched = true;
      return true;
    }
    return false;
  },

  // 当前列表没有可投的岗位了：还没到今日目标就刷新页面换一批接着投，否则结束。
  async onListExhausted(run, total, { reason, hint }) {
    if (await this.switchToNextTab(run, reason)) return;
    const left = Math.min(state.targetCount, CONFIG.DAILY_LIMIT) - state.delivery.dailyCount;
    const plan = total && left > 0 ? AutoRefresh.plan(run, rulesKey()) : null;
    if (!plan || plan.stop) {
      const why = plan?.stop === "empty" ? `，连续 ${MAX_EMPTY_REFRESHES} 次刷新都没有投出新岗位`
        : plan?.stop === "max" ? "，自动刷新次数已用完" : "";
      this.log(`${reason}${why}，本次结束。${hint}`);
      stopProcess(run);
      return;
    }
    this.log(`${reason}，今日还差 ${left} 个，刷新页面换一批岗位继续投递（第 ${plan.refreshes} 次刷新）`);
    RunStatus.setActivity("即将刷新页面，换一批岗位…");
    // 留几秒给用户点“停止投递”
    await this.delay(3000);
    if (!Delivery.isCurrent(run)) return;
    // 刷新会保留网址里的筛选条件，先改回去，刷新后从干净的页面重新来
    await this.restorePageFilters(run, () => Delivery.isCurrent(run));
    if (!Delivery.isCurrent(run)) return;
    run.refreshing = true;
    stopProcess(run);
    location.reload();
  },

  // 开始投递前检查职位列表能不能读出来，读不出关键信息时不启动。
  checkPageBeforeStart() {
    const cards = Array.from(document.querySelectorAll(BOSS.jobCard)).slice(0, 15);
    const { errors, warnings } = checkJobCards(cards.map(readCardInfo));
    warnings.forEach((warning) => this.log(`页面检查：${warning}`));
    if (!errors.length) return true;
    errors.forEach((error) => this.log(`页面检查异常：${error}`));
    showNotification("页面检查未通过，未开始投递，详见日志", "error");
    return false;
  },

  // 同一步连续失败到上限时停止投递，返回是否已停止。
  stopIfBroken(run, step) {
    if (!run.guard.fail(step) || !Delivery.isCurrent(run)) return false;
    run.failed = true;
    this.log(streakStopMessage(step));
    showNotification("投递已自动停止，详见日志", "error");
    stopProcess(run);
    return true;
  },

  // 一次投递任务结束后汇总结果，方便看出哪条规则过严。
  logRunSummary(run) {
    if (run.remedy) {
      this.log(`本次补投成功 ${run.delivered} 个，共选了 ${run.remedy.length} 个`);
      return;
    }
    const skips = Object.entries(run.skips).sort((a, b) => b[1] - a[1]);
    const skipped = skips.reduce((sum, [, n]) => sum + n, 0);
    if (!run.delivered && !skipped) return;
    const top = skips.slice(0, 6).map(([key, n]) => `${key} ${n}`).join("、");
    const more = skips.length > 6 ? " 等" : "";
    this.log(`本次共投递 ${run.delivered} 个，详情页跳过 ${skipped} 个${top ? `（${top}${more}）` : ""}`);
    const remediable = SkippedJobs.list(run.uid).length;
    if (remediable) this.log(`提示：被细筛跳过的 ${remediable} 个岗位可以点日志上方的「可补投」复查，误跳过的可以补投`);
  },

  // 点开岗位并等右侧详情切换到这个岗位，避免用上一个岗位的详情做筛选。
  // 判断依据：详情标题与卡片职位名一致，且标题或正文已变化（本来就显示该岗位时除外）。
  async openDetail(item, run) {
    const normalize = (text) => (text || "").replace(/\s+/g, "").toLowerCase();
    const wanted = normalize(item.job);
    const readDesc = () => cleanDesc(document.querySelector(BOSS.detailDesc));
    const detailTitle = () => [...document.querySelectorAll(BOSS.detailTitle)]
      .find((el) => !el.closest(`${BOSS.jobCard}, #boss-pro-panel`));
    const titleMatches = (el) => {
      const title = normalize(el?.textContent);
      return !!title && !!wanted && (title.includes(wanted) || wanted.includes(title));
    };
    const previousDesc = readDesc();
    const previousTitle = normalize(detailTitle()?.textContent);
    const alreadyShown = titleMatches(detailTitle());
    const startedAt = Date.now();

    item.el.scrollIntoView({ behavior: "smooth", block: "center" });
    item.el.click();

    const ready = await this.waitFor(() => {
      if (state.activeRun !== run || !state.isRunning) return true;
      const desc = readDesc();
      if (!desc) return false;
      const title = detailTitle();
      if (title && !titleMatches(title)) return false;
      const titleChanged = !!title && normalize(title.textContent) !== previousTitle;
      return alreadyShown || titleChanged || desc !== previousDesc;
    }, CONFIG.DETAIL_TIMEOUT, 200);

    // 保留最短操作间隔，不因页面加载快而点得过快。
    const rest = CONFIG.OPERATION_INTERVAL - (Date.now() - startedAt);
    if (rest > 0) await this.delay(rest);
    return !!ready;
  },

  async dismissReminder(run, quota) {
    if (!Delivery.isCurrent(run) || !quota.confirm) return false;
    this.log("BOSS 提醒：已沟通 120 位，还剩 30 次");
    quota.confirm.click();
    // 等动画结束，不能在同一个提醒上反复点击。第二层可能直接换成上限提示。
    return this.waitFor(() => findLimitDialog()?.kind !== "reminder", 2000, 150);
  },

  // 提醒不代表本次已发送，点“好”后仍要等明确的发送结果。
  async waitForChatResult(run) {
    for (let step = 0; step < 2; step++) {
      const result = await this.waitFor(() => {
        const quota = findLimitDialog();
        if (!quota) return findGreetingClose() && { kind: "sent" };
        return quota.kind === "limit" || quota.confirm ? quota : null;
      }, 8000);
      if (!Delivery.isCurrent(run, true)) return null;
      if (result?.kind === "sent") return "sent";
      if (result?.kind === "limit") {
        result.confirm?.click();
        return "limit";
      }
      if (!result || step || !await this.dismissReminder(run, result)) break;
    }
    if (findLimitDialog()) {
      this.log("沟通提示未关闭，已停止投递，请手动处理");
      run.failed = true;
      stopProcess(run);
    }
    return null;
  },

  async handleGreetingModal(companyName, companyLogo, jobTitle, run) {
    // 只在确认成功时记一次，关闭弹窗的重试不重复计数。
    const today = new Date().toLocaleDateString();
    if (!Delivery.recordSuccess(run)) return false;

    // 异步写入日志、投递历史、公司图标（不阻塞后续岗位处理）
    const _companyName = companyName, _companyLogo = companyLogo;
    setTimeout(() => {
      // 更新公司投递历史
      if (_companyName) {
        if (!state.deliveryHistory[today]) state.deliveryHistory[today] = {};
        const entry = state.deliveryHistory[today][_companyName];
        const record = entry && typeof entry === "object" ? entry
          : { count: typeof entry === "number" ? entry : 0, logo: "" };
        record.count = (record.count || 0) + 1;
        if (_companyLogo && !record.logo) record.logo = _companyLogo;
        // 记下投了这家公司的哪些岗位（同名岗位只记一次）
        if (jobTitle) record.jobs = [...new Set([...(record.jobs || []), jobTitle])].slice(-20);
        state.deliveryHistory[today][_companyName] = record;
        try { localStorage.setItem("zdlDeliveryHistory", JSON.stringify(state.deliveryHistory)); } catch (e) {}
        if (_companyLogo && !state.companyLogos[_companyName]) {
          state.companyLogos[_companyName] = _companyLogo;
          try { localStorage.setItem("zdlCompanyLogos", JSON.stringify(state.companyLogos)); } catch (e) {}
        }
      }
    }, 0);

    // 动画或重新渲染可能换掉按钮，每次点击前重新定位。
    await this.delay(200);
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!Delivery.isCurrent(run, true)) return true;
      const close = findGreetingClose();
      if (!close) break;
      close.click();
      await this.delay(300);
    }
    // 有时先显示发送成功，关掉后才露出额度提醒。
    const quota = findLimitDialog();
    if (quota?.kind === "reminder") await this.dismissReminder(run, quota);
    if (findGreetingClose() || findLimitDialog()) {
      this.log("已确认发送，但沟通弹窗未关闭，已停止投递，请手动关闭");
      run.failed = true;
      stopProcess(run);
    }
    return true;
  },

  async delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  },

  // 阻塞等待：每隔 intervalMs 执行 predicate()，一旦返回真值立即 resolve
  // 超时返回 null。不会卡死 UI（基于 Promise + setTimeout）
  async waitFor(predicate, timeoutMs, intervalMs = 300) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const result = predicate();
      if (result) return result;
      await this.delay(intervalMs);
    }
    return null;
  },

  // 日志按结构渲染：岗位行拆成“职位名 + 公司/薪资 + 原因 + 状态标签”，其余为普通提示行
  renderLogItem(logEntry) {
    const item = document.createElement("div");
    item.className = "zdl-log-item";
    const escape = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const rich = (text) => escape(text).replace(/「([^」]{1,60})」/g, '<mark class="zdl-log-hit">$1</mark>')
      .replace(/https:\/\/www\.zhipin\.com\/[^\s<，。；]*/g, (url) => `<a href="${url}" target="_blank" rel="noopener">${url}</a>`);
    const head = logEntry.match(/^\[([^\]]+)\]\s*([\s\S]*)$/);
    const time = head ? head[1] : "";
    const message = head ? head[2] : logEntry;
    const timeEl = document.createElement("span");
    timeEl.className = "zdl-log-time";
    timeEl.textContent = time.replace(/^(\d{1,2}:\d{2}):\d{2}$/, "$1");
    timeEl.title = time;

    const job = message.match(/^第(\d+)\/(\d+)个，\[(.*?)\]\[(.*?)\]\[(.*?)\]\[(.*?)\]，([\s\S]*)$/);
    if (job) {
      const [, index, total, address, company, title, salary, rest] = job;
      const status = /已投递/.test(rest) ? "ok" : /已跳过/.test(rest) ? "skip" : "info";
      // 已投递：“已投递，匹配 xx”显示“匹配 xx”，“已投递，补投…”显示“补投…”
      const reason = status === "ok"
        ? rest.replace(/^已投递，匹配\s*/, "匹配 ").replace(/^已投递，?/, "")
        : rest.replace(/，?已跳过$/, "");
      item.classList.add("zdl-log-job", status);
      item.title = `第 ${index}/${total} 个`;
      const body = document.createElement("div");
      body.className = "zdl-log-body";
      const line = document.createElement("div");
      line.className = "zdl-log-line";
      const name = document.createElement("strong");
      name.textContent = title;
      const meta = document.createElement("span");
      meta.className = "zdl-log-meta";
      meta.textContent = [company, salary, address].filter(Boolean).join(" · ");
      line.append(name, meta);
      body.appendChild(line);
      if (reason) {
        const desc = document.createElement("div");
        desc.className = "zdl-log-desc";
        desc.innerHTML = rich(reason);
        body.appendChild(desc);
      }
      const badge = document.createElement("span");
      badge.className = `zdl-log-badge ${status}`;
      badge.textContent = status === "ok" ? "已投递" : status === "skip" ? "跳过" : "提示";
      item.append(timeEl, body, badge);
      return item;
    }

    const text = document.createElement("div");
    text.className = "zdl-log-text";
    // 多行消息：第一行直接显示，其余折叠
    const [first, ...rest] = message.split("\n");
    text.innerHTML = rich(first);
    if (rest.length) {
      const more = document.createElement("details");
      more.className = "zdl-log-more";
      const label = document.createElement("summary");
      label.textContent = "查看完整规则";
      const body = document.createElement("div");
      body.innerHTML = rest.map(rich).join("<br>");
      more.append(label, body);
      text.appendChild(more);
    }
    item.append(timeEl, text);
    if (/本次共投递|本次结束|自动停止|投递已停止|已离开职位页/.test(message)) item.classList.add("zdl-log-key");
    if (/投递已停止|失败|异常/.test(message)) item.classList.add("zdl-log-error");
    if (/^提示：/.test(message)) item.classList.add("zdl-log-tip");
    return item;
  },

  log(message) {
    const logEntry = `[${new Date().toLocaleTimeString()}] ${message}`;
    state.logEntries.push(logEntry);
    saveLogEntries();
    const logPanel = document.querySelector("#pro-log");
    if (logPanel) {
      // 用户往上翻看旧日志时不强行滚到底
      const atBottom = logPanel.scrollHeight - logPanel.scrollTop - logPanel.clientHeight < 40;
      logPanel.appendChild(this.renderLogItem(logEntry));
      if (atBottom) logPanel.scrollTop = logPanel.scrollHeight;
      UI._refreshLogTabs();
    }
  },

};

export function stopProcess(run = state.activeRun) {
  if (run && state.activeRun !== run) return;
  if (run) run.cancelled = true;
  state.isRunning = false;
  state.currentIndex = 0;
  Delivery.render();
}

export async function toggleProcess() {
  if (state.activeRun) {
    if (state.isRunning) {
      state.activeRun.userStopped = true;
      Core.log("已手动停止投递");
      stopProcess(state.activeRun);
    }
    return;
  }
  await runDelivery();
}

// 补投选中的岗位：items 为 SkippedJobs 里的记录
export async function startRemedy(items) {
  if (state.activeRun || !items.length) return;
  await runDelivery({ remedy: items });
}

// 页面加载后：如果是投递中自动刷新的，等列表和账号就绪后接着投。
export async function resumeAfterRefresh() {
  const chain = AutoRefresh.read();
  if (!chain?.resumeAt) return;
  Core.log("页面已刷新，等岗位列表加载后继续投递…");
  const ready = await Core.waitFor(() => state.activeRun || (state.account.id && document.querySelector(BOSS.jobCard)), 30000, 500);
  if (state.activeRun) return;
  const pending = ready ? AutoRefresh.pending(state.account.id) : null;
  if (!pending) {
    AutoRefresh.clear();
    Core.log(ready ? "账号已变化或等待太久，没有自动继续投递，可以手动开始" : "岗位列表加载超时，没有自动继续投递，可以手动开始");
    return;
  }
  AutoRefresh.markResumed(pending);
  await runDelivery({ resume: pending });
}

async function runDelivery({ remedy = null, resume = null } = {}) {
  Delivery.sync();
  if (!state.account.id || state.account.needsReload || state.account.error) {
    showNotification(state.account.error || (state.account.needsReload
      ? "账号已变化，请刷新页面后启动" : "未识别到账号，请确认登录后重试"), "error");
    return;
  }
  if (!isJobsPage()) {
    showNotification("请先切换到「职位」页再启动", "error");
    return;
  }
  if (!remedy && !resume && !hasFilterRules()) {
    const choice = await UI._confirm({
      title: "还没有设置筛选规则",
      message: "现在开始会对列表里的所有岗位发起沟通，包括销售、客服等不相关的岗位。建议先用求职向导生成一套基础规则。",
      actions: [
        { label: "仍然开始", value: "start" },
        { label: "打开求职向导", value: "wizard", primary: true },
      ],
    });
    if (choice === "wizard") {
      UI._showSettingsPanel();
      UI._openWizard();
    }
    if (choice !== "start" || state.activeRun) return;
  }
  if (!navigator.locks?.request) {
    showNotification("当前浏览器不支持投递任务锁，请使用新版 Chrome 或 Edge", "error");
    return;
  }
  const run = {
    uid: state.account.id, id: Math.random().toString(36).slice(2), mark: "",
    started: false, cancelled: false, delivered: 0, skips: {}, guard: createStreakGuard(), remedy,
    seen: new Set(), chain: null, chainDelivered: 0, refreshing: false, tabs: null, tabSwitched: false,
  };
  // 手动开始是新的一次投递；自动刷新后接着投时带上之前的进度
  if (resume) {
    run.chain = resume;
    run.delivered = run.chainDelivered = Number(resume.delivered) || 0;
    run.skips = { ...resume.skips };
  } else {
    AutoRefresh.clear();
  }
  state.activeRun = run;
  Delivery.render();
  // 浏览器会给后台标签页的定时器限速，投递会明显变慢：切到后台时提醒一次
  const onVisibilityChange = () => {
    if (!document.hidden || run.warnedHidden || state.activeRun !== run || !state.isRunning) return;
    run.warnedHidden = true;
    Core.log("提示：页面在后台时浏览器会限速，投递会明显变慢，建议让这个标签页保持在前台");
  };
  document.addEventListener("visibilitychange", onVisibilityChange);
  try {
    // 同一浏览器只运行一个投递任务，避免多标签重复投递及计数覆盖。
    await navigator.locks.request(DELIVERY_LOCK_NAME, { ifAvailable: true }, async (lock) => {
      if (!lock) throw new Error("本机已有其他标签页正在投递，请先停止该任务");
      Delivery.sync();
      if (run.cancelled || state.account.id !== run.uid || state.account.needsReload || state.account.error) {
        throw new Error("账号或投递记录已变化，请刷新页面后重试");
      }
      Delivery.prepare(run);
      if (state.delivery.dailyCount >= Math.min(state.targetCount, CONFIG.DAILY_LIMIT)) {
        Core.log(`当前账号今日已投递 ${state.delivery.dailyCount} 次，已达今日目标或上限${remedy ? "，无法补投" : ""}`);
        return;
      }
      if (remedy) {
        run.started = true;
        state.isRunning = true;
        Delivery.render();
        Core.log(`开始补投选中的 ${remedy.length} 个岗位，跳过细筛直接沟通`);
        await Core.processRemedy(run);
        return;
      }
      if (!Core.checkPageBeforeStart()) return;
      run.mark = `${run.uid}:${rulesKey()}`;
      if (resume?.rules === rulesKey()) run.seen = new Set(resume.seen);
      state.jobList = [];
      state.currentIndex = 0;
      state.jobIndexOffset = 0;
      run.started = true;
      state.isRunning = true;
      Delivery.render();
      if (resume) {
        Core.log(`继续投递（已自动刷新 ${resume.refreshes} 次，本次已投 ${run.delivered} 个）`);
      } else {
        Core.log(`开始自动海投，时间：${new Date().toLocaleTimeString()}`);
        Core.log(filterSummary());
      }

      await Core.startProcessing(run);
    });
  } catch (error) {
    run.failed = true;
    Core.log(`投递已停止：${state.account.error || error.message}`);
    showNotification(state.account.error || error.message, "error");
  } finally {
    document.removeEventListener("visibilitychange", onVisibilityChange);
    highlightCard(null);
    if (!run.refreshing) AutoRefresh.clear();
    if (!run.refreshing && isJobsPage()) {
      await Core.restorePageFilters(run, () => !state.activeRun || state.activeRun === run).catch(() => {});
    }
    if (run.started && !run.refreshing) {
      Core.logRunSummary(run);
      RunStatus.finish(run.userStopped ? "已停止" : run.failed ? "投递异常" : "投递完成");
    }
    if (state.activeRun === run) {
      state.isRunning = false;
      state.activeRun = null;
      Delivery.render();
    }
  }
}
