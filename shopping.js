import { shoppingMessage } from "./shopping-background.js";
import { assistantWatchRule, hasAssistantOfferSelection } from "./assistant-shopping.js";
import { digikalaOrderUrl } from "./shopping-checkout-digikala.js";
import { shoppingCreditPermission } from "./shopping-checkout-digipay.js";
import { shoppingNotificationPermission } from "./shopping-digikala.js";
import { shoppingPermissions } from "./shopping-catalog.js";
import {
  digikalaPrice, parseShoppingNumber, offerFitsQuantity, shoppingNumberDigits, shoppingPollMinutes, shoppingProductCode,
  shoppingProductLink, shoppingProductUrl, shoppingQuantity, shoppingReadErrors, shoppingSearchUrl, shoppingWatchKey
} from "./shopping-store.js";
import { createShoppingSellerPicker } from "./shopping-sellers.js";
import {
  canRetryShoppingPurchase, isShoppingCreditMode, pendingCreditTotal, shoppingPurchaseStatus, shoppingWatchStatus, snappShopReviewTarget
} from "./shopping-purchase-store.js";
import { openPurchaseSettings, purchaseEditor } from "./shopping-purchase-ui.js";
import { createDatePicker } from "./date-picker.js";
import { createTimePicker } from "./time-picker.js";
import { localTaskDay, taskTimestamp } from "./todo-store.js";

const request = (action, data) => chrome.runtime.sendMessage({ type: shoppingMessage, action, ...data })
  .catch(() => ({ error: "shoppingUnavailable" }));
const requestCreditAccess = () => chrome.permissions.request(shoppingCreditPermission).catch(() => false);

