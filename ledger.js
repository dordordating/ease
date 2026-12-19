import { canRetryLedgerDelivery, canSendLedgerManually, ledgerFastRefreshSeconds, ledgerPageSize, ledgerRefreshIntervals,
  ledgerRefreshSeconds, markLedgerArrivalsSeen, readLedgerPage } from "./ledger-store.js";
import { ledgerDirections, ledgerEndpoint, ledgerMessage, ledgerSigningKeyId, ledgerSigningSecret } from "./ledger-webhook.js";

const emptyPage = { rows: [], total: 0, page: 1 };
const highlightDuration = 4400;
const entryDuration = 460;
const accountLabels = { loan: "ledgerKindLoan", current: "ledgerKindCurrent", shortterm: "ledgerKindShortterm", longterm: "ledgerKindLongterm", other: "ledgerKindOther" };

export function ledgerFormats(locale, dateLocale, t) {
  return {
    locale, amounts: new Intl.NumberFormat(locale), dates: new Intl.DateTimeFormat(dateLocale, { dateStyle: "medium", timeStyle: "short", hourCycle: "h23" }),
    types: { deposit: t("ledgerDeposit"), withdrawal: t("ledgerWithdrawal") }
  };
}

export function renderLedger(container, { node, button, glyph, t, locale, dateLocale, settingsButton, windowId, editor, openEditor, reportError }) {
  const { amounts, dates, types } = ledgerFormats(locale, dateLocale, t);
  const digits = new Intl.NumberFormat(locale, { useGrouping: false, minimumIntegerDigits: 4 });
  const signedAmounts = new Intl.NumberFormat(locale, { signDisplay: "always" });
  const section = node("section", "ledger-module");
  container.append(section);
  navigator.storage?.persist?.().catch(() => {});
  let profile;
  let accounts;
  let bankTab;
  let activeDetail;
  let direction = "all";
  let snapshotDirection = direction;
  let snapshot = emptyPage;
  const freshRows = new Map();
  let highlightTimer;
  let message;
  let settingsFields;
  let busy = false;
  let revision = 0;
  let epoch = 0;

  const send = (action, data = {}) => chrome.runtime.sendMessage({ type: ledgerMessage, action, windowId: windowId(),
    scope: action === "view" ? undefined : profile?.scope, ...data });
  const formatDigitTail = account => digits.format(Number(account.last4));
  const directionLabel = value => value === "all" ? t("ledgerAll") : types[value];

  function scheduleHighlightClear() {
    clearTimeout(highlightTimer);
    if (!freshRows.size) return;
    const expires = Math.min(...freshRows.values()) + highlightDuration;
    highlightTimer = setTimeout(() => {
      if (!section.isConnected) return;
      draw();
      scheduleHighlightClear();
    }, Math.max(0, Math.ceil(expires - performance.now())));
  }

  async function refresh(next, page = snapshot.page, rowId, allowEmpty = false) {
    const version = ++revision;
    const result = next ?? (await send("view"))?.profile;
    if (version !== revision || !section.isConnected) return;
    if (!result) throw new Error("Ledger profile unavailable");
    if (!allowEmpty && profile?.account && profile.scope === result.scope && !result.account) {
      message = "ledgerDataMissing";
      draw();
      return;
    }
    if (message === "ledgerDataMissing") message = undefined;
    const same = profile?.account?.id === result.account?.id && profile?.scope === result.scope;
    if (!same) {
      direction = "all";
      activeDetail = undefined;
    }
    const filter = direction;
    const resultPage = result.account ? await readLedgerPage(result.scope, result.account.id, filter, same ? page : 1, rowId) : emptyPage;
    if (version !== revision || !section.isConnected) return;
    if (!allowEmpty && same && filter === "all" && snapshotDirection === "all" && snapshot.total > 0 && resultPage.total === 0) {
      message = "ledgerDataMissing";
      draw();
      return;
    }
    const sameView = same && snapshotDirection === filter && snapshot.page === resultPage.page;
    if (!sameView) {
      freshRows.clear();
      clearTimeout(highlightTimer);
    }
    const arrivals = !rowId && resultPage.page === 1 && !document.hidden
      ? resultPage.rows.filter(row => row.highlightPending && !freshRows.has(row.id)) : [];
    if (arrivals.length) {
      const now = performance.now();
      for (const row of arrivals) freshRows.set(row.id, now);
    }
    profile = result;
    snapshot = resultPage;
    snapshotDirection = filter;
    if (rowId) activeDetail = rowId;
    if (activeDetail && !snapshot.rows.some(row => row.id === activeDetail)) activeDetail = undefined;
    draw();
    if (arrivals.length) {
      scheduleHighlightClear();
      requestAnimationFrame(() => {
        if (!section.isConnected || document.hidden || profile?.scope !== result.scope || profile.account?.id !== result.account.id
          || snapshotDirection !== filter || snapshot.page !== resultPage.page) return;
        markLedgerArrivalsSeen(result.scope, result.account.id, arrivals.map(row => row.id)).catch(() => {});
      });
    }
  }

  async function run(action, data = {}) {
    if (busy) return false;
    const stamp = epoch;
    message = undefined;
    busy = true;
    draw();
    try {
      if (stamp !== epoch || !section.isConnected) return false;
      const result = await send(action, data);
      if (stamp !== epoch || !section.isConnected) return false;
      if (result?.error) { message = result.error; return false; }
      if (result?.accounts) { accounts = result.accounts; bankTab = result.tabId; }
      if (result?.profile) await refresh(result.profile, snapshot.page, undefined, action === "select");
      return result ?? true;
    } catch {
      message = "ledgerUnavailable";
      return false;
    } finally {
      if (stamp === epoch) {
        busy = false;
        draw();
      }
    }
  }

  function action(key, id, callback, options = {}) {
    const control = button(t(key), options.primary ? "primary-button" : options.iconOnly ? "icon-button" : "secondary-button", {
      symbol: options.symbol, iconOnly: options.iconOnly, onClick: () => { if (!busy) callback(); }
    });
    control.id = id;
    if (busy) control.setAttribute("aria-disabled", "true");
    return control;
  }

  function rowForAccount(account, selectable) {
    const isSelected = account.id === profile?.account?.id;
    const item = node(selectable ? "button" : "div", "ledger-account");
    item.dataset.selected = String(isSelected);
    const label = t(accountLabels[account.kind] ?? accountLabels.other);
    const name = node("span", "ledger-copy");
    name.append(node("strong", "", label));
    if (isSelected) name.append(node("small", "", t("ledgerSelected")));
    const tail = node("bdi", "ledger-number", `•••• ${formatDigitTail(account)}`);
    tail.dir = "ltr";
    item.append(glyph(isSelected ? "check" : "ledger-card", "ledger-mark"), name, tail);
    if (selectable) {
      item.type = "button";
      item.id = `ledger-account-${account.id}`;
      item.setAttribute("aria-pressed", String(isSelected));
      item.setAttribute("aria-label", `${label} · ${t("ledgerAccountNumber", { last4: formatDigitTail(account) })}`);
      item.addEventListener("click", async () => {
        if (await run("select", { id: account.id, tabId: bankTab })) {
          accounts = undefined;
          draw();
          document.getElementById("ledger-read-accounts")?.focus({ preventScroll: true });
        }
      });
    }
    return item;
  }

  function accountsPanel() {
    const card = node("div", "ledger-panel");
    const header = node("div", "ledger-bank-heading");
    const title = node("div", "ledger-copy");
    title.append(node("strong", "", t("ledgerBank")));
    if (profile?.account) {
      title.append(node("small", "", t(message === "ledgerDataMissing" ? "ledgerNeedsAttention" : profile.status ?? "ledgerPaused")));
    }
    header.append(glyph("ledger-card", "ledger-bank-mark"), title);
    const fromBank = action("ledgerOpenBank", "ledger-open-bank", () => run("open"), {
      symbol: "open-window", iconOnly: Boolean(profile?.account)
    });
    header.append(fromBank);
    card.append(header);

    if (accounts?.length) {
      const choices = node("div", "ledger-accounts");
      choices.setAttribute("role", "group");
      choices.setAttribute("aria-label", t("ledgerChangeAccount"));
      choices.append(...accounts.map(account => rowForAccount(account, true)));
      card.append(choices);
    } else if (profile?.account) card.append(rowForAccount(profile.account, false));
    else card.append(node("p", "ledger-hint", t("ledgerSelectAccount")));

    const controls = node("div", "ledger-actions");
    if (profile?.account) {
      controls.append(action(profile.enabled ? "ledgerStop" : "ledgerStart", "ledger-watch", () => run(profile.enabled ? "stop" : "start", { tabId: bankTab }),
        { primary: !profile.enabled, symbol: profile.enabled ? "pause" : "play", iconOnly: profile.enabled }));
      if (profile.enabled) controls.append(action("ledgerCheck", "ledger-check", () => run("check"), { symbol: "refresh", iconOnly: true }));
    }
    const choose = action(profile?.account ? "ledgerChangeAccount" : "ledgerAccounts", "ledger-read-accounts", () => {
      if (accounts?.length) { accounts = undefined; draw(); }
      else run("accounts");
    }, { primary: !profile?.account, symbol: profile?.account ? "swap" : "list", iconOnly: Boolean(profile?.account) });
    choose.setAttribute("aria-expanded", String(Boolean(accounts?.length)));
    controls.append(choose);
    card.append(controls);
    if (profile?.checkedAt) card.append(node("small", "ledger-hint", t("ledgerChecked", { time: dates.format(profile.checkedAt) })));
    if (profile?.account && !profile.checkedAt) {
      const interval = t(`ledgerRefresh${ledgerRefreshSeconds(profile.refreshSeconds)}`);
      card.append(node("small", "ledger-hint", t("ledgerSchedule", { interval })));
    }
    if (busy || message) {
      const status = node("p", "ledger-feedback", t(message ?? "ledgerWorking"));
      status.setAttribute("role", "status");
      status.classList.toggle("ledger-error", Boolean(message));
      card.append(status);
    }
    return card;
  }

  function amountFor(row) {
    const amount = row.direction === "withdrawal" ? -row.amount : row.amount;
    const value = node("span", "ledger-amount");
    const number = node("bdi", "", signedAmounts.format(amount));
    number.dir = "ltr";
    value.append(number, node("span", "", t("ledgerRial")));
    value.dataset.direction = row.direction;
    return value;
  }

  function performanceGuide() {
    const guide = node("p", "ledger-hint ledger-performance-guide");
    const settings = node("bdi", "", "chrome://settings/performance");
    const site = node("bdi", "", "web.bale.ai");
    const option = node("bdi", "", "Always keep these sites active");
    settings.dir = site.dir = option.dir = "ltr";
    guide.append(t("ledgerPerformanceBefore"), " ", settings, " ", t("ledgerPerformanceBetween"), " ", site, " ",
      t("ledgerPerformanceList"), " ", option, t("ledgerPerformanceAfter"));
    return guide;
  }

  function transactionDetail(row, open) {
    const detail = node("div", "ledger-detail");
    detail.id = `ledger-detail-${row.id}`;
    detail.hidden = !open;
    if (!open) return detail;
    if (row.reference) {
      const value = row.reference.replace(/\d/gu, digit => amounts.format(Number(digit)));
      detail.append(node("small", "ledger-hint", t("ledgerReference", { value })));
    }
    if (row.destination && row.destination !== row.sourceCardNumber) {
      const destination = node("bdi", "ledger-detail-destination", row.destination);
      destination.dir = "auto";
      detail.append(node("small", "ledger-hint", t("ledgerDestination")), destination);
    }
    if (row.delivery) {
      const last = row.delivery.attempts.at(-1);
      const delivery = node("div", "ledger-delivery-summary");
      delivery.append(node("small", "ledger-hint", t("ledgerDelivery")), node("span", "ledger-delivery", t(`ledgerDelivery_${row.delivery.state}`)));
      detail.append(delivery);
      if (last) detail.append(node("small", "ledger-hint", [t("ledgerDeliveryTime", { time: dates.format(last.at) }), last.code ? `HTTP ${last.code}` : ""].filter(Boolean).join(" · ")));
    }
    if (canSendLedgerManually(row, profile.webhook?.id)) {
      const sendReceipt = action("ledgerManualSend", `ledger-send-${row.id}`, () => run("send", { id: row.id }), { symbol: "send", iconOnly: true });
      sendReceipt.classList.add("ledger-manual-send");
      detail.append(sendReceipt);
    }
    if (!detail.childElementCount) detail.append(node("small", "ledger-hint", dates.format(row.occurredAt)));
    return detail;
  }

  function transactionCard(row, now) {
    const slot = node("div", "ledger-slot");
    const card = node("article", "ledger-entry");
    card.dataset.rowId = row.id;
    card.dataset.direction = row.direction;
    card.toggleAttribute("data-delivered", row.delivery?.state === "delivered");
    const start = freshRows.get(row.id);
    if (start !== undefined && now - start < highlightDuration) {
      card.dataset.fresh = "";
      slot.style.setProperty("--ledger-animation-delay", `${start - now}ms`);
      if (now - start < entryDuration) {
        slot.dataset.entering = "";
        slot.addEventListener("animationend", event => {
          if (event.target === slot && event.animationName === "ledger-reveal") delete slot.dataset.entering;
        });
      }
    }
    const open = activeDetail === row.id;
    const main = node("div", "ledger-entry-main");
    const item = node("button", "ledger-row");
    item.type = "button";
    item.id = `ledger-row-${row.id}`;
    item.setAttribute("aria-expanded", String(open));
    const copy = node("span", "ledger-copy");
    copy.append(node("strong", "", row.operation || types[row.direction]));
    const number = row.sourceCardNumber || row.destination;
    if (number) {
      const source = node("bdi", "ledger-row-source", number);
      source.dir = row.sourceCardNumber ? "ltr" : "auto";
      if (row.sourceCardNumber) source.dataset.card = "";
      source.title = number;
      copy.append(source);
    }
    const side = node("span", "ledger-row-amount");
    const caption = node("span", "ledger-row-caption");
    caption.append(node("small", "", dates.format(row.occurredAt)), glyph(open ? "chevron-up" : "chevron-down", "ledger-row-chevron"));
    side.append(amountFor(row), caption);
    item.append(glyph(row.direction, "ledger-transaction-glyph"), copy, side);
    item.addEventListener("click", () => {
      activeDetail = open ? undefined : row.id;
      draw();
    });
    main.append(item);
    if (canRetryLedgerDelivery(row, profile.webhook?.id)) {
      const retry = action("ledgerRetry", `ledger-retry-${row.id}`, () => run("retry", { id: row.id }), { symbol: "refresh", iconOnly: true });
      retry.classList.add("ledger-row-retry");
      retry.dataset.state = row.delivery.state;
      main.append(retry);
    }
    const detail = transactionDetail(row, open);
    item.setAttribute("aria-controls", detail.id);
    card.append(main, detail);
    slot.append(card);
    return slot;
  }

  function transactionsPanel() {
    const body = node("div", "ledger-transactions");
    const filters = node("div", "ledger-filters");
    filters.setAttribute("role", "group");
    filters.setAttribute("aria-label", t("ledger"));
    for (const value of ledgerDirections) {
      const item = button(directionLabel(value), "secondary-button", { onClick: () => {
        direction = value;
        refresh(profile, 1).catch(() => reportError("ledgerUnavailable"));
      } });
      item.id = `ledger-filter-${value}`;
      item.setAttribute("aria-pressed", String(direction === value));
      filters.append(item);
    }
    body.append(filters);
    if (!snapshot.rows.length) {
      body.append(node("p", "ledger-hint", t(profile.checkedAt ? "ledgerNoMatches" : "ledgerEmpty")));
      if (direction === "all") body.append(performanceGuide());
    }
    const list = node("div", "ledger-rows");
    const now = performance.now();
    for (const [id, start] of freshRows) if (now - start >= highlightDuration) freshRows.delete(id);
    list.append(...snapshot.rows.map(row => transactionCard(row, now)));
    body.append(list);
    const total = Math.ceil(snapshot.total / ledgerPageSize);
    if (total > 1) {
      const pager = node("div", "ledger-pager");
      const rtl = document.documentElement.dir === "rtl";
      const move = page => refresh(profile, page).catch(() => reportError("ledgerUnavailable"));
      const previous = action("ledgerPreviousPage", "ledger-prev", () => move(snapshot.page - 1), { symbol: rtl ? "chevron-right" : "chevron-left", iconOnly: true });
      const next = action("ledgerNextPage", "ledger-next", () => move(snapshot.page + 1), { symbol: rtl ? "chevron-left" : "chevron-right", iconOnly: true });
      previous.disabled = snapshot.page <= 1;
      next.disabled = snapshot.page >= total;
      pager.append(previous, node("span", "", t("ledgerPage", { page: amounts.format(snapshot.page), total: amounts.format(total) })), next);
      body.append(pager);
    }
    return body;
  }

  function draw() {
    if (!section.isConnected) return;
    const focus = section.contains(document.activeElement) ? document.activeElement.id : null;
    if (profile) {
      section.replaceChildren(accountsPanel());
      if (profile.account) section.append(transactionsPanel());
      else section.append(performanceGuide());
    } else {
      const status = node("p", "ledger-panel ledger-hint", t(message ?? "ledgerLoading"));
      status.setAttribute("role", "status");
      section.replaceChildren(status);
    }
    if (focus) document.getElementById(focus)?.focus({ preventScroll: true });
    settingsButton.disabled = !profile || busy;
  }

  settingsButton.addEventListener("click", () => {
    if (!profile || editor.open) return;
    const { scope, webhook: savedWebhook } = profile;
    const fields = openEditor(t("ledgerSettings"), t("save"), async () => {
      if (profile?.scope !== scope) return false;
      const endpoint = url.value.trim() ? ledgerEndpoint(url.value) : null;
      if (url.value.trim() && !endpoint) { reportError("ledgerWebhookInvalid"); return false; }
      const signingSecret = secret.value.trim();
      const signingKeyId = receiverKeyId.value.trim();
      if (endpoint && signingSecret && !ledgerSigningSecret(signingSecret)) {
        reportError("ledgerSigningKeyInvalid");
        return false;
      }
      if (endpoint && signingKeyId && !ledgerSigningKeyId(signingKeyId)) {
        reportError("ledgerSigningKeyIdInvalid");
        return false;
      }
      if (endpoint && signingKeyId && !signingSecret && endpoint.url !== profile.webhook?.url) {
        reportError("ledgerSigningKeyRequired");
        return false;
      }
      const preferences = { showBadge: showBadge.checked, refreshSeconds: Number(refreshInterval.value) };
      const changedWebhook = endpoint?.url !== savedWebhook?.url
        || Boolean(endpoint && (filter.value !== savedWebhook?.filter || signingSecret || signingKeyId));
      const result = changedWebhook
        ? await run("webhook", { ...preferences, url: endpoint?.url, filter: filter.value, signingSecret, signingKeyId })
        : await run("preferences", preferences);
      if (!result) reportError(message ?? "ledgerUnavailable");
      return result;
    });
    settingsFields = fields;
    const intervalField = node("label", "field");
    const refreshInterval = node("select");
    refreshInterval.id = "ledger-refresh-interval";
    for (const seconds of ledgerRefreshIntervals) {
      const option = node("option", "", t(`ledgerRefresh${seconds}`));
      option.value = String(seconds);
      refreshInterval.append(option);
    }
    refreshInterval.value = String(ledgerRefreshSeconds(profile.refreshSeconds));
    intervalField.append(node("span", "", t("ledgerRefreshInterval")), refreshInterval);
    const badgeField = node("label", "ledger-badge-setting");
    const showBadge = node("input");
    showBadge.type = "checkbox";
    showBadge.id = "ledger-show-badge";
    showBadge.checked = profile.showBadge !== false;
    badgeField.append(node("span", "", t("ledgerShowBadge")), showBadge);
    fields.append(intervalField, badgeField, performanceGuide());
    const urlField = node("label", "field");
    const url = node("input");
    url.type = "url";
    url.dir = "ltr";
    url.autocomplete = "off";
    url.spellcheck = false;
    url.maxLength = 2048;
    url.placeholder = "https://example.com/webhook";
    url.value = profile.webhook?.url ?? "";
    urlField.append(node("span", "", t("ledgerWebhookUrl")), url);
    const filterField = node("label", "field");
    const filter = node("select");
    filter.id = "ledger-webhook-filter";
    for (const value of ledgerDirections) {
      const option = node("option", "", directionLabel(value));
      option.value = value;
      filter.append(option);
    }
    filter.value = profile.webhook?.filter ?? "all";
    filterField.append(node("span", "", t("ledgerWebhookFilter")), filter);
    const receiverIdField = node("label", "field");
    const receiverKeyId = node("input");
    receiverKeyId.id = "ledger-receiver-key-id";
    receiverKeyId.dir = "ltr";
    receiverKeyId.autocomplete = "off";
    receiverKeyId.spellcheck = false;
    receiverIdField.append(node("span", "", t("ledgerReceiverKeyId")), receiverKeyId);
    const secretField = node("label", "field");
    const secret = node("input");
    secret.id = "ledger-signing-secret";
    secret.type = "password";
    secret.dir = "ltr";
    secret.autocomplete = "off";
    secret.spellcheck = false;
    secretField.append(node("span", "", t("ledgerSigningKeyInput")), secret, node("small", "", t("ledgerSigningKeyHint")));
    editor.addEventListener("close", () => { secret.value = ""; }, { once: true });
    fields.append(urlField, filterField, node("p", "ledger-hint", t("ledgerWebhookHint")), receiverIdField, secretField);
    if (profile.webhook) {
      const keyId = profile.webhook.keyId;
      const idField = node("label", "field");
      const id = node("input");
      id.dir = "ltr";
      id.readOnly = true;
      id.value = keyId ?? "";
      idField.append(node("span", "", t("ledgerSigningKeyId")), id);
      const showKey = node("details", "ledger-signing-key");
      const keyField = node("label", "field");
      const key = node("input");
      key.id = "ledger-saved-signing-key";
      key.dir = "ltr";
      key.readOnly = true;
      keyField.append(node("span", "", t("ledgerSigningKey")), key);
      showKey.append(node("summary", "", t("ledgerShowSigningKey")), keyField);
      showKey.addEventListener("toggle", async () => {
        key.value = "";
        if (!showKey.open || !editor.open || profile?.scope !== scope) return;
        try {
          const result = await send("webhook-signing", { keyId });
          if (!showKey.open || !editor.open || !showKey.isConnected || profile?.scope !== scope || profile.webhook?.keyId !== keyId) return;
          if (result?.secret) key.value = result.secret;
          else reportError(result?.error ?? "ledgerUnavailable");
        } catch { if (showKey.open && editor.open && showKey.isConnected) reportError("ledgerUnavailable"); }
      });
      editor.addEventListener("close", () => { key.value = ""; showKey.open = false; }, { once: true });
      const feedback = node("p", "ledger-hint");
      feedback.setAttribute("role", "status");
      const update = (test = profile?.test) => {
        const status = test ? [t(test.ok ? "ledgerTestOk" : "ledgerTestFailed"), test.code ? `HTTP ${test.code}` : ""].filter(Boolean).join(" · ") : "";
        feedback.textContent = status;
        if (test?.detail) {
          const reason = node("bdi", "", test.detail);
          reason.dir = "auto";
          feedback.append(document.createElement("br"), reason);
        }
      };
      const test = action("ledgerTest", "ledger-test-webhook", async () => {
        test.disabled = true;
        try {
          const result = await run("test");
          if (!result) reportError(message ?? "ledgerUnavailable");
          update(result?.profile?.test);
        } finally { test.disabled = false; }
      }, { symbol: "send" });
      const match = () => { test.disabled = ledgerEndpoint(url.value)?.url !== profile?.webhook?.url
        || filter.value !== profile?.webhook?.filter || Boolean(secret.value.trim() || receiverKeyId.value.trim()); };
      fields.append(idField, showKey, test, feedback);
      url.addEventListener("input", match);
      filter.addEventListener("change", match);
      receiverKeyId.addEventListener("input", match);
      secret.addEventListener("input", match);
      update();
    }
    editor.showModal();
  });

  const update = () => refresh().catch(() => { message = "ledgerUnavailable"; draw(); });
  const wakeTimer = setInterval(() => {
    if (!section.isConnected) {
      clearInterval(wakeTimer);
      return;
    }
    if (document.hidden || !profile?.enabled || !profile.account) return;
    const interval = ledgerRefreshSeconds(profile.refreshSeconds) * 1000;
    const now = Date.now();
    if (Number.isFinite(profile.checkedAt) && profile.checkedAt <= now && now - profile.checkedAt < interval) return;
    send("wake").catch(() => {});
  }, ledgerFastRefreshSeconds * 1000);
  draw();
  update();
  return {
    refresh: update,
    reset(scope) {
      if (profile?.scope === scope) return;
      epoch++;
      if (editor.open && settingsFields?.isConnected) editor.close();
      settingsFields = undefined;
      profile = accounts = bankTab = activeDetail = message = undefined;
      busy = false;
      snapshot = emptyPage;
      snapshotDirection = direction = "all";
      freshRows.clear();
      clearTimeout(highlightTimer);
      draw();
      update();
    },
    async open(id) {
      direction = "all";
      await refresh(undefined, 1, id);
      document.getElementById(`ledger-row-${id}`)?.closest(".ledger-entry")?.scrollIntoView({ block: "nearest" });
    }
  };
}
