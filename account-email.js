import { easeEmailAccountMessage } from "./ease-api.js";
import { accountStorageKey, emailChallengeKey, emailReauthKey } from "./workspace-accounts.js";

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text) element.textContent = text;
  return element;
}

function codeDigits(text) {
  return text.replace(/[۰-۹]/gu, digit => String(digit.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/gu, digit => String(digit.charCodeAt(0) - 0x0660)).replace(/[^0-9]/gu, "").slice(0, 6);
}

export function renderEmailAccount(parent, { t, locale, reportError }) {
  const wrap = node("section", "account-card account-email");
  wrap.id = "ease-account";
  const details = node("div", "account-details");
  const issue = node("p", "account-error account-error-message");
  issue.setAttribute("role", "alert");
  issue.id = "ease-email-error";
  issue.hidden = true;
  wrap.append(node("h3", "", t("account")), details, issue);
  parent.append(wrap);

  const formatSeconds = new Intl.NumberFormat(locale);
  let busyAction, rejectedChallenge, refreshVersion = 0, visibleState, expiryTimer, waitingUntil = 0;
  let emailDraft;
  let updateControls = () => {};

  function showIssue(code) {
    issue.textContent = code ? t(code) : "";
    issue.hidden = !code;
  }

  async function run(action, values = {}) {
    if (busyAction) return;
    busyAction = action;
    if (action === "sign-out") emailDraft = undefined;
    details.setAttribute("aria-busy", "true");
    showIssue(null);
    updateControls();
    try {
      const result = await chrome.runtime.sendMessage({ type: easeEmailAccountMessage, action, ...values });
      if (!result?.ok) {
        waitingUntil = result?.retryAt ?? waitingUntil;
        showIssue(result?.code ?? "accountFailed");
        if (["emailAuthCodeExpired", "emailAuthConflict"].includes(result?.code)) rejectedChallenge = values.challengeId;
        if (result?.code === "emailAuthCodeInvalid") details.querySelector("input")?.select();
        return;
      }
      waitingUntil = 0;
      await refresh();
      if (action !== "sign-out") details.querySelector("input")?.focus();
    } catch {
      showIssue("accountFailed");
    } finally {
      busyAction = undefined;
      details.removeAttribute("aria-busy");
      updateControls();
    }
  }

  function action(label, onClick) {
    const button = node("button", "secondary-button", t(label));
    button.type = "button";
    button.addEventListener("click", onClick);
    return button;
  }

  function renderForm(profile, challenge) {
    const verify = Boolean(challenge);
    const form = node("form", "account-email-form");
    const hint = node("p", "", verify ? t("emailAuthSent", { email: `\u2068${challenge.email}\u2069` })
      : t(profile ? "emailAuthExisting" : "accountGuest"));
    const input = node("input", verify ? "account-email-code" : "");
    input.id = verify ? "ease-email-code" : "ease-email-address";
    input.type = verify ? "text" : "email";
    input.name = verify ? "code" : "email";
    input.inputMode = verify ? "numeric" : "email";
    input.autocomplete = verify ? "one-time-code" : "email";
    input.spellcheck = false;
    input.dir = "ltr";
    input.required = true;
    input.setAttribute("aria-describedby", "ease-email-error");
    if (!verify) {
      input.maxLength = 254;
      input.value = emailDraft ?? profile?.email ?? "";
    }
    const label = node("label", "account-email-field", t(verify ? "emailAuthCode" : "emailAuthAddress"));
    label.append(input);
    const submit = node("button", "primary-button", t(verify ? "emailAuthVerify" : "emailAuthSend"));
    submit.type = "submit";
    const controls = node("div", "account-email-actions");
    const resend = verify && action("emailAuthResend", () => run("send", { email: challenge.email }));
    const change = verify && action("emailAuthChange", () => {
      emailDraft = challenge.email;
      run("reset");
    });
    const signOut = !verify && profile && action("signOut", () => run("sign-out"));
    controls.append(submit);
    if (signOut) controls.append(signOut);
    form.append(hint, label, controls);
    if (verify) {
      const recovery = node("div", "account-email-recovery");
      recovery.append(resend, change);
      form.append(recovery);
    }
    details.append(form);

    updateControls = () => {
      clearTimeout(expiryTimer);
      if (!wrap.isConnected) return;
      const now = Date.now();
      const expiresIn = verify ? challenge.expiresAt - now : 0;
      const wait = Math.ceil((Math.max(challenge?.retryAt ?? 0, waitingUntil) - now) / 1_000);
      const seconds = formatSeconds.format(Math.max(0, wait));
      const waiting = t("emailAuthResendWait", { seconds });
      input.readOnly = Boolean(busyAction);
      submit.disabled = Boolean(busyAction) || (verify
        ? input.value.length !== 6 || expiresIn <= 0 || challenge.id === rejectedChallenge : wait > 0);
      submit.textContent = t(verify ? (busyAction === "verify" ? "emailAuthVerifying" : "emailAuthVerify")
        : (busyAction === "send" ? "emailAuthSending" : "emailAuthSend"));
      if (signOut) signOut.disabled = Boolean(busyAction);
      if (verify) {
        change.disabled = Boolean(busyAction);
        resend.disabled = Boolean(busyAction) || wait > 0;
        resend.textContent = busyAction === "send" ? t("emailAuthSending") : wait > 0 ? waiting : t("emailAuthResend");
        if (expiresIn <= 0 && issue.hidden) showIssue("emailAuthCodeExpired");
      } else if (wait > 0 && !busyAction) {
        submit.textContent = waiting;
      }
      if (wait > 0 || expiresIn > 0) expiryTimer = setTimeout(updateControls, wait > 0 ? 1_000 : expiresIn);
    };
    input.addEventListener("input", () => {
      const normalized = verify ? codeDigits(input.value) : input.value;
      if (input.value !== normalized) input.value = normalized;
      if (!verify) waitingUntil = 0;
      if (!verify || challenge.id !== rejectedChallenge) showIssue(null);
      updateControls();
    });
    form.addEventListener("submit", event => {
      event.preventDefault();
      if (submit.disabled) return;
      if (verify) run("verify", { challengeId: challenge.id, code: input.value });
      else run("send", { email: input.value });
    });
  }

  async function refresh() {
    const version = ++refreshVersion;
    const [local, session] = await Promise.all([
      chrome.storage.local.get([accountStorageKey, emailReauthKey]), chrome.storage.session.get(emailChallengeKey)
    ]);
    if (!wrap.isConnected || version !== refreshVersion) return;
    const profile = local[accountStorageKey];
    const signedIn = profile?.auth === "email" && profile.sessionId && local[emailReauthKey] !== profile.sessionId;
    const challenge = session[emailChallengeKey];
    const next = signedIn ? `signed:${profile.sessionId}` : `form:${challenge?.id ?? profile?.email ?? ""}`;
    if (visibleState === next) return;
    visibleState = next;
    clearTimeout(expiryTimer);
    wrap.classList.toggle("account-email-verified", Boolean(signedIn));
    showIssue(null);
    details.replaceChildren();
    if (signedIn) {
      const address = node("strong", "account-email-address", profile.email);
      address.dir = "ltr";
      const signOut = action("signOut", () => run("sign-out"));
      details.append(address, signOut);
      updateControls = () => { signOut.disabled = Boolean(busyAction); };
    } else {
      renderForm(profile, challenge);
    }
    updateControls();
  }

  refresh().catch(() => reportError("accountFailed"));
  return refresh;
}
