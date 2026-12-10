import { getSilentGoogleProfileToken, googleCalendarStorageKey } from "./providers.js";
import {
  accountStorageKey, activateWorkspaceAccount, emailChallengeKey, emailReauthKey, emailSessionStore, getWorkspaceAccount
} from "./workspace-accounts.js";
import { storageKey } from "./workspace-data.js";
import { validateWorkspaceSyncEnvelope } from "./workspace-sync-crypto.js";
import { assistantLimits } from "./home-store.js";

export const easeTranslationMessage = "ease-translate-online";
export const assistantPort = "ease-assistant";
export const assistantHistoryMessage = "ease-assistant-history-change";
export const easeEmailAccountMessage = "ease-email-account";
export const maxOnlineTranslationLength = 4_000;
export const onlineTranslationErrorCodes = Object.freeze([
  "translatorOnlineSignIn", "translatorOnlineUnavailable", "translatorOnlineLimit", "translatorOnlineBusy",
  "translatorOnlineGoogleConnection", "translatorOnlineGoogleVerification", "translatorOnlineConnection", "translatorOnlineProvider",
  "translatorOnlineTimeout", "translatorTooLong", "translatorFailed", "aiBudgetReached"
]);

const baseUrl = "https://static.115.164.76.144.clients.your-server.de";
const engines = new Set(["economy", "standard", "premium"]);
const errorCodes = new Set(onlineTranslationErrorCodes);
const translationTimeout = 50_000;
const syncErrorCodes = new Set(["syncUnavailable", "syncSignInRequired", "syncConflict", "syncTooLarge", "syncInvalidData"]);
const languageCode = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/u;
const maxUsageLength = 360;
const maxExampleLength = 280;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu;
const sessionFormat = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u;
const refreshFormat = /^[A-Za-z0-9_-]{43}$/u;
const sessionStorageKey = "easeApiSession";
const maxResultLength = maxOnlineTranslationLength * 12;

let cachedSession;
let pendingSession;
let pendingSessionStorage = Promise.resolve();
let rejectedSessionToken;
let accountVersion = 0;
let watchingAccount = false;
const activeRequests = new Map();
const activeSyncRequests = new Set();
const activeAssistantRequests = new Set();
const assistantErrors = {
  busy: "assistantBusy", limit: "assistantLimit", budget: "aiBudgetReached", unavailable: "assistantUnavailable", interrupted: "assistantInterrupted"
};

class EaseTranslationError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function safeErrorCode(error) {
  return errorCodes.has(error?.code) ? error.code : "translatorFailed";
}

function useSessionStorage(operation) {
  // The API can still be used if storage fails. Serialize access so a stale
  // response cannot erase a session that was just refreshed.
  pendingSessionStorage = pendingSessionStorage.then(() => operation(chrome.storage.session)).catch(() => undefined);
  return pendingSessionStorage;
}

export function registerEaseSessionHandlers() {
  if (watchingAccount) return;
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !Object.hasOwn(changes, accountStorageKey)) return;
    accountVersion++;
    cachedSession = undefined;
    pendingSession = undefined;
    useSessionStorage((storage) => storage.remove(sessionStorageKey));
    for (const request of activeRequests.values()) {
      request.abort(new EaseTranslationError("translatorOnlineSignIn"));
    }
    for (const request of activeSyncRequests) request.abort(new EaseTranslationError("syncSignInRequired"));
    for (const request of activeAssistantRequests) request.abort(new EaseTranslationError("assistantSignIn"));
  });
  watchingAccount = true;
}

function validateInput(text, source, target, engine) {
  if (typeof text !== "string" || !text.trim()) throw new EaseTranslationError("translatorFailed");
  if (text.length > maxOnlineTranslationLength * 2 || Array.from(text).length > maxOnlineTranslationLength) {
    throw new EaseTranslationError("translatorTooLong");
  }
  if (!engines.has(engine) || typeof target !== "string" || !languageCode.test(target)
    || typeof source !== "string" || (source !== "auto" && !languageCode.test(source))) {
    throw new EaseTranslationError("translatorFailed");
  }
}

