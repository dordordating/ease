import { defaultWorkspace, storageKey } from "./workspace-data.js";
import { vaultSessionStorageKey } from "./vault-session.js";

export const legacyWorkspaceSyncStorageKey = "easeWorkspaceSync";
export const workspaceOwnerKey = "easeWorkspaceOwner";
// Keep the stored key for profiles and workspaces created before email sign-in.
export const accountStorageKey = "easeGoogleAccount";
export const emailReauthKey = "easeEmailReauth";
export const emailChallengeKey = "easeEmailChallenge";
const guestImportKey = "easeGuestWorkspaceImported";
const workspaceKeys = [storageKey, workspaceOwnerKey, accountStorageKey];
let pendingWorkspace = Promise.resolve();

const workspaceCache = (mode, operation) => workspaceStore("ease-workspace-accounts", "workspaces", mode, operation);
export const emailSessionStore = (mode, operation) => workspaceStore("ease-email-sessions", "sessions", mode, operation);

export async function getWorkspaceAccount() {
  return (await chrome.storage.local.get(accountStorageKey))[accountStorageKey] ?? null;
}

export function queueWorkspace(operation) {
  const result = pendingWorkspace.then(async () => {
    await activateWorkspaceAccount();
    return operation();
  });
  pendingWorkspace = result.catch(() => {});
  return result;
}

export async function readActiveWorkspace() {
  const read = async () => {
    const stored = await chrome.storage.local.get(workspaceKeys);
    const owner = stored[workspaceOwnerKey];
    if (owner === (stored[accountStorageKey]?.id ?? null)) return { owner, workspace: stored[storageKey] };
    return null;
  };
  const active = await read();
  if (active) return active;
  // Wait for ownership and the corresponding workspace to be committed together.
  return queueWorkspace(async () => {
    const ready = await read();
    if (!ready) throw new Error("Workspace account unavailable");
    return ready;
  });
}

export function workspaceStore(databaseName, storeName, mode, operation) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(storeName);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const database = request.result;
      try {
        const transaction = database.transaction(storeName, mode);
        const result = operation(transaction.objectStore(storeName));
        transaction.oncomplete = () => { database.close(); resolve(result.result); };
        transaction.onabort = () => { database.close(); reject(transaction.error); };
      } catch (error) {
        database.close();
        reject(error);
      }
    };
  });
}

export async function activateWorkspaceAccount(profile) {
  const stored = await chrome.storage.local.get([workspaceOwnerKey, accountStorageKey, legacyWorkspaceSyncStorageKey, guestImportKey]);
  const currentProfile = stored[accountStorageKey];
  const current = currentProfile?.id ?? null;
  const owner = stored[workspaceOwnerKey] !== undefined
    ? stored[workspaceOwnerKey] : stored[legacyWorkspaceSyncStorageKey]?.accountId ?? current;
  const next = profile === undefined ? current : profile?.id ?? null;
  if (owner === next && stored[workspaceOwnerKey] === next && profile === undefined) return;

  const patch = { [workspaceOwnerKey]: next };
  if (profile !== undefined) patch[accountStorageKey] = profile;
  if (owner !== next) {
    const previous = (await chrome.storage.local.get(storageKey))[storageKey];
    if (previous) await workspaceCache("readwrite", store => store.put(previous, owner ?? "guest"));
    const saved = await workspaceCache("readonly", store => store.get(next ?? "guest"));
    const importGuest = !saved && next && !owner && previous && !stored[guestImportKey];
    // A previous Google sign-in may have saved a workspace before reaching the API.
    const importLegacy = !saved && previous && current && owner === current && currentProfile.auth !== "email"
      && profile?.auth === "email" && typeof currentProfile.email === "string"
      && currentProfile.email.trim().toLowerCase() === profile.email;
    if (importGuest) patch[guestImportKey] = next;
    patch[storageKey] = saved ?? (importGuest || importLegacy ? previous : defaultWorkspace);
    await chrome.storage.session.remove(vaultSessionStorageKey);
  }
  if (profile === undefined && ((await getWorkspaceAccount())?.id ?? null) !== current) return activateWorkspaceAccount();
  await chrome.storage.local.set(patch);
}

export async function importedGuestWorkspace(accountId) {
  const stored = await chrome.storage.local.get(guestImportKey);
  if (stored[guestImportKey] !== accountId) return undefined;
  return workspaceCache("readonly", store => store.get("guest"));
}
