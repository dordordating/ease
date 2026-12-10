"use strict";

const element = id => document.getElementById(id);
const number = new Intl.NumberFormat("fa-IR");
const tehran = { timeZone: "Asia/Tehran" };
const fullDate = new Intl.DateTimeFormat("fa-IR", { dateStyle: "long", ...tehran });
const dateTime = new Intl.DateTimeFormat("fa-IR", { dateStyle: "short", timeStyle: "short", ...tehran });
const shortDate = new Intl.DateTimeFormat("fa-IR", { day: "numeric", month: "short", ...tehran });
const clock = new Intl.DateTimeFormat("fa-IR", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", ...tehran });
const languages = new Intl.DisplayNames("fa", { type: "language", fallback: "code" });
const titles = { overview: "نمای کلی", users: "کاربران", settings: "تنظیمات" };
const serviceNames = {
  translation: "ترجمهٔ آنلاین", assistant: "دستیار Ease", accounts: "حساب‌ها و ورود",
  sync: "همگام‌سازی", markets: "بازار", mail: "ایمیل"
};
const tiers = { economy: "اقتصادی", standard: "سریع", premium: "دقیق", assistant: "دستیار Ease" };
const integrationNames = {
  account_google: "ورود با Google", account_email: "ارسال کد ثبت‌نام", gmail: "Gmail OAuth", outlook: "Outlook OAuth"
};
const configGroups = [
  {
    title: "سهمیه و ظرفیت",
    description: "سهمیه‌ها بین ترجمهٔ آنلاین و دستیار مشترک‌اند.",
    fields: [
      ["user_daily_limit", "سهمیهٔ روزانهٔ هر حساب", [1], "تعداد درخواست برای هر حساب"],
      ["global_daily_limit", "سهمیهٔ روزانهٔ سرور", [1], "مجموع درخواست‌های همهٔ حساب‌ها"],
      ["max_concurrent_translations", "درخواست‌های هم‌زمان", [1, 16], "ظرفیت پردازش اشتراکی سرور"],
      ["max_translation_characters", "طول متن ترجمه", [100, 12000], "برحسب نویسه. رابط فعلی افزونه تا ۴٬۰۰۰ نویسه می‌پذیرد."],
      ["max_output_tokens", "حداکثر توکن خروجی", [128, 12000], "در هر پاسخ ترجمه یا دستیار"]
    ]
  },
  {
    title: "مدل‌های ترجمه",
    description: "شناسهٔ کامل مدل را به‌شکل provider/model وارد کنید.",
    fields: [
      ["openrouter_model_economy", "مدل اقتصادی"], ["openrouter_model_standard", "مدل سریع"],
      ["openrouter_model_premium", "مدل دقیق"]
    ]
  },
  {
    title: "مدل‌های دستیار",
    description: "مدل جایگزین در صورت اختلال مدل اصلی به کار می‌رود.",
    fields: [
      ["openrouter_model_assistant", "مدل اصلی"], ["openrouter_model_assistant_fallback", "مدل جایگزین"]
    ]
  }
];
const fields = new Map(configGroups.flatMap(group => group.fields.map(([key, label, range, hint]) => [key, { label, range, hint }])));

let signedIn = false;
let route = "overview";
let period = 7;
let overviewRun = 0;
let userRun = 0;
let currentPage = 1;
let filterTimer;
let toastTimer;
let configuration;
let saving = false;
let configConflict = false;
let configRun = 0;
let loginWait;
const configInputs = new Map();

function node(tag, className = "", text) {
  const part = document.createElement(tag);
  if (className) part.className = className;
  if (text !== undefined) part.textContent = text;
  return part;
}

function formatDate(value, formatter = dateTime) {
  return value ? formatter.format(new Date(value)) : "—";
}

function localeName(locale) {
  if (!locale) return "ثبت نشده";
  try { return languages.of(locale); }
  catch { return locale; }
}

function timeElement(value) {
  const time = node("time", "", formatDate(value));
  if (value) time.dateTime = value;
  return time;
}

function metricProgress(value, max, label) {
  const progress = node("progress");
  progress.max = Math.max(1, max);
  progress.value = Math.min(value, progress.max);
  progress.setAttribute("aria-label", label);
  return progress;
}

function banner(id, message) {
  const target = element(id);
  target.textContent = message || "";
  target.hidden = !message;
}

function inform(message, isError = false) {
  const toast = element("toast");
  clearTimeout(toastTimer);
  toast.dataset.error = String(isError);
  banner("toast", message);
  toastTimer = setTimeout(() => banner("toast", ""), 4500);
}

function connection(state) {
  const indicator = element("connection");
  indicator.dataset.state = state;
  indicator.querySelector("span").textContent = state === "ok" ? "اتصال به Ease API برقرار است" : "اتصال نیاز به بررسی دارد";
}

class PanelError extends Error {
  constructor(response, body) {
    super(typeof body?.detail === "string" ? body.detail : body?.detail?.code);
    this.status = response.status;
    this.fields = body?.detail?.fields ?? [];
    this.retryAfter = Number(response.headers.get("Retry-After")) || 0;
  }
}

async function api(path, data) {
  const response = await fetch("/admin/api/" + path, {
    method: data === undefined ? "GET" : "POST",
    credentials: "same-origin", cache: "no-store",
    headers: data === undefined ? { Accept: "application/json" } : { Accept: "application/json", "Content-Type": "application/json" },
    body: data === undefined ? undefined : JSON.stringify(data), signal: AbortSignal.timeout(14_000)
  });
  const result = response.status === 204 ? undefined : await response.json().catch(() => undefined);
  if (!response.ok) {
    if (response.status === 401 && signedIn) showSignIn("نشست مدیریت پایان یافته است. دوباره وارد شوید.");
    throw new PanelError(response, result);
  }
  return result;
}

function showSignIn(message = "") {
  signedIn = false;
  overviewRun += 1;
  userRun += 1;
  configRun += 1;
  clearTimeout(filterTimer);
  clearTimeout(loginWait);
  configuration = undefined;
  configConflict = false;
  element("user-details").close();
  element("app").hidden = true;
  element("boot").hidden = true;
  element("sign-in").hidden = false;
  element("login-submit").disabled = false;
  element("password").value = "";
  element("password").type = "password";
  element("toggle-password").setAttribute("aria-pressed", "false");
  element("toggle-password").textContent = "نمایش";
  element("overview-data").hidden = true;
  element("overview-loading").hidden = false;
  element("user-table").hidden = true;
  element("users-body").replaceChildren();
  element("user-search").value = "";
  element("user-language").value = "";
  currentPage = 1;
  element("detail-fields").replaceChildren();
  element("detail-email").textContent = "";
  element("detail-title").textContent = "جزئیات کاربر";
  element("config-form").hidden = true;
  element("config-history").hidden = true;
  banner("login-error", message);
}

function showApp() {
  signedIn = true;
  element("password").value = "";
  element("sign-in").hidden = true;
  element("boot").hidden = true;
  element("app").hidden = false;
  element("today").dateTime = new Date().toISOString();
  element("today").textContent = fullDate.format(new Date());
  navigate();
}

function navigate() {
  if (!signedIn) return;
  const requested = location.hash.slice(1);
  route = Object.hasOwn(titles, requested) ? requested : "overview";
  for (const link of document.querySelectorAll("[data-nav]")) {
    const active = link.dataset.nav === route;
    element(link.dataset.nav).hidden = !active;
    if (active) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  element("breadcrumb").textContent = titles[route];
  document.title = titles[route] + " · Ease";
  if (route === "overview") void loadOverview();
  if (route === "users") void loadUsers(currentPage);
  if (route === "settings" && !configuration) void loadConfiguration();
}

function renderChart(timeline) {
  const peak = Math.max(4, ...timeline.map(row => row.translation + row.assistant));
  const step = peak <= 20 ? Math.ceil(peak / 4) : Math.ceil(peak / 20) * 5;
  const maximum = step * 4;
  const detail = element("chart-detail");
  detail.textContent = "مصرف سهمیهٔ ترجمه و دستیار";
  const bars = element("bars");
  bars.style.setProperty("--columns", timeline.length);
  const items = timeline.map(row => {
    const day = shortDate.format(new Date(row.day + "T12:00:00Z"));
    const label = day + " · " + number.format(row.translation) + " ترجمه · " + number.format(row.assistant) + " دستیار";
    const bar = node("button", "bar");
    bar.type = "button";
    bar.setAttribute("aria-label", label);
    bar.title = label;
    const translation = node("span", "translations");
    translation.style.height = (row.translation / maximum * 100) + "%";
    const assistant = node("span", "assistant");
    assistant.style.height = (row.assistant / maximum * 100) + "%";
    if (row.assistant) bar.append(translation, assistant);
    else bar.append(translation);
    const show = () => { detail.textContent = label; };
    bar.addEventListener("focus", show);
    bar.addEventListener("pointerenter", show);
    bar.addEventListener("click", show);
    return bar;
  });
  bars.replaceChildren(...items);
  const dates = timeline.length === 7 ? [0, 2, 4, 6] : [0, 7, 14, 21, 29];
  element("chart-dates").replaceChildren(...dates.map(index =>
    node("span", "", shortDate.format(new Date(timeline[index].day + "T12:00:00Z")))
  ));
  element("ticks").replaceChildren(...[4, 3, 2, 1, 0].map(tick => node("span", "", number.format(tick * step))));
  element("chart-empty").hidden = timeline.some(row => row.translation || row.assistant);
}

function renderServices(activity, integrations, capacity, workspaces, startedAt) {
  const serviceRows = Object.entries(serviceNames).map(([id, name]) => {
    const samples = activity.filter(row => row.service === id);
    const total = samples.reduce((sum, row) => sum + row.requests, 0);
    const elapsed = samples.reduce((sum, row) => sum + row.total_ms, 0);
    const errors = samples.find(row => row.outcome === "error")?.requests ?? 0;
    const constrained = samples.filter(row => row.outcome === "busy" || row.outcome === "limited")
      .reduce((sum, row) => sum + row.requests, 0);
    const recent = samples.map(row => new Date(row.last_at).getTime());
    const last = recent.length ? clock.format(new Date(Math.max(...recent))) : "—";
    const mean = total ? number.format(Math.round(elapsed / total)) + " میلی‌ثانیه" : "—";
    const line = node("tr");
    const heading = node("th", "", name);
    heading.scope = "row";
    line.append(heading);
    for (const [label, value, className] of [["درخواست", number.format(total)], ["خطای سرویس", number.format(errors), errors ? "service-issue" : ""],
      ["محدود یا مشغول", number.format(constrained)], ["میانگین زمان", mean], ["آخرین درخواست", last]]) {
      const cell = node("td", className, value);
      cell.dataset.label = label;
      line.append(cell);
    }
    return line;
  });
  element("services-body").replaceChildren(...serviceRows);
  const badges = Object.entries(integrationNames).map(([key, name]) => {
    const configured = integrations[key];
    const badge = node("span", "badge" + (configured ? " good" : ""));
    badge.append(node("strong", "", name), node("span", "", configured ? "تنظیم‌شده" : "نیاز به تنظیم"));
    return badge;
  });
  badges.unshift(
    node("span", "badge", "پردازش AI  " + number.format(capacity.active_requests) + " از " + number.format(capacity.max_concurrent_translations)),
    node("span", "badge", number.format(workspaces) + " میزکار همگام‌شده"),
    node("span", "badge", "شروع سرور " + formatDate(startedAt))
  );
  element("integration-list").replaceChildren(...badges);
}

function renderOverview(data) {
  const { totals, capacity } = data;
  element("requests-today").textContent = number.format(totals.requests);
  element("global-limit").textContent = "از " + number.format(capacity.global_daily_limit);
  element("quota-progress").max = capacity.global_daily_limit;
  element("quota-progress").value = Math.min(totals.requests, capacity.global_daily_limit);
  const remaining = Math.max(0, capacity.global_daily_limit - totals.requests);
  element("remaining").textContent = remaining ? number.format(remaining) + " درخواست باقی‌مانده" : "سهمیهٔ امروز پر شده است";
  const today = data.timeline.at(-1);
  element("translations-today").textContent = number.format(today.translation);
  element("assistant-today").textContent = number.format(today.assistant);
  element("users-total").textContent = number.format(totals.users);
  element("users-active").textContent = number.format(totals.active_users) + " حساب با درخواست AI امروز";
  element("user-limit").textContent = number.format(capacity.user_daily_limit) + " درخواست";
  const breakdown = Object.entries(tiers).map(([key, label]) => {
    const count = data.tiers[key] ?? 0;
    const row = node("div", "tier-row" + (key === "assistant" ? " tier-assistant" : ""));
    const title = node("div", "tier-label");
    title.append(node("span", "", label), node("strong", "", number.format(count)));
    row.append(title, metricProgress(count, totals.requests, label + " از کل مصرف امروز"));
    return row;
  });
  element("tier-summary").replaceChildren(...breakdown);
  renderChart(data.timeline);
  renderServices(data.activity, data.integrations, capacity, totals.workspaces, data.started_at);
  element("updated-at").textContent = "به‌روز در " + formatDate(data.at, clock);
}

async function loadOverview() {
  const run = ++overviewRun;
  element("refresh").disabled = true;
  banner("overview-error", "");
  try {
    const data = await api("overview?days=" + period);
    if (!signedIn || run !== overviewRun) return;
    renderOverview(data);
    connection("ok");
    element("overview-data").hidden = false;
  } catch {
    if (!signedIn || run !== overviewRun) return;
    connection("offline");
    banner("overview-error", "دریافت آمار انجام نشد. دوباره تلاش کنید.");
  } finally {
    if (run === overviewRun) {
      element("refresh").disabled = false;
      element("overview-loading").hidden = true;
    }
  }
}

function showUser(user, limit) {
  element("detail-title").textContent = user.name && user.name !== user.email ? user.name : "جزئیات کاربر";
  element("detail-email").textContent = user.email;
  const lines = [
    ["زبان رابط", localeName(user.locale)], ["نسخهٔ افزونه", user.extension_version || "ثبت نشده", true],
    ["مصرف امروز", number.format(user.requests_today) + " از " + number.format(limit)],
    ["ایمیل تأییدشده برای ورود", user.verified_email ? "بله" : "ثبت نشده"],
    ["تاریخ ساخت حساب", formatDate(user.created_at)], ["آخرین ورود با کد", formatDate(user.last_sign_in_at)],
    ["آخرین فعالیت", formatDate(user.last_seen_at)], ["دادهٔ همگام‌سازی", user.has_workspace ? "ذخیره شده" : "ثبت نشده"]
  ];
  element("detail-fields").replaceChildren(...lines.map(([label, value, ltr]) => {
    const line = node("div");
    const displayed = node("dd", "", value);
    if (ltr && user.extension_version) displayed.dir = "ltr";
    line.append(node("dt", "", label), displayed);
    return line;
  }));
  element("user-details").showModal();
}

function userRow(user, limit) {
  const tr = node("tr");
  const account = node("div", "cell-account");
  const name = node("strong", "", user.name || user.email);
  name.dir = "auto";
  account.append(name);
  if (user.name && user.name !== user.email) {
    const address = node("bdi", "", user.email);
    address.dir = "ltr";
    account.append(address);
  }
  const metadata = node("div", "cell-metadata");
  const version = node("small", "", user.extension_version || "نسخه ثبت نشده");
  if (user.extension_version) version.dir = "ltr";
  metadata.append(node("span", "", localeName(user.locale)), version);
  const quota = node("div", "cell-quota");
  quota.append(node("span", "", number.format(user.requests_today) + " از " + number.format(limit)),
    metricProgress(user.requests_today, limit, "مصرف سهمیهٔ کاربر"));
  const button = node("button", "button icon-button", "جزئیات");
  button.type = "button";
  button.setAttribute("aria-label", "جزئیات حساب " + user.email);
  button.addEventListener("click", () => showUser(user, limit));
  for (const [cell, label] of [[account, ""], [metadata, "زبان و نسخه"], [quota, "مصرف امروز"],
    [timeElement(user.last_seen_at), "آخرین فعالیت"], [button, ""]]) {
    const td = node("td");
    if (label) td.dataset.label = label;
    td.append(cell);
    tr.append(td);
  }
  return tr;
}

async function loadUsers(page = 1) {
  const run = ++userRun;
  const select = element("user-language");
  const query = element("user-search").value.trim();
  const locale = select.value;
  banner("users-error", "");
  element("users-loading").hidden = !element("user-table").hidden;
  for (const id of ["page-prev", "page-next"]) element(id).disabled = true;
  try {
    const data = await api("users", { query, locale, page });
    if (!signedIn || run !== userRun) return;
    connection("ok");
    currentPage = data.page;
    const pages = Math.max(1, Math.ceil(data.total / data.size));
    element("user-count").textContent = number.format(data.total) + " حساب";
    const all = new Option("همهٔ زبان‌ها", "");
    select.replaceChildren(all, ...data.locales.map(value => new Option(localeName(value), value)));
    select.value = data.locales.includes(locale) ? locale : "";
    element("users-body").replaceChildren(...data.users.map(user => userRow(user, data.daily_limit)));
    element("user-table").hidden = !data.users.length;
    element("pagination").hidden = pages <= 1;
    element("page-label").textContent = "صفحهٔ " + number.format(data.page) + " از " + number.format(pages);
    element("page-prev").disabled = data.page <= 1;
    element("page-next").disabled = data.page >= pages;
    element("no-users").hidden = Boolean(data.users.length);
    element("no-users").textContent = query || locale ? "کاربری با این فیلترها پیدا نشد." : "هنوز حسابی ثبت نشده است.";
  } catch {
    if (!signedIn || run !== userRun) return;
    connection("offline");
    banner("users-error", "دریافت فهرست کاربران انجام نشد. دوباره جست‌وجو کنید.");
  } finally {
    if (run === userRun) element("users-loading").hidden = true;
  }
}

function prepareConfiguration() {
  for (const group of configGroups) {
    const panel = node("section", "panel");
    const heading = node("div", "panel-head");
    const copy = node("div");
    copy.append(node("h2", "", group.title), node("p", "muted", group.description));
    heading.append(copy);
    const list = node("div", "fields");
    for (const [key, label, range, hint] of group.fields) {
      const field = node("div", "field");
      const title = node("label", "", label);
      title.htmlFor = key;
      const input = node("input", range ? "number-input" : "model");
      input.id = key;
      input.dir = "ltr";
      input.type = "text";
      input.autocomplete = "off";
      input.spellcheck = false;
      input.inputMode = range ? "numeric" : "text";
      input.maxLength = range ? 16 : 200;
      input.setAttribute("aria-describedby", "hint-" + key + " error-" + key);
      const hintText = node("small", "", hint);
      hintText.id = "hint-" + key;
      hintText.hidden = !hint;
      const error = node("small", "field-error");
      error.id = "error-" + key;
      error.hidden = true;
      field.append(title, input, hintText, error);
      configInputs.set(key, input);
      list.append(field);
    }
    panel.append(heading, list);
    element("config-groups").append(panel);
  }
}

function fillConfiguration(values) {
  for (const [key, input] of configInputs) input.value = String(values[key]);
}

function localizedDigits(value) {
  return value.replace(/[۰-۹]/g, digit => String(digit.charCodeAt(0) - 0x6f0))
    .replace(/[٠-٩]/g, digit => String(digit.charCodeAt(0) - 0x660));
}

function fieldError(key, issue) {
  const input = configInputs.get(key);
  if (input) {
    if (issue) input.setAttribute("aria-invalid", "true");
    else input.removeAttribute("aria-invalid");
    banner("error-" + key, issue);
  }
}

function draftConfiguration(showErrors = false) {
  const changes = {};
  let valid = true;
  for (const [key, input] of configInputs) {
    const { range } = fields.get(key);
    const raw = input.value.trim();
    const text = range ? localizedDigits(raw) : raw;
    const value = range ? Number(text) : text;
    let issue = "";
    if (range) {
      const [min, max = Number.MAX_SAFE_INTEGER] = range;
      if (!/^[0-9]+$/.test(text) || !Number.isSafeInteger(value) || value < min || value > max) {
        issue = range[1] ? "عددی بین " + number.format(min) + " و " + number.format(max) + " وارد کنید."
          : "عدد صحیح " + number.format(min) + " یا بیشتر وارد کنید.";
      }
    } else if (!/^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._:+-]*$/i.test(text)) {
      issue = "شناسهٔ معتبر مدل را وارد کنید.";
    }
    if (showErrors || input.hasAttribute("aria-invalid")) fieldError(key, issue);
    valid &&= !issue;
    if (value !== configuration?.values[key] || issue) changes[key] = value;
  }
  return { changes, valid };
}

function updateSaveBar() {
  if (!configuration) return;
  const dirty = Object.keys(draftConfiguration().changes).length > 0;
  element("save").disabled = !dirty || saving || configConflict;
  element("discard").disabled = !dirty || saving;
  element("reset-defaults").disabled = saving;
  element("save").textContent = saving ? "در حال ذخیره…" : "ذخیرهٔ تنظیمات";
  element("save-state").parentElement.dataset.dirty = String(dirty);
  element("save-state").textContent = dirty ? "تغییرات ذخیره نشده‌اند."
    : configuration.updated_at ? "آخرین ذخیره " + formatDate(configuration.updated_at) : "تنظیمات پیش‌فرض سرور فعال‌اند.";
}

function renderHistory(history) {
  const changes = history.map(entry => {
    const details = node("details");
    const count = Object.keys(entry.changes).length;
    details.append(node("summary", "", number.format(count) + " تغییر · " + formatDate(entry.changed_at)));
    for (const [key, { before, after }] of Object.entries(entry.changes)) {
      const line = node("div", "change-line");
      const oldValue = node("code", "", typeof before === "number" ? number.format(before) : before);
      const newValue = node("code", "", typeof after === "number" ? number.format(after) : after);
      oldValue.dir = "ltr";
      newValue.dir = "ltr";
      line.append(node("strong", "", fields.get(key)?.label || key), node("span", "", "از"), oldValue,
        node("span", "", "به"), newValue);
      details.append(line);
    }
    return details;
  });
  element("history-rows").replaceChildren(...(changes.length ? changes : [node("p", "muted", "هنوز تغییری ثبت نشده است.")]));
}

function renderConfiguration(result) {
  configuration = result;
  configConflict = false;
  fillConfiguration(result.values);
  for (const key of fields.keys()) fieldError(key, "");
  element("config-form").hidden = false;
  element("config-history").hidden = false;
  element("reload-settings").hidden = true;
  renderHistory(result.history);
  updateSaveBar();
}

async function loadConfiguration() {
  const run = ++configRun;
  element("config-loading").hidden = false;
  element("reload-settings").disabled = true;
  banner("config-error", "");
  try {
    const result = await api("config");
    if (!signedIn || run !== configRun) return;
    connection("ok");
    renderConfiguration(result);
  } catch {
    if (!signedIn || run !== configRun) return;
    connection("offline");
    banner("config-error", "دریافت تنظیمات انجام نشد.");
    element("reload-settings").hidden = false;
  } finally {
    if (run === configRun) {
      element("config-loading").hidden = true;
      element("reload-settings").disabled = false;
    }
  }
}

async function saveConfiguration(event) {
  event.preventDefault();
  if (saving || configConflict || !configuration) return;
  const { changes, valid } = draftConfiguration(true);
  if (!valid) {
    element("config-form").querySelector('[aria-invalid="true"]')?.focus();
    return;
  }
  if (!Object.keys(changes).length) return;
  saving = true;
  for (const input of configInputs.values()) input.readOnly = true;
  updateSaveBar();
  banner("config-error", "");
  try {
    const result = await api("config", { revision: configuration.revision, changes });
    if (!signedIn) return;
    renderConfiguration(result);
    inform("تنظیمات ذخیره و اعمال شد.");
  } catch (error) {
    if (!signedIn) return;
    if (error.status === 409) {
      configConflict = true;
      banner("config-error", "تنظیمات در نشست دیگری تغییر کرده است. آخرین مقادیر را دریافت کنید.");
      element("reload-settings").hidden = false;
    } else if (error.status === 422) {
      for (const key of error.fields) fieldError(key, "مقدار این فیلد را بررسی کنید.");
      inform("برخی مقادیر قابل ذخیره نیستند.", true);
      element("config-form").querySelector('[aria-invalid="true"]')?.focus();
    } else {
      inform("ذخیرهٔ تنظیمات انجام نشد. دوباره تلاش کنید.", true);
    }
  } finally {
    saving = false;
    for (const input of configInputs.values()) input.readOnly = false;
    updateSaveBar();
  }
}

async function login(event) {
  event.preventDefault();
  const button = element("login-submit");
  button.disabled = true;
  banner("login-error", "");
  let locked = false;
  try {
    await api("login", { password: element("password").value });
    showApp();
  } catch (error) {
    if (error.status === 429) {
      locked = true;
      const wait = Math.max(1, error.retryAfter);
      banner("login-error", "ورود موقتاً محدود است. حدود " + number.format(Math.ceil(wait / 60)) + " دقیقه دیگر تلاش کنید.");
      loginWait = setTimeout(() => { button.disabled = false; }, wait * 1000);
    } else if (error.status === 401) {
      banner("login-error", "گذرواژه صحیح نیست.");
      element("password").focus();
      element("password").select();
    } else {
      banner("login-error", "ورود انجام نشد. دوباره تلاش کنید.");
    }
  } finally {
    button.disabled = locked;
  }
}

document.querySelectorAll("svg.icon").forEach(icon => icon.setAttribute("aria-hidden", "true"));
element("login-form").addEventListener("submit", login);
element("toggle-password").addEventListener("click", ({ currentTarget }) => {
  const visible = element("password").type === "password";
  element("password").type = visible ? "text" : "password";
  currentTarget.setAttribute("aria-pressed", String(visible));
  currentTarget.textContent = visible ? "پنهان" : "نمایش";
});
element("logout").addEventListener("click", async ({ currentTarget }) => {
  currentTarget.disabled = true;
  try {
    await api("logout", {});
    showSignIn();
  } catch { inform("خروج انجام نشد. دوباره تلاش کنید.", true); }
  finally { element("logout").disabled = false; }
});
element("refresh").addEventListener("click", loadOverview);
for (const button of document.querySelectorAll("[data-days]")) {
  button.addEventListener("click", () => {
    period = Number(button.dataset.days);
    for (const option of document.querySelectorAll("[data-days]")) option.setAttribute("aria-pressed", String(option === button));
    void loadOverview();
  });
}
element("user-filters").addEventListener("submit", event => {
  event.preventDefault();
  clearTimeout(filterTimer);
  void loadUsers(1);
});
element("user-search").addEventListener("input", () => {
  clearTimeout(filterTimer);
  filterTimer = setTimeout(() => { if (signedIn && route === "users") void loadUsers(1); }, 230);
});
element("user-language").addEventListener("change", () => { clearTimeout(filterTimer); void loadUsers(1); });
element("page-prev").addEventListener("click", () => { if (currentPage > 1) void loadUsers(currentPage - 1); });
element("page-next").addEventListener("click", () => { void loadUsers(currentPage + 1); });
element("config-form").addEventListener("input", updateSaveBar);
element("config-form").addEventListener("submit", saveConfiguration);
element("discard").addEventListener("click", () => {
  fillConfiguration(configuration.values);
  updateSaveBar();
});
element("reset-defaults").addEventListener("click", () => {
  fillConfiguration(configuration.defaults);
  updateSaveBar();
});
element("reload-settings").addEventListener("click", loadConfiguration);
window.addEventListener("hashchange", navigate);
setInterval(() => { if (signedIn && route === "overview" && !document.hidden) void loadOverview(); }, 30_000);

prepareConfiguration();
api("session").then(status => status?.authenticated ? showApp() : showSignIn())
  .catch(() => showSignIn("اتصال به سرور برقرار نشد. دوباره تلاش کنید."));