async function accountSnapshot() {
  const version = accountVersion;
  const { [accountStorageKey]: account, [emailReauthKey]: reauth } = await chrome.storage.local.get([accountStorageKey, emailReauthKey]);
  if (version !== accountVersion || typeof account?.id !== "string" || !account.id
    || typeof account.email !== "string" || !account.email
    || (account.auth === "email" && (!account.sessionId || account.sessionId === reauth))) {
    throw new EaseTranslationError("translatorOnlineSignIn");
  }
  return { id: account.id, email: account.email, version, sessionId: account.sessionId };
}

function matchesAccount(first, second) {
  return first?.version === second.version && first.id === second.id && first.email === second.email
    && first.sessionId === second.sessionId;
}

async function requireAccount(expected) {
  if (!matchesAccount(await accountSnapshot(), expected)) throw new EaseTranslationError("translatorOnlineSignIn");
}

async function apiRequest(path, { method, body, token, signal, milliseconds = 27_000, consume }) {
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(milliseconds);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const headers = { Accept: consume ? "application/x-ndjson" : "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  // A long translation can outlast Chrome's worker idle timer. Limit activity to this request.
  const keepAlive = milliseconds > 30_000
    ? setInterval(() => chrome.runtime.getPlatformInfo().catch(() => {}), 25_000)
    : undefined;
  try {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      headers,
      body: JSON.stringify(body),
      signal: requestSignal
    });
    requestSignal.throwIfAborted();
    let data = null;
    if (response.status === 401) {
      response.body?.cancel().catch(() => {});
    } else if (consume && response.ok) {
      data = await consume(response, requestSignal);
      requestSignal.throwIfAborted();
    } else {
      data = await response.json().catch((error) => {
        if (error instanceof SyntaxError) return null;
        throw error;
      });
      requestSignal.throwIfAborted();
    }
    return { ok: response.ok, status: response.status, data, retryAfter: Number(response.headers.get("Retry-After")) };
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof EaseTranslationError) throw error;
    throw new EaseTranslationError(timeout.aborted ? "translatorOnlineTimeout" : "translatorOnlineConnection");
  } finally {
    if (keepAlive !== undefined) clearInterval(keepAlive);
  }
}

function apiPost(path, body, options) {
  return apiRequest(path, { ...options, method: "POST", body });
}

function supportedLanguage(value) {
  if (typeof value !== "string" || !languageCode.test(value)) return undefined;
  try {
    const [language] = Intl.getCanonicalLocales(value);
    if (languageCode.test(language) && !["und", "mul", "zxx"].includes(language.split("-")[0])) return language;
  } catch {
    // Ignore malformed optional language metadata.
  }
  return undefined;
}

function learningText(value, limit, { allowEmpty = false } = {}) {
  if (typeof value !== "string" || value.length > limit * 2 || !value.isWellFormed()
    || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(value)) return undefined;
  const trimmed = value.trim();
  if ((!trimmed && !allowEmpty) || Array.from(trimmed).length > limit) return undefined;
  return trimmed;
}

function readLearning(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const usage = learningText(value.usage, maxUsageLength);
  const example = learningText(value.example, maxExampleLength);
  const exampleTranslation = learningText(value.example_translation, maxExampleLength, { allowEmpty: true });
  const exampleLanguage = supportedLanguage(value.example_language);
  const sourceLanguage = supportedLanguage(value.source_language);
  const learning = {};
  if (usage !== undefined) learning.usage = usage;
  if (example !== undefined) learning.example = example;
  if (exampleTranslation !== undefined) learning.exampleTranslation = exampleTranslation;
  if (exampleLanguage !== undefined) learning.exampleLanguage = exampleLanguage;
  if (sourceLanguage !== undefined) learning.sourceLanguage = sourceLanguage;
  return Object.keys(learning).length ? learning : undefined;
}

