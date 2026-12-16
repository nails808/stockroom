// Save to Stockroom — MV3 service worker.
// Right-click an image, or click the toolbar button to save the largest
// image on the page. Images are fetched here (so the page's session/cookies
// apply) and sent as base64 to the Stockroom app's loopback bridge; if the
// fetch fails, the image URL is sent instead and the app downloads it with
// SSRF guards. Nothing goes to any external server.
const BRIDGE_URL = 'http://127.0.0.1:47821/save'
const MAX_IMAGE_BYTES = 25 * 1024 * 1024

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: 'save-to-stockroom',
    title: 'Save image to Stockroom',
    contexts: ['image'],
  })
})

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== 'save-to-stockroom' || !info.srcUrl) return
  void saveImage(info.srcUrl, info.pageUrl || tab?.url || '', tab?.title || '')
})

chrome.action.onClicked.addListener(async (tab) => {
  if (!tab.id) return
  try {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        let best = null
        for (const img of document.images) {
          const area = (img.naturalWidth || img.width) * (img.naturalHeight || img.height)
          if (img.currentSrc && (!best || area > best.area)) best = { src: img.currentSrc, area }
        }
        return best?.src ?? null
      },
    })
    if (!result) {
      notify('No image found on this page.')
      return
    }
    await saveImage(result, tab.url || '', tab.title || '')
  } catch (error) {
    notify(`Could not read this page: ${error.message}`)
  }
})

async function saveImage(imageUrl, pageUrl, title) {
  const { bridgeToken } = await chrome.storage.local.get('bridgeToken')
  if (!bridgeToken) {
    notify('Set your Stockroom bridge token first (right-click the extension icon → Options).')
    chrome.runtime.openOptionsPage()
    return
  }
  const payload = { pageUrl, title }
  try {
    // Fetching the image bytes here needs host access to the image's origin.
    // That access is an OPTIONAL permission the user grants in Options; if it
    // hasn't been granted we skip straight to the URL fallback below, so the
    // extension still works (the app downloads the image itself).
    const granted = imageUrl.startsWith('data:')
      || await chrome.permissions.contains({ origins: [`${new URL(imageUrl).origin}/*`] })
    if (!granted) throw new Error('host permission not granted')
    const response = await fetch(imageUrl, { credentials: 'include' })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const buffer = await response.arrayBuffer()
    if (buffer.byteLength > MAX_IMAGE_BYTES) throw new Error('Image is larger than 25 MB')
    payload.imageBase64 = arrayBufferToBase64(buffer)
  } catch {
    // Fall back to letting the app download it (SSRF-guarded there).
    payload.imageUrl = imageUrl
  }
  try {
    const response = await fetch(BRIDGE_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-stockroom-token': bridgeToken },
      body: JSON.stringify(payload),
    })
    const body = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(body.error || `Stockroom bridge returned HTTP ${response.status}`)
    notify(body.message || 'Saved to Stockroom.')
  } catch (error) {
    notify(`Save failed: ${error.message}. Is Stockroom running with the bridge enabled in Settings?`)
  }
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer)
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

function notify(message) {
  chrome.notifications.create({
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title: 'Stockroom',
    message,
  })
}
