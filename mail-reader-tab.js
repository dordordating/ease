export const mailReaderSurface = "mail-reader";

const readerPath = `workspace.html?surface=${mailReaderSurface}`;
const mailReaderKey = tabId => `easeMailReader:${tabId}`;
const mailReaderDraftKey = tabId => `${mailReaderKey(tabId)}:draft`;

export async function openMailReaderTab(message) {
  const { id: tabId } = await chrome.tabs.create({ url: "about:blank", active: false });
  if (!Number.isInteger(tabId)) throw new Error("Email tab unavailable");
  const key = mailReaderKey(tabId);
  const { id, accountId, folder, taskId } = message;
  const reference = { id, accountId, folder, uidValidity: message.uidValidity ?? "", ...(taskId && { taskId }) };
  try {
    // Store the message reference before Chrome can load the reader in this tab.
    await chrome.storage.session.set({ [key]: reference });
    await chrome.tabs.update(tabId, { url: chrome.runtime.getURL(readerPath), active: true });
  } catch (error) {
    await Promise.allSettled([chrome.storage.session.remove(key), chrome.tabs.remove(tabId)]);
    throw error;
  }
}

export async function readMailReaderTab() {
  const tab = await chrome.tabs.getCurrent();
  if (!Number.isInteger(tab?.id)) return {};
  const key = mailReaderKey(tab.id);
  const { [key]: reference } = await chrome.storage.session.get(key);
  return { reference, draftKey: mailReaderDraftKey(tab.id) };
}

export function clearMailReaderTab(tabId) {
  return chrome.storage.session.remove([mailReaderKey(tabId), mailReaderDraftKey(tabId)]);
}