function sessionExpiration(data, email) {
  if (data?.token_type !== "bearer" || typeof data.access_token !== "string"
    || data.access_token.length > 8192 || !sessionFormat.test(data.access_token)
    || !Number.isInteger(data.expires_in) || data.expires_in <= 30 || data.expires_in > 7_200
    || typeof data.user?.id !== "string" || !uuid.test(data.user.id) || data.user.email !== email) {
    throw new EaseTranslationError("translatorOnlineUnavailable");
  }
  let claims;
  try {
    const payload = data.access_token.split(".")[1].replaceAll("-", "+").replaceAll("_", "/");
    claims = JSON.parse(atob(payload));
  } catch {
    throw new EaseTranslationError("translatorOnlineUnavailable");
  }
  // Check the server's response fields agree. The backend verifies the actual JWT signature.
  const now = Date.now();
  if (claims?.iss !== "ease-api" || claims.aud !== "ease-extension" || claims.sub !== data.user.id || claims.sid !== data.session_id
    || !Number.isSafeInteger(claims.exp) || claims.exp <= now / 1_000 + 30) {
    throw new EaseTranslationError("translatorOnlineUnavailable");
  }
  return Math.min(claims.exp * 1_000, now + data.expires_in * 1_000) - 30_000;
}

async function emailClientDetails() {
  const { [storageKey]: workspace } = await chrome.storage.local.get(storageKey);
  return { locale: supportedLanguage(workspace?.locale) ?? "en", extension_version: chrome.runtime.getManifest().version };
}

async function establishEmailSession(account) {
  const secret = await emailSessionStore("readonly", store => store.get(account.sessionId));
  await requireAccount(account);
  const response = typeof secret === "string" && refreshFormat.test(secret)
    ? await apiPost("/v1/auth/email/refresh", { ...await emailClientDetails(), refresh_token: secret }, { milliseconds: 12_000 })
    : { status: 401 };
  await requireAccount(account);
  if (response.status === 401) {
    await chrome.storage.local.set({ [emailReauthKey]: account.sessionId });
    throw new EaseTranslationError("translatorOnlineSignIn");
  }
  const { data } = response;
  if (!response.ok || data?.session_id !== account.sessionId || data.user?.workspace_id !== account.id) {
    throw new EaseTranslationError("translatorOnlineUnavailable");
  }
  return { account, token: data.access_token, expiresAt: sessionExpiration(data, account.email) };
}

async function establishSession(account) {
  if (account.sessionId) return establishEmailSession(account);
  let google;
  try {
    google = await getSilentGoogleProfileToken(account.id);
  } catch (error) {
    const googleConnectionFailed = error?.code === "googleRequestFailed" || error?.code === "googleOAuthUnavailable";
    throw new EaseTranslationError(googleConnectionFailed ? "translatorOnlineGoogleConnection" : "translatorOnlineSignIn");
  }
  await requireAccount(account);

  const response = await apiPost("/v1/auth/google", { access_token: google.token }, { milliseconds: 22_000 });
  if (response.status === 401) throw new EaseTranslationError("translatorOnlineSignIn");
  if (response.status === 503 && response.data?.detail === "google_unavailable") {
    throw new EaseTranslationError("translatorOnlineGoogleVerification");
  }
  if (!response.ok) throw new EaseTranslationError("translatorOnlineUnavailable");
  const { data } = response;
  const expiresAt = sessionExpiration(data, google.email);
  await requireAccount(account);
  return { account, token: data.access_token, expiresAt };
}

async function restoreSession(account) {
  const result = await useSessionStorage((storage) => storage.get(sessionStorageKey));
  const saved = result?.[sessionStorageKey];
  if (saved?.accountId !== account.id || saved.email !== account.email || saved.sessionId !== account.sessionId
    || !Number.isSafeInteger(saved.expiresAt) || saved.expiresAt <= Date.now()
    || typeof saved.token !== "string" || saved.token.length > 8192
    || !sessionFormat.test(saved.token) || saved.token === rejectedSessionToken) return;
  return { account, token: saved.token, expiresAt: saved.expiresAt };
}