export function renderShopping(root, options) {
  const { node, button, glyph, t, icon, locale, dateLocale, firstDay, heading, historyButton, refreshButton, notifyButton, purchaseSettings,
    editor, openEditor, reportError, showToast, mutate, openMenu, askAssistant } = options;
  const numbers = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  const amounts = new Intl.NumberFormat(locale, { useGrouping: "always", maximumFractionDigits: 0 });
  const group = amounts.formatToParts(1000).find(part => part.type === "group").value;
  const percentages = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 0 });
  const dates = new Intl.DateTimeFormat(dateLocale, { dateStyle: "medium", timeStyle: "short" });
  const priceText = rials => t("shoppingTomanPrice", { amount: numbers.format(rials / 10) });
  const price = rials => node("bdi", "shopping-price", priceText(rials));
  let { watches, observations, purchases } = options;
  let historyOpen = false;
  let historyLimit = 16;
  let lookupVersion = 0;
  let access = new Set();
  let live = true;
  let stamp;
  let assistantDraft;

  const form = node("form", "shopping-lookup");
  const stores = Object.keys(shoppingPermissions);
  const storeOf = product => product?.store ?? "digikala";
  const storeLabel = product => t(storeOf(product) === "snappshop" ? "shoppingSnappShop" : "shoppingDigikala");
  const input = node("input");
  input.type = "search";
  input.dir = "auto";
  input.autocomplete = "off";
  input.maxLength = 2000;
  input.placeholder = t("shoppingSearchPlaceholder");
  input.setAttribute("aria-label", input.placeholder);
  const find = button(t("shoppingSearch"), "icon-button shopping-find", { symbol: "search", iconOnly: true });
  find.type = "submit";
  form.append(input, find);

  const connection = node("div", "shopping-connection");
  connection.hidden = true;
  const connect = button(t("shoppingConnect"), "secondary-button", { symbol: "link", onClick: async () => {
    const missing = missingAccess();
    if (!missing.length) return;
    connect.disabled = true;
    const response = await request("connect", { stores: missing });
    connect.disabled = false;
    if (response?.error) return reportError(response.error);
    await updateAccess();
    if (assistantDraft?.watchId) openAssistantDraft(assistantDraft);
    else if (input.value.trim()) void lookup(input.value.trim());
  }});
  connection.append(glyph("shopping", "shopping-store-mark"), node("span", "", t("shoppingConnectHint")), connect);

  const activeProduct = button(t("shoppingTrackOpenPage"), "secondary-button shopping-track-page", { symbol: "plus" });
  activeProduct.hidden = true;
  chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
    const product = shoppingProductLink(tab?.url);
    if (!live || !product) return;
    activeProduct.hidden = false;
    activeProduct.onclick = () => fill(shoppingProductUrl(product));
  }).catch(() => {});

  const result = node("div", "shopping-lookup-results");
  const feedback = node("p", "shopping-lookup-feedback");
  feedback.hidden = true;
  feedback.setAttribute("role", "status");
  const list = node("ul", "shopping-list");
  const empty = node("div", "shopping-empty");
  empty.append(glyph("shopping", "shopping-store-mark"), node("strong", "", t("shoppingEmpty")));
  const watchView = node("div", "shopping-watch-view");
  watchView.append(form, connection, activeProduct, feedback, result, list, empty);
  const historyView = node("section", "shopping-history");
  historyView.id = "shopping-history";
  historyView.hidden = true;
  historyView.setAttribute("aria-label", t("shoppingPurchaseHistory"));
  const historyList = node("ul", "shopping-list");
  const historyEmpty = node("p", "shopping-empty", t("shoppingPurchaseHistoryEmpty"));
  const historyMore = button(t("shoppingPurchaseHistoryMore"), "secondary-button", { onClick: () => {
    historyLimit += 16;
    renderHistory();
  } });
  historyView.append(historyList, historyEmpty, historyMore);
  root.append(watchView, historyView);
  historyButton.setAttribute("aria-controls", historyView.id);
  historyButton.setAttribute("aria-pressed", "false");
  historyButton.onclick = () => showHistory(!historyOpen);

  function thumb(url) {
    const frame = node("span", "shopping-thumb");
    frame.setAttribute("aria-hidden", "true");
    frame.append(glyph("shopping"));
    if (url) {
      const image = node("img");
      image.alt = "";
      image.loading = "lazy";
      image.decoding = "async";
      image.referrerPolicy = "no-referrer";
      image.addEventListener("error", () => image.remove(), { once: true });
      image.src = url;
      frame.append(image);
    }
    return frame;
  }

  function titleOf(text, className) {
    const title = node("strong", className, text);
    title.dir = "auto";
    return title;
  }

  function linkTo(url, label, className = "secondary-button") {
    const link = node("a", className);
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.append(glyph("open-window"), node("span", "", label));
    return link;
  }

  function setFeedback(key) {
    feedback.hidden = !key;
    feedback.textContent = key ? t(key) : "";
  }

  function lookupStores(value, link = shoppingProductLink(value)) {
    const store = link ? storeOf(link) : assistantDraft?.input === value ? assistantDraft.store : undefined;
    return store ? [store] : stores;
  }

  function missingAccess() {
    const watch = assistantDraft?.watchId && watches.find(item => item.id === assistantDraft.watchId);
    const value = input.value.trim();
    const candidates = watch ? [storeOf(watch)] : [...new Set(watches.map(storeOf))];
    if (!watch && (value || !access.size)) return lookupStores(value).filter(store => !access.has(store));
    return candidates.filter(store => !access.has(store));
  }

  function updateConnection() {
    const missing = missingAccess();
    connection.hidden = !missing.length;
    if (missing.length) {
      const label = missing.length === 1 ? t("shoppingConnectStore", { store: storeLabel({ store: missing[0] }) })
        : t("shoppingConnectStores");
      connect.replaceChildren(glyph("link"), node("span", "", label));
    }
    refreshButton.disabled = historyOpen ? !access.has("digikala") : !access.size;
  }

  async function updateAccess() {
    const [stores, notifications] = await Promise.all([
      Promise.all(Object.entries(shoppingPermissions).map(async ([store, permission]) =>
        await chrome.permissions.contains(permission) ? store : null)), chrome.permissions.contains(shoppingNotificationPermission)
    ]);
    if (!live) return;
    access = new Set(stores.filter(Boolean));
    updateConnection();
    notifyButton.hidden = notifications || !access.size || historyOpen;
    renderWatches();
  }

  async function lookup(value) {
    const version = ++lookupVersion;
    const proposal = assistantDraft?.input === value ? assistantDraft : undefined;
    const link = shoppingProductLink(value);
    const candidates = lookupStores(value, link);
    const store = candidates.length === 1 ? candidates[0] : undefined;
    updateConnection();
    const connected = candidates.some(candidate => access.has(candidate));
    result.replaceChildren();
    if (!connected) {
      setFeedback("shoppingConnect");
      connect.focus();
      if (!link) return;
    }
    setFeedback("shoppingLoading");
    find.disabled = true;
    form.setAttribute("aria-busy", "true");
    const response = await request("lookup", { input: value, store });
    if (!live || version !== lookupVersion) return;
    find.disabled = false;
    form.removeAttribute("aria-busy");
    setFeedback(response?.error);
    const legacy = link && watches.filter(watch => storeOf(watch) === store && watch.productId === link.productId
      && watch.variantId === link.variantId && watch.title === shoppingProductCode(link.productId, store));
    const existing = legacy?.length === 1 ? legacy[0] : undefined;
    if (response?.product) {
      if (proposal) await reviewDraft(proposal, undefined, response.product);
      else editWatch(existing, response.product, response.variantId);
      return;
    }
    if (response?.error) {
      if (link && response.error !== "shoppingProductMissing") {
        const draft = { id: link.productId, store, title: link.title || shoppingProductCode(link.productId, store), fromLink: true };
        result.append(button(t("shoppingSaveLink"), "secondary-button", {
          symbol: "plus", onClick: () => proposal ? reviewDraft(proposal, undefined, draft) : editWatch(existing, draft, link.variantId)
        }), linkTo(shoppingProductUrl(link), t("shoppingOpenProduct")));
      }
      return;
    }
    const products = response?.products ?? [];
    const failures = response?.failures ?? [];
    if (!products.length && !failures.length) setFeedback("shoppingNoResults");
    for (const product of products) {
      const choice = node("button", "shopping-result");
      choice.type = "button";
      choice.dataset.store = storeOf(product);
      const copy = node("span", "shopping-result-copy");
      const detail = node("span", "shopping-result-meta");
      detail.append(node("span", "shopping-store-label", storeLabel(product)));
      if (product.price !== null) detail.append(price(product.price));
      copy.append(titleOf(product.title, "shopping-product-title"), detail);
      choice.append(thumb(product.image), copy, glyph("plus"));
      choice.addEventListener("click", () => proposal ? reviewDraft(proposal, undefined, product) : editWatch(undefined, product));
      result.append(choice);
    }
    for (const failure of failures) {
      result.append(linkTo(shoppingSearchUrl(value, failure.store),
        t("shoppingStoreSearchUnavailable", { store: storeLabel(failure) }), "shopping-search-fallback"));
    }
  }

  function fill(value) {
    input.value = value;
    if (assistantDraft?.input !== value) assistantDraft = undefined;
    clearLookup();
    updateConnection();
    if (lookupStores(value).some(store => access.has(store))) {
      void lookup(value);
      return;
    }
    updateAccess().then(() => {
      if (!live || input.value !== value) return;
      void lookup(value);
    }).catch(() => {});
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    if (input.value.trim()) void lookup(input.value.trim());
  });
  function clearLookup() {
    lookupVersion++;
    result.replaceChildren();
    find.disabled = false;
    form.removeAttribute("aria-busy");
    setFeedback();
  }
  input.addEventListener("input", () => {
    if (input.value.trim() !== assistantDraft?.input) assistantDraft = undefined;
    clearLookup();
    updateConnection();
  });
  refreshButton.onclick = async () => {
    refreshButton.disabled = true;
    refreshButton.dataset.busy = "true";
    const response = await request(historyOpen ? "refresh-orders" : "refresh");
    delete refreshButton.dataset.busy;
    updateConnection();
    if (response?.error) reportError(response.error);
  };
  notifyButton.onclick = async () => {
    notifyButton.disabled = true;
    const response = await request("notify");
    notifyButton.disabled = false;
    if (response?.error) reportError(response.error);
    else await updateAccess();
  };

  const readAmount = input => parseShoppingNumber(input.value, group) * 10;

  function numberField(parent, label, value, grouped = true) {
    const field = node("label", "field");
    const control = node("input");
    control.inputMode = "numeric";
    control.maxLength = 24;
    control.dir = "auto";
    control.value = value == null ? "" : (grouped ? amounts : numbers).format(value);
    control.placeholder = t("shoppingOptional");
    field.append(node("span", "", label), control);
    parent.append(field);
    if (grouped) {
      function format(inputType) {
        const previous = control.value;
        const digits = shoppingNumberDigits(previous, group);
        if (!digits) { control.value = ""; return; }
        if (!/^\d+$/u.test(digits)) return;
        const formatted = amounts.format(BigInt(digits));
        if (formatted === previous) return;
        let right = shoppingNumberDigits(previous.slice(control.selectionStart ?? previous.length), group).length;
        let caret = formatted.length;
        while (caret > 0 && right > 0) {
          caret -= 1;
          if (/\p{Nd}/u.test(formatted[caret])) right -= 1;
        }
        if (inputType === "deleteContentBackward" && formatted.slice(0, caret).endsWith(group)) caret -= group.length;
        control.value = formatted;
        control.setSelectionRange(caret, caret);
      }
      control.addEventListener("input", event => { if (!event.isComposing) format(event.inputType); });
      control.addEventListener("compositionend", () => format());
    }
    return control;
  }

  async function reviewDraft(proposal, watch, product) {
    if (!live || editor.open) return;
    const version = lookupVersion;
    const needsOffer = hasAssistantOfferSelection(proposal.selection);
    if (needsOffer && !Array.isArray(product?.offers)) {
      const target = watch ?? { productId: product.id, store: product.store };
      const response = await request("lookup", { store: target.store, input: shoppingProductUrl(target) });
      if (!live || version !== lookupVersion || editor.open) return;
      if (!response?.product) {
        if (response?.error === "shoppingConnect") {
          assistantDraft = proposal;
          updateConnection();
          connect.focus();
        }
        reportError(response?.error ?? "shoppingUnavailable");
        return;
      }
      product = response.product;
    }
    const original = watch ? watches.find(item => item.id === watch.id) : undefined;
    if (watch && !original) return reportError("shoppingRuleMissing");
    const base = original ?? {
      variantId: proposal.product?.variantId ?? null, allSellers: !proposal.product?.variantId
    };
    const rule = assistantWatchRule(product, base, proposal.changes, proposal.selection, locale);
    assistantDraft = undefined;
    editWatch(original, product, undefined, !rule, {
      ...proposal, rule: rule ?? { ...base, ...proposal.changes }, chooseOffer: !rule
    });
  }

  function editWatch(watch, product, variantId, focusSeller = false, proposal) {
    if (editor.open) return;
    const draft = proposal?.rule ?? watch;
    const selected = draft?.variantId ?? variantId;
    const productId = watch?.productId ?? product.id;
    const store = watch?.store ?? product?.store;
    const sample = watch && observations[watch.id];
    const currentQuote = sample && sample.rule === shoppingWatchKey(watch) ? sample.quote : null;
    const liveQuote = currentQuote && !sample.error && Date.now() - sample.checkedAt <= 3 * shoppingPollMinutes * 60_000 ? currentQuote : null;
    let title = product?.title ?? currentQuote?.title ?? watch?.title;
    let image = product?.image ?? currentQuote?.image ?? watch?.image;
    const pickers = [];
    let offerReviewed = !proposal?.chooseOffer;
    let action;
    let invoiceOffer;
    const changed = () => action?.invalidateConsent?.();
    const fields = openEditor(t(watch ? "shoppingEdit" : "shoppingNew"), t("save"), async () => {
      const limit = cap.value.trim() ? readAmount(cap) : null;
      const discount = percent.value.trim() ? parseShoppingNumber(percent.value) : null;
      const count = readQuantity();
      const startAt = starts.read();
      const endAt = ends.read();
      if (!offerReviewed) {
        picker.focus();
        reportError("assistantShoppingOfferChoice");
        return false;
      }
      if (!count) {
        quantity.focus();
        reportError("shoppingInvalidQuantity");
        return false;
      }
      if ((limit !== null && !digikalaPrice(limit)) || (discount !== null && (!Number.isInteger(discount) || discount < 1 || discount > 99))) {
        reportError("shoppingInvalidThreshold");
        return false;
      }
      if (Number.isNaN(startAt) || Number.isNaN(endAt) || (startAt !== null && endAt !== null && endAt <= startAt)) {
        schedule.open = true;
        reportError("shoppingInvalidSchedule");
        return false;
      }
      const checkout = action.read();
      if (checkout.error) {
        action.root.open = true;
        reportError(checkout.error);
        return false;
      }
      if (checkout.payload.confirm && isShoppingCreditMode(checkout.payload.mode)) await requestCreditAccess();
      const saved = await mutate("shopping-save", {
        id: watch?.id, store, productId, title, image, ...picker.selection(), quantity: count, priceLimit: limit, discount, startAt, endAt,
        ...(proposal && { expectedOwner: proposal.owner }),
        ...(proposal && watch && { expectedRule: shoppingWatchKey(watch) }),
        ...(pauseWatch && { paused: pauseWatch.checked }),
        purchase: checkout.payload
      }, reportError, proposal && (next => proposal.onSaved?.(watch?.id ?? next.shopping?.[0]?.id)));
      if (saved) {
        if (proposal) assistantDraft = undefined;
        if (!watch) {
          input.value = "";
          result.replaceChildren();
          setFeedback();
        }
        showToast(t("shoppingSaved"));
      }
      return saved;
    });
    const heading = node("div", "shopping-editor-product");
    const offerCopy = node("div", "shopping-result-copy");
    const preview = node("div", "shopping-offer-preview");
    const headingName = titleOf(title, "shopping-product-title");
    offerCopy.append(headingName, node("span", "shopping-store-label", storeLabel({ store })), preview);
    heading.append(thumb(image), offerCopy);
    const thresholds = node("div", "shopping-field-row shopping-thresholds");
    const cap = numberField(thresholds, t("shoppingCeiling"), draft?.priceLimit ? draft.priceLimit / 10 : null);
    const percent = numberField(thresholds, t("shoppingDiscount"), draft?.discount, false);
    const quantity = numberField(thresholds, t("shoppingQuantity"), draft?.quantity ?? 1, false);
    quantity.placeholder = numbers.format(1);
    const readQuantity = () => shoppingQuantity(parseShoppingNumber(quantity.value));
    let customCap = Boolean(proposal) || watch?.priceLimit != null;
    cap.addEventListener("input", () => { customCap = true; changed(); });
    percent.addEventListener("input", changed);
    const picker = createShoppingSellerPicker({ node, t, locale, watch: draft, variantId: selected, product, readQuantity,
      onEdit() { offerReviewed = true; changed(); },
      onChange(offer, catalogReady) {
        const observed = (offer ? liveQuote?.variantId === offer.id : !catalogReady) ? liveQuote : null;
        const value = offer?.price ?? (offer?.available === false ? null : observed?.price);
        invoiceOffer = { productId, variantId: offer?.id ?? observed?.variantId,
          sellerId: offer?.sellerId ?? observed?.sellerId, price: value, quantity: readQuantity() };
        action?.updateOffer(invoiceOffer);
        if (!customCap) cap.value = value ? amounts.format(Math.ceil(value / 10)) : "";
        const labels = [];
        const model = offer?.optionLabel || offer?.label || observed?.optionLabel || observed?.variantLabel;
        const seller = offer?.sellerName || observed?.sellerName;
        if (model) labels.push(node("bdi", "", model));
        if (seller) labels.push(node("bdi", "", seller));
        if (value) labels.push(price(value));
        if (offer?.available === false) labels.push(node("span", "", t("shoppingOutOfStock")));
        else if (offer && !offerFitsQuantity(offer, readQuantity() ?? 1)) labels.push(node("span", "", t("shoppingWaitingQuantity")));
        preview.replaceChildren(...labels);
      }
    });
    quantity.addEventListener("input", () => { picker.refresh(); changed(); });
    const ruleHint = node("small", "shopping-field-hint", t("shoppingRuleHint"));
    ruleHint.id = "shopping-rule-hint";
    cap.setAttribute("aria-describedby", ruleHint.id);
    percent.setAttribute("aria-describedby", ruleHint.id);

    const schedule = node("details", "snippet-advanced shopping-schedule");
    schedule.open = Boolean(draft?.startAt || draft?.endAt);
    const dates = node("div", "snippet-advanced-fields");
    schedule.append(node("summary", "", t("shoppingSchedule")), dates);

    const clockText = date => [date.getHours(), date.getMinutes()].map(unit => String(unit).padStart(2, "0")).join(":");
    let customEnd = draft?.endAt != null;
    function suggestEnd() {
      if (customEnd) return;
      const value = starts.read();
      ends.set(starts.time.value && Number.isFinite(value) ? new Date(value + 60 * 60_000) : null);
    }

    function dateTime(label, timestamp, isStart, onEdit) {
      const instant = timestamp ? new Date(timestamp) : undefined;
      const row = node("div", "shopping-field-row shopping-datetime");
      let dateSelected = Boolean(instant);
      const calendar = createDatePicker({
        dateLocale, firstDay, label: t(label), t, icon, value: instant ? localTaskDay(0, instant) : isStart ? localTaskDay() : "",
        onChange() { dateSelected = Boolean(calendar.value); onEdit(); changed(); },
        onOpen(panel) { for (const other of pickers) if (other.panel !== panel) other.close(); }
      });
      pickers.push(calendar);
      const time = createTimePicker({ locale, label: t("todoTime"), t, value: instant ? clockText(instant) : "" });
      time.element.addEventListener("input", () => { onEdit(); changed(); });
      const timeWrapper = node("div", "field");
      timeWrapper.append(node("span", "", t("todoTime")), time.element);
      row.append(calendar.field, timeWrapper, calendar.panel);
      dates.append(row);
      return {
        time,
        read() {
          if (!time.value && !dateSelected) return null;
          return taskTimestamp(calendar.value, time.value || (isStart ? "00:00" : "23:59")) ?? NaN;
        },
        set(date) {
          dateSelected = Boolean(date);
          calendar.setValue(date ? localTaskDay(0, date) : "");
          time.value = date ? clockText(date) : "";
        }
      };
    }
    const starts = dateTime("shoppingStarts", draft?.startAt, true, suggestEnd);
    const ends = dateTime("shoppingEnds", draft?.endAt, false, () => { customEnd = true; });
    action = purchaseEditor({ node, button, t, numberField, priceText, readAmount, request, store }, purchases, purchases.jobs[watch?.id],
      proposal?.purchase);
    action.updateOffer(invoiceOffer);
    fields.append(heading);
    if (proposal?.chooseOffer) {
      const requested = [proposal.selection.option, proposal.selection.seller,
        proposal.selection.exclude.length ? t("assistantShoppingExcluded", { sellers: proposal.selection.exclude.join("، ") }) : ""
      ].filter(Boolean);
      fields.append(node("small", "shopping-field-hint", [t("assistantShoppingOfferChoice"), ...requested].join(" · ")));
    }
    fields.append(picker.root, thresholds, ruleHint);
    let pauseWatch;
    if (proposal && Object.hasOwn(proposal.changes, "paused")) {
      const row = node("label", "shopping-assistant-pause");
      pauseWatch = node("input");
      pauseWatch.type = "checkbox";
      pauseWatch.checked = draft.paused;
      row.append(pauseWatch, node("span", "", t("shoppingPaused")));
      fields.append(row);
    }
    if (store === "snappshop") fields.append(node("small", "shopping-field-hint", t("shoppingSnappCatalogArea")));
    fields.append(schedule, action.root);
    editor.showModal();
    if (focusSeller) picker.focus();
    else cap.focus();
    if (access.has(store ?? "digikala") && !product?.offers && !product?.fromLink) request("lookup", {
      store, input: shoppingProductUrl({ productId, store, variantId: selected })
    }).then(response => {
      if (editor.open && fields.isConnected && response?.product) {
        title = response.product.title;
        headingName.textContent = title;
        if (response.product.image) {
          image = response.product.image;
          heading.firstElementChild.replaceWith(thumb(image));
        }
        picker.update(response.product);
      }
    });
  }

  function removeWatch(watch, name) {
    if (editor.open) return;
    const fields = openEditor(t("shoppingRemove"), t("remove"), () => mutate("shopping-remove", { id: watch.id }));
    fields.append(node("p", "", t("shoppingRemoveConfirm", { name })));
    editor.showModal();
    editor.querySelector(".dialog-footer .secondary-button").focus();
  }

  async function cart(watch, action) {
    action.disabled = true;
    action.dataset.busy = "true";
    const response = await request("cart", { id: watch.id });
    action.disabled = false;
    delete action.dataset.busy;
    if (response?.error) reportError(response.error);
    else if (!response?.clicked) showToast(t("shoppingCartOnSite"));
  }

  function addInvoiceQuote(container, quote) {
    if (!quote) return;
    const line = node("small", "shopping-last-invoice", t(quote.subtotal == null ? "shoppingQuoteBreakdown" : "shoppingSnappBreakdown", {
      ...(quote.subtotal != null ? { subtotal: priceText(quote.subtotal) } : {}),
      total: priceText(quote.total), shipping: priceText(quote.shipping)
    }));
    line.title = t("shoppingCheckedAt", { date: dates.format(quote.checkedAt) });
    container.append(line);
  }

  function addOrderTracking(container, tracking) {
    if (!tracking) return;
    let stages = tracking.shipments;
    const states = { cancelled: "shoppingOrderCancelled", canceled: "shoppingOrderCancelled",
      returned: "shoppingOrderReturned", delivered: "shoppingOrderDelivered", completed: "shoppingOrderDelivered" };
    const status = Object.hasOwn(states, tracking.state) ? states[tracking.state] : null;
    if (status && (!stages.length || status === "shoppingOrderCancelled" || status === "shoppingOrderReturned")) {
      stages = [{ title: t(status) }];
    }
    if (!stages.length) return;
    const progress = node("ul", "shopping-order-progress");
    progress.setAttribute("aria-label", t("shoppingOrderTracking"));
    progress.title = t("shoppingCheckedAt", { date: dates.format(tracking.checkedAt) });
    for (const [index, stage] of stages.entries()) {
      const row = node("li");
      const title = node("span", "", stage.title);
      title.dir = "auto";
      if (stages.length > 1) row.append(node("small", "", t("shoppingOrderShipment", { number: numbers.format(index + 1) })));
      row.append(title);
      if (stage.next) row.append(node("small", "", t("shoppingOrderNext", { next: stage.next })));
      progress.append(row);
    }
    container.append(progress);
  }

  function renderWatch(watch, status) {
    const raw = observations[watch.id];
    const liveSample = raw?.rule === shoppingWatchKey(watch) ? raw : null;
    const quote = liveSample?.quote;
    const name = quote?.title ?? watch.title;
    const ready = status === "shoppingReady";
    const job = purchases.jobs[watch.id];
    const purchaseStatus = shoppingPurchaseStatus(watch, job, purchases.policy);
    const target = snappShopReviewTarget(job);
    const badgeKey = ready && target === "account" && purchaseStatus !== "shoppingPurchaseRearm" ? "shoppingSnappSignInRequired" : status;
    const card = node("li", "shopping-card");
    card.id = `shopping-watch-${watch.id}`;
    card.tabIndex = -1;
    card.dataset.state = badgeKey;
    const head = node("div", "shopping-card-heading");
    const labels = node("div", "shopping-card-title");
    const variant = watch.optionLabel || quote?.optionLabel || watch.variantLabel || quote?.variantLabel;
    labels.append(titleOf(name, "shopping-product-title"), node("span", "shopping-store-label", storeLabel(watch)));
    const sellerName = quote?.sellerName || watch.sellerName;
    if (variant) {
      const label = node("span", "shopping-variant-name", variant);
      label.dir = "auto";
      labels.append(label);
    }
    const sellerButton = button(sellerName || t(watch.allSellers ? "shoppingAllowedSellers" : "shoppingChooseSeller"),
      "shopping-card-seller", { symbol: "chevron-down", onClick: () => editWatch(watch, undefined, undefined, true) });
    sellerButton.id = `shopping-seller-${watch.id}`;
    sellerButton.setAttribute("aria-label", sellerName ? `${t("shoppingChooseSeller")} · ${sellerName}` : t("shoppingChooseSeller"));
    labels.append(sellerButton);
    const badge = node("span", "shopping-status", t(badgeKey));
    if (status === "shoppingPurchased") badge.prepend(glyph("check"));
    head.append(thumb(quote?.image ?? watch.image), labels, badge);

    const footer = node("div", "shopping-card-footer");
    const values = node("div", "shopping-card-values");
    if (quote?.price) {
      const last = node("div", "shopping-price-row");
      last.append(price(quote.price));
      if (shoppingReadErrors.has(status) || status === "shoppingConnect") last.append(node("small", "", t("shoppingLastPrice")));
      else if (quote.discount > 0) {
        last.append(node("del", "", priceText(quote.reference)), node("small", "shopping-discount", percentages.format(quote.discount / 100)));
      }
      values.append(last);
    }
    const terms = node("div", "shopping-terms");
    if (watch.priceLimit) terms.append(node("span", "", t("shoppingTarget", { price: priceText(watch.priceLimit) })));
    if (watch.discount) terms.append(node("span", "", t("shoppingTargetDiscount", { discount: percentages.format(watch.discount / 100) })));
    if (watch.quantity > 1) terms.append(node("span", "", t("shoppingQuantityBadge", { count: numbers.format(watch.quantity) })));
    if (watch.startAt && status === "shoppingScheduled") terms.append(node("span", "", dates.format(watch.startAt)));
    if (terms.childElementCount) values.append(terms);
    if (liveSample?.checkedAt) values.append(node("small", "shopping-checked", t("shoppingCheckedAt", { date: dates.format(liveSample.checkedAt) })));

    const actions = node("div", "shopping-card-actions");
    const more = button(t("shoppingActions"), "icon-button", { symbol: "more", iconOnly: true, onClick: () => openMenu(more, action => {
      action("shoppingOpenProduct", "open-window", () => chrome.tabs.create({
        url: shoppingProductUrl({ ...watch, variantId: watch.variantId ?? quote?.variantId })
      }));
      action("shoppingEdit", "edit", () => editWatch(watch));
      action("assistantAsk", "sparkles", () => askAssistant(watch));
      action(watch.paused ? "shoppingResume" : "shoppingPause", watch.paused ? "play" : "pause",
        () => mutate("shopping-pause", { id: watch.id, paused: !watch.paused }));
      action("shoppingRemove", "trash", () => removeWatch(watch, name));
    })});
    more.id = `shopping-more-${watch.id}`;
    more.setAttribute("aria-haspopup", "menu");
    if (ready && !job) {
      const isSnapp = watch.store === "snappshop";
      const add = button(t(isSnapp ? "shoppingOpenProduct" : "shoppingPrepareCart"), "secondary-button shopping-cart", {
        symbol: isSnapp ? "open-window" : "shopping", onClick: () => cart(watch, add)
      });
      add.id = `shopping-cart-${watch.id}`;
      actions.append(add);
    }
    actions.append(more);
    footer.append(values, actions);
    card.append(head, footer);
    if (purchaseStatus) {
      const checkout = node("div", "shopping-checkout-status");
      checkout.dataset.status = job.status;
      const statusText = node("span", "", job.orderId ? t("shoppingPurchaseOrder", { order: job.orderId }) : t(purchaseStatus));
      if (job.status === "running" || job.status === "submitting") checkout.setAttribute("role", "status");
      checkout.append(statusText);
      if (purchaseStatus !== "shoppingPurchaseRearm") addInvoiceQuote(checkout, job.invoiceQuote);
      if (job.status === "paid") addOrderTracking(checkout, job.tracking);
      if (purchaseStatus === "shoppingPurchaseRearm") {
        const edit = button(t("shoppingEdit"), "secondary-button shopping-checkout-link", { symbol: "edit", onClick: () => editWatch(watch) });
        edit.id = `shopping-checkout-${watch.id}`;
        checkout.append(edit);
      } else if (["review", "prepared", "awaiting", "paid", "unknown"].includes(job.status)) {
        const controls = node("div", "shopping-checkout-actions");
        if (ready && canRetryShoppingPurchase(watch, job, purchases)) {
          const retry = button(t("shoppingPurchaseRetry"), "icon-button shopping-checkout-retry", { symbol: "refresh", iconOnly: true, onClick: async () => {
            retry.disabled = true;
            const result = await request("refresh", { id: watch.id });
            retry.disabled = false;
            if (result?.error) reportError(result.error);
          }});
          retry.id = `shopping-checkout-retry-${watch.id}`;
          controls.append(retry);
        }
        if (job.status === "prepared" && isShoppingCreditMode(job.mode) && job.creditApproved !== true && ready) {
          const approve = button(t("shoppingPurchaseApproveCredit"), "secondary-button shopping-checkout-link",
            { symbol: "edit", onClick: () => editWatch(watch) });
          approve.id = `shopping-checkout-approve-${watch.id}`;
          controls.append(approve);
        }
        const payment = purchases.payment;
        if (job.status === "awaiting" && pendingCreditTotal(job, payment)) {
          const confirm = button(t("shoppingPurchaseConfirmOnDigiPay"), "secondary-button shopping-checkout-link",
            { symbol: "check", onClick: async () => {
              confirm.disabled = true;
              if (await requestCreditAccess()) {
                const result = await request("confirm-credit", { id: watch.id, token: payment.token });
                if (result?.error) reportError(result.error);
              } else reportError("shoppingPurchaseDigiPayAccess");
              confirm.disabled = false;
            } });
          confirm.id = `shopping-checkout-confirm-${watch.id}`;
          controls.append(confirm);
        }
        const openLabel = target === "account" ? "shoppingSnappOpenSignIn"
          : target === "product" ? "shoppingOpenProduct"
          : job.status === "awaiting" ? "shoppingPurchaseContinuePayment"
          : job.status === "paid" ? "shoppingOpenOrder"
            : job.status === "unknown" ? "shoppingPurchaseOpenOrders" : "shoppingPurchaseOpenCheckout";
        const open = button(t(openLabel),
          "secondary-button shopping-checkout-link", { symbol: "open-window", onClick: async () => {
            const result = await request("open-checkout", { id: watch.id });
            if (result?.error) reportError(result.error);
          }});
        open.id = `shopping-checkout-${watch.id}`;
        controls.append(open);
        checkout.append(controls);
      }
      card.append(checkout);
    }
    return card;
  }

  function renderWatches() {
    const focus = list.contains(document.activeElement) ? document.activeElement.id : null;
    const rows = watches.map(watch => {
      const status = shoppingWatchStatus(watch, observations[watch.id], purchases.jobs[watch.id]);
      const needsAccess = !access.has(storeOf(watch)) && !["shoppingPaused", "shoppingExpired", "shoppingPurchased"].includes(status);
      return renderWatch(watch, needsAccess ? "shoppingConnect" : status);
    });
    rows.sort((left, right) => Number(right.dataset.state === "shoppingReady") - Number(left.dataset.state === "shoppingReady"));
    list.replaceChildren(...rows);
    empty.hidden = Boolean(rows.length);
    if (focus) document.getElementById(focus)?.focus({ preventScroll: true });
  }

  function ordersByDate() {
    return Object.values(purchases.history).sort((a, b) => b.paidAt - a.paidAt);
  }

  function renderHistory() {
    const focus = historyList.contains(document.activeElement) ? document.activeElement.id : null;
    const orders = ordersByDate();
    historyList.replaceChildren(...orders.slice(0, historyLimit).map(order => {
      const card = node("li", "shopping-card");
      card.id = `shopping-order-${order.orderId}`;
      card.tabIndex = -1;
      card.dataset.state = "shoppingPurchased";
      const head = node("div", "shopping-card-heading");
      const title = node("div", "shopping-card-title");
      title.append(titleOf(order.title, "shopping-product-title"));
      if (order.variant) title.append(node("span", "shopping-variant-name", order.variant));
      const badge = node("span", "shopping-status", t("shoppingPurchased"));
      badge.prepend(glyph("check"));
      head.append(thumb(order.image), title, badge);
      const summary = node("div", "shopping-order-summary");
      const date = dates.format(order.paidAt);
      summary.append(node("span", "", t("shoppingPurchaseOrder", { order: order.orderId })), node("small", "", date));
      addInvoiceQuote(summary, order.invoiceQuote);
      addOrderTracking(summary, order.tracking);
      const open = linkTo(digikalaOrderUrl(order.orderId), t("shoppingOpenOrder"), "secondary-button shopping-checkout-link");
      open.id = `shopping-order-link-${order.orderId}`;
      summary.append(open);
      card.append(head, summary);
      return card;
    }));
    historyEmpty.hidden = orders.length > 0;
    historyMore.hidden = orders.length <= historyLimit;
    if (focus) document.getElementById(focus)?.focus({ preventScroll: true });
  }

  function showHistory(open) {
    historyOpen = open;
    watchView.hidden = open;
    historyView.hidden = !open;
    updateConnection();
    purchaseSettings.hidden = open;
    if (open) notifyButton.hidden = true;
    else void updateAccess().catch(() => {});
    heading.textContent = t(open ? "shoppingPurchaseHistory" : "shopping");
    const label = t(open ? "shoppingBackToWatchlist" : "shoppingPurchaseHistory");
    historyButton.title = label;
    historyButton.setAttribute("aria-label", label);
    historyButton.setAttribute("aria-pressed", String(open));
    historyButton.replaceChildren(glyph(open ? "chevron-left" : "history"));
    refreshButton.title = t(open ? "shoppingRefreshOrders" : "shoppingRefresh");
    refreshButton.setAttribute("aria-label", refreshButton.title);
    if (open) renderHistory();
    root.parentElement.scrollTop = 0;
  }

  const refreshPermissions = () => { void updateAccess().catch(() => {}); };
  chrome.permissions.onAdded?.addListener(refreshPermissions);
  chrome.permissions.onRemoved?.addListener(refreshPermissions);
  renderWatches();
  refreshPermissions();
  stamp = setInterval(renderWatches, shoppingPollMinutes * 60_000 / 4);
  return {
    fill,
    openAssistantDraft,
    openSettings() { openPurchaseSettings({ ...options, numberField, readAmount }, purchases); },
    focusWatch(id) {
      if (historyOpen) showHistory(false);
      const card = document.getElementById(`shopping-watch-${id}`);
      card?.scrollIntoView({ block: "nearest" });
      card?.focus({ preventScroll: true });
    },
    focusOrder(id) {
      const index = ordersByDate().findIndex(order => order.orderId === id);
      if (index < 0) return;
      historyLimit = Math.max(historyLimit, index + 1);
      showHistory(true);
      const card = document.getElementById(`shopping-order-${id}`);
      card?.scrollIntoView({ block: "nearest" });
      card?.focus({ preventScroll: true });
    },
    update(next) {
      ({ watches, observations, purchases } = next);
      updateConnection();
      if (historyOpen) renderHistory();
      else renderWatches();
    },
    dispose() {
      live = false;
      clearInterval(stamp);
      chrome.permissions.onAdded?.removeListener(refreshPermissions);
      chrome.permissions.onRemoved?.removeListener(refreshPermissions);
    }
  };

  function openAssistantDraft(proposal) {
    if (historyOpen) showHistory(false);
    if (purchases.owner && proposal.owner !== purchases.owner) return reportError("assistantShoppingChanged");
    if (proposal.watchId) {
      const watch = watches.find(item => item.id === proposal.watchId);
      if (!watch) return reportError("shoppingRuleMissing");
      void reviewDraft(proposal, watch);
      return;
    }
    const value = proposal.product ? shoppingProductUrl(proposal.product) : proposal.query;
    if (!value) return reportError("shoppingInvalidLink");
    assistantDraft = { ...proposal, input: value };
    fill(value);
  }
}