function saveSession(session) {
  const { account, token, expiresAt } = session;
  return useSessionStorage(storage => {
    if (account.version === accountVersion) {
      return storage.set({ [sessionStorageKey]: { accountId: account.id, email: account.email,
        ...(account.sessionId ? { sessionId: account.sessionId } : {}), token, expiresAt } });
    }
  });
}

function sessionFor(account) {
  if (matchesAccount(cachedSession?.account, account) && cachedSession.expiresAt > Date.now()) {
    return Promise.resolve(cachedSession);
  }
  if (matchesAccount(pendingSession?.account, account)) return pendingSession.promise;

  const pending = { account };
  pending.promise = (async () => {
    const restored = await restoreSession(account);
    const session = restored ?? await establishSession(account);
    await requireAccount(account);
    if (!restored) await saveSession(session);
    if (accountVersion !== account.version) throw new EaseTranslationError("translatorOnlineSignIn");
    cachedSession = session;
    return session;
  })().finally(() => {
    if (pendingSession === pending) pendingSession = undefined;
  });
  pendingSession = pending;
  return pending.promise;
}

const emailErrors = {
  email_code_invalid: "emailAuthCodeInvalid",
  email_code_expired: "emailAuthCodeExpired",
  email_delivery_unavailable: "emailAuthUnavailable",
  email_rate_limited: "emailAuthRateLimited",
  email_account_conflict: "emailAuthConflict"
};

function emailFailure(response, fallback = "accountFailed") {
  const detail = response.data?.detail;
  const code = Object.hasOwn(emailErrors, detail) ? emailErrors[detail] : fallback;
  return { ok: false, code, ...(response.retryAfter > 0 && response.retryAfter <= 3600
    ? { retryAt: Date.now() + response.retryAfter * 1_000 } : {}) };
}

async function sendEmailCode({ email }) {
  email = typeof email === "string" ? email.trim().toLowerCase() : "";
  if (!email || email.length > 254) return { ok: false, code: "emailAuthInvalidEmail" };
  const response = await apiPost("/v1/auth/email/start", { ...await emailClientDetails(), email }, { milliseconds: 24_000 });
  if (!response.ok) return emailFailure(response, response.status === 422 ? "emailAuthInvalidEmail" : "emailAuthUnavailable");
  const { data } = response;
  if (!data || !uuid.test(data.challenge_id) || data.expires_in !== 600 || data.retry_after !== 60) {
    return { ok: false, code: "emailAuthUnavailable" };
  }
  const now = Date.now();
  const challenge = { id: data.challenge_id, email, expiresAt: now + data.expires_in * 1_000, retryAt: now + data.retry_after * 1_000 };
  await chrome.storage.session.set({ [emailChallengeKey]: challenge });
  return { ok: true };
}

async function forgetEmailSession(sessionId) {
  if (!sessionId) return;
  const secret = await emailSessionStore("readonly", store => store.get(sessionId));
  await emailSessionStore("readwrite", store => store.delete(sessionId));
  if (typeof secret === "string" && refreshFormat.test(secret)) {
    await apiPost("/v1/auth/email/logout", { ...await emailClientDetails(), refresh_token: secret }, { milliseconds: 5_000 });
  }
}

async function verifyEmailCode({ challengeId, code }, queueWorkspace) {
  const { [emailChallengeKey]: challenge } = await chrome.storage.session.get(emailChallengeKey);
  if (!challenge || challenge.id !== challengeId || challenge.expiresAt <= Date.now()) {
    return { ok: false, code: "emailAuthCodeExpired" };
  }
  if (typeof code !== "string" || !/^[0-9]{6}$/u.test(code)) return { ok: false, code: "emailAuthCodeInvalid" };
  const response = await apiPost("/v1/auth/email/verify", { ...await emailClientDetails(), challenge_id: challengeId, code }, { milliseconds: 12_000 });
  if (!response.ok) return emailFailure(response);
  const { data } = response;
  const id = data?.user?.workspace_id;
  if (typeof id !== "string" || !id || id.length > 255 || !uuid.test(data.session_id) || !refreshFormat.test(data.refresh_token)) {
    return { ok: false, code: "accountFailed" };
  }
  const expiresAt = sessionExpiration(data, challenge.email);
  const sessionId = data.session_id;
  const profile = { id, email: challenge.email, name: typeof data.user.name === "string" ? data.user.name : null,
    auth: "email", sessionId };
  const previous = await queueWorkspace(async () => {
    const previous = await getWorkspaceAccount();
    await emailSessionStore("readwrite", store => store.put(data.refresh_token, sessionId));
    try {
      await activateWorkspaceAccount(profile);
    } catch (error) {
      await forgetEmailSession(sessionId).catch(() => {});
      throw error;
    }
    if (previous?.id && previous.id !== id && String(previous.email ?? "").trim().toLowerCase() !== profile.email) {
      await chrome.storage.local.remove(googleCalendarStorageKey).catch(() => {});
    }
    return previous;
  });
  const account = await accountSnapshot().catch(() => undefined);
  if (account?.sessionId === sessionId) await saveSession({ account, token: data.access_token, expiresAt });
  await chrome.storage.session.remove(emailChallengeKey).catch(() => {});
  if (previous?.sessionId !== sessionId) await forgetEmailSession(previous?.sessionId).catch(() => {});
  return { ok: true };
}

export function registerEmailAccountHandlers(queueWorkspace, fromWorkspacePage) {
  let busy = false;
  const actions = {
    send: sendEmailCode,
    verify: message => verifyEmailCode(message, queueWorkspace),
    reset: async () => {
      await chrome.storage.session.remove(emailChallengeKey);
      return { ok: true };
    },
    "sign-out": async () => {
      const previous = await queueWorkspace(async () => {
        const account = await getWorkspaceAccount();
        await activateWorkspaceAccount(null);
        await chrome.storage.local.remove(googleCalendarStorageKey).catch(() => {});
        return account;
      });
      await chrome.storage.session.remove(emailChallengeKey).catch(() => {});
      await forgetEmailSession(previous?.sessionId).catch(() => {});
      return { ok: true };
    }
  };
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (message?.type !== easeEmailAccountMessage || !fromWorkspacePage(sender) || !Object.hasOwn(actions, message.action)) return;
    if (busy) {
      respond({ ok: false, code: "emailAuthBusy" });
      return false;
    }
    busy = true;
    actions[message.action](message).then(respond, () => respond({ ok: false, code: "accountFailed" }))
      .finally(() => { busy = false; });
    return true;
  });
}

function invalidateSession(session) {
  if (cachedSession === session) {
    cachedSession = undefined;
    rejectedSessionToken = session.token;
  }
  return useSessionStorage(async (storage) => {
    const { [sessionStorageKey]: saved } = await storage.get(sessionStorageKey);
    if (saved?.token === session.token) await storage.remove(sessionStorageKey);
  });
}

async function requestTranslation(text, { source = "auto", target, engine, signal, notesLanguage }) {
  validateInput(text, source, target, engine);
  const account = await accountSnapshot();
  signal.throwIfAborted();
  if (source.toLowerCase() === target.toLowerCase()) return { text, source: target };

  const payload = { text, source, target, tier: engine };
  let learningLanguage = supportedLanguage(notesLanguage);
  let session = await sessionFor(account);
  let refreshedSession = false;
  let response;
  let data;
  while (true) {
    await requireAccount(account);
    const body = learningLanguage ? { ...payload, notes_language: learningLanguage } : payload;
    response = await apiPost("/v1/translate", body, { token: session.token, signal, milliseconds: translationTimeout });
    if (response.status === 401) {
      await invalidateSession(session);
      if (refreshedSession) throw new EaseTranslationError("translatorOnlineSignIn");
      signal.throwIfAborted();
      await requireAccount(account);
      session = await sessionFor(account);
      refreshedSession = true;
      continue;
    }
    data = response.data;
    signal.throwIfAborted();
    await requireAccount(account);
    // Older servers reject unknown fields during input validation, before reserving quota.
    if (learningLanguage && response.status === 422 && data?.detail === "invalid_request") {
      learningLanguage = undefined;
      continue;
    }
    break;
  }

  if (response.status === 429) {
    throw new EaseTranslationError(data?.detail === "monthly_ai_budget_exceeded" ? "aiBudgetReached" : "translatorOnlineLimit");
  }
  if (response.status === 503 && data?.detail === "translation_busy") throw new EaseTranslationError("translatorOnlineBusy");
  if (response.status === 413 || (response.status === 422 && data?.detail === "invalid_translation_text")) {
    throw new EaseTranslationError("translatorTooLong");
  }
  if (response.status === 504) throw new EaseTranslationError("translatorOnlineTimeout");
  if ((response.status === 503 && data?.detail === "translation_unavailable")
    || (response.status === 502 && data?.detail === "translation_invalid_response")) {
    throw new EaseTranslationError("translatorOnlineProvider");
  }
  if (response.status >= 500) throw new EaseTranslationError("translatorOnlineUnavailable");
  if (!response.ok || typeof data?.text !== "string" || !data.text.trim()
    || data.text.length > maxResultLength || data.tier !== engine) {
    throw new EaseTranslationError("translatorFailed");
  }

  const learning = readLearning(data.learning);
  const result = { text: data.text, source: source === "auto" ? learning?.sourceLanguage : source };
  if (learning) result.learning = learning;
  return result;
}

export function handleEaseTranslationMessage(message, sendResponse) {
  const requestId = message?.requestId;
  if (typeof requestId !== "string" || !uuid.test(requestId)) {
    sendResponse({ ok: false, code: "translatorFailed" });
    return false;
  }
  if (message.cancel === true) {
    activeRequests.get(requestId)?.abort();
    sendResponse({ ok: true });
    return false;
  }
  if (activeRequests.has(requestId)) {
    sendResponse({ ok: false, code: "translatorFailed" });
    return false;
  }

  registerEaseSessionHandlers();
  const controller = new AbortController();
  activeRequests.set(requestId, controller);
  const { text, source, target, engine, notesLanguage } = message;
  requestTranslation(text, { source, target, engine, signal: controller.signal, notesLanguage })
    .then((result) => sendResponse({ ok: true, result }), (error) => {
      sendResponse({ ok: false, code: safeErrorCode(error) });
    })
    .finally(() => activeRequests.delete(requestId));
  return true;
}

export async function translateOnline(text, { source = "auto", target, engine, signal, notesLanguage } = {}) {
  signal?.throwIfAborted();
  validateInput(text, source, target, engine);
  const requestId = crypto.randomUUID();
  let abort;
  try {
    const message = { type: easeTranslationMessage, requestId, text, source, target, engine };
    const learningLanguage = supportedLanguage(notesLanguage);
    if (learningLanguage) message.notesLanguage = learningLanguage;
    const pending = chrome.runtime.sendMessage(message);
    const response = signal ? await Promise.race([
      pending,
      new Promise((_, reject) => {
        abort = () => {
          Promise.resolve().then(() => chrome.runtime.sendMessage({
            type: easeTranslationMessage, requestId, cancel: true
          })).catch(() => {});
          reject(signal.reason);
        };
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
      })
    ]) : await pending;
    signal?.throwIfAborted();
    if (response?.ok !== true) throw new EaseTranslationError(safeErrorCode(response));
    return response.result;
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof EaseTranslationError) throw error;
    throw new EaseTranslationError("translatorOnlineUnavailable");
  } finally {
    if (abort) signal.removeEventListener("abort", abort);
  }
}

async function readAssistantStream(response, signal, onDelta) {
  const interrupted = () => new EaseTranslationError("assistantInterrupted");
  if (!response.headers.get("content-type")?.startsWith("application/x-ndjson") || !response.body) throw interrupted();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "", size = 0, answerLength = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) throw interrupted();
      size += value.byteLength;
      if (size > 135_000) throw interrupted();
      buffer += decoder.decode(value, { stream: true });
      let end;
      while ((end = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let packet;
        try {
          packet = JSON.parse(line);
        } catch {
          throw interrupted();
        }
        if (packet?.type === "error") {
          throw new EaseTranslationError(Object.hasOwn(assistantErrors, packet.code) ? assistantErrors[packet.code] : "assistantUnavailable");
        }
        if (packet?.type === "done" && answerLength && Array.isArray(packet.actions) && Array.isArray(packet.citations)) {
          return {
            actions: packet.actions.slice(0, 4),
            citations: packet.citations.slice(0, assistantLimits.sources),
            execution: packet.execution
          };
        }
        if (packet?.type !== "delta" || typeof packet.text !== "string" || !packet.text.length) throw interrupted();
        answerLength += packet.text.length;
        if (answerLength > assistantLimits.answer * 2) throw interrupted();
        onDelta(packet.text);
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function requestAssistant(payload, signal, onDelta) {
  const account = await accountSnapshot();
  const path = "/v1/assistant";
  const send = async () => {
    const session = await sessionFor(account);
    await requireAccount(account);
    signal.throwIfAborted();
    const response = await apiPost(path, payload, {
      token: session.token, signal, milliseconds: 52_000,
      consume: (response, requestSignal) => readAssistantStream(response, requestSignal, onDelta)
    });
    if (response.status === 401) await invalidateSession(session);
    return response;
  };
  let response = await send();
  if (response.status === 401) response = await send();
  signal.throwIfAborted();
  await requireAccount(account);
  if (response.status === 401) throw new EaseTranslationError("assistantSignIn");
  if (response.status === 404) throw new EaseTranslationError("assistantUnavailable");
  if (response.status === 413 || response.status === 422) throw new EaseTranslationError("assistantInputError");
  if (!response.ok) throw new EaseTranslationError("assistantUnavailable");
  return response.data;
}

export function handleAssistantHistoryMessage(message, respond) {
  async function change() {
    const { action, requestId, feedback } = message;
    if (!(action === "clear" || ["remove", "rate"].includes(action) && uuid.test(requestId ?? ""))
      || (action === "rate" && !["helpful", "unhelpful"].includes(feedback))) return false;
    const account = await accountSnapshot();
    if (account.id !== message.accountId) return false;
    const send = async () => {
      const session = await sessionFor(account);
      await requireAccount(account);
      const response = await apiPost("/v1/assistant/history", { action, request_id: requestId, feedback }, {
        token: session.token, milliseconds: 8000
      });
      if (response.status === 401) await invalidateSession(session);
      return response;
    };
    let response = await send();
    if (response.status === 401) response = await send();
    await requireAccount(account);
    return response.ok && response.data?.ok === true;
  }
  change().then(ok => respond({ ok }), () => respond({ ok: false }));
  return true;
}

export function handleAssistantPort(port) {
  let started = false;
  let disconnected = false;
  const controller = new AbortController();
  function post(packet) {
    if (!disconnected) port.postMessage(packet);
  }
  port.onDisconnect.addListener(() => {
    disconnected = true;
    controller.abort();
  });
  port.onMessage.addListener((payload) => {
    if (started) return;
    started = true;
    if (!payload || typeof payload.prompt !== "string" || !payload.prompt.trim() || payload.prompt.length > assistantLimits.prompt) {
      post({ type: "error", code: "assistantInputError" });
      return;
    }
    registerEaseSessionHandlers();
    activeAssistantRequests.add(controller);
    requestAssistant(payload, controller.signal, text => post({ type: "delta", text })).then(
      result => post({ type: "done", ...result }),
      error => {
        const code = error?.code;
        if (code?.startsWith?.("assistant")) post({ type: "error", code });
        else if (code === "translatorOnlineSignIn") post({ type: "error", code: "assistantSignIn" });
        else post({ type: "error", code: "assistantUnavailable" });
      }
    ).finally(() => activeAssistantRequests.delete(controller)).catch(() => {});
  });
}

function validRevision(revision) {
  return Number.isSafeInteger(revision) && revision >= 0;
}

function verifySyncedWorkspace(result, request) {
  if (!result || !validRevision(result.revision)) throw new EaseTranslationError("syncInvalidData");
  if (request && result.revision !== request.revision + 1) throw new EaseTranslationError("syncInvalidData");
  if (result.revision === 0 && result.envelope === null) return { revision: 0, envelope: null };
  if (result.revision === 0) throw new EaseTranslationError("syncInvalidData");
  const envelope = validateWorkspaceSyncEnvelope(result.envelope);
  if (request && Object.keys(envelope).some((field) => envelope[field] !== request.envelope[field])) {
    throw new EaseTranslationError("syncInvalidData");
  }
  return { revision: result.revision, envelope };
}

async function requestWorkspaceSync(accountId, method, body, signal, legacy = false) {
  signal?.throwIfAborted();
  registerEaseSessionHandlers();
  const controller = new AbortController();
  activeSyncRequests.add(controller);
  const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  try {
    const account = await accountSnapshot();
    if (account.id !== accountId) throw new EaseTranslationError("syncSignInRequired");
    requestSignal.throwIfAborted();

    const url = legacy ? "/v1/workspace-sync" : "/v2/workspace-sync";
    let session = await sessionFor(account);
    await requireAccount(account);
    let response = await apiRequest(url, { method, body, token: session.token, signal: requestSignal });
    if (response.status === 401) {
      await invalidateSession(session);
      requestSignal.throwIfAborted();
      await requireAccount(account);
      session = await sessionFor(account);
      await requireAccount(account);
      response = await apiRequest(url, { method, body, token: session.token, signal: requestSignal });
    }
    if (response.status === 401) {
      await invalidateSession(session);
      throw new EaseTranslationError("syncSignInRequired");
    }

    const result = response.data;
    requestSignal.throwIfAborted();
    await requireAccount(account);
    if (response.status === 409 && method === "PUT") throw new EaseTranslationError("syncConflict");
    if (response.status === 413) throw new EaseTranslationError("syncTooLarge");
    if (response.status === 422) throw new EaseTranslationError("syncInvalidData");
    if (!response.ok) throw new EaseTranslationError("syncUnavailable");
    const snapshot = verifySyncedWorkspace(result, body);
    if (legacy || method === "PUT") return snapshot;
    const { key, salt, legacy_revision: legacyRevision } = result;
    if (typeof key !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(key)
      || typeof salt !== "string" || !/^[A-Za-z0-9_-]{22}$/u.test(salt) || !validRevision(legacyRevision)
      || (snapshot.envelope && (snapshot.envelope.salt !== salt || legacyRevision !== 0))) {
      throw new EaseTranslationError("syncInvalidData");
    }
    return { ...snapshot, key, salt, legacyRevision };
  } catch (error) {
    signal?.throwIfAborted();
    controller.signal.throwIfAborted();
    if (syncErrorCodes.has(error?.code)) throw error;
    throw new EaseTranslationError(error?.code === "translatorOnlineSignIn" ? "syncSignInRequired" : "syncUnavailable");
  } finally {
    activeSyncRequests.delete(controller);
  }
}

export function readSyncedWorkspace(accountId, signal) {
  return requestWorkspaceSync(accountId, "GET", undefined, signal);
}

export function readLegacyWorkspace(accountId, signal) {
  return requestWorkspaceSync(accountId, "GET", undefined, signal, true);
}

export async function writeSyncedWorkspace(accountId, revision, envelope, { legacyRevision = 0, signal } = {}) {
  signal?.throwIfAborted();
  if (!validRevision(revision) || revision === Number.MAX_SAFE_INTEGER) throw new EaseTranslationError("syncInvalidData");
  return requestWorkspaceSync(accountId, "PUT", {
    revision, envelope: validateWorkspaceSyncEnvelope(envelope), ...(legacyRevision && { legacy_revision: legacyRevision })
  }, signal);
}
