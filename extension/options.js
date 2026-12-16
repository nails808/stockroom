const tokenInput = document.getElementById('token')
const status = document.getElementById('status')

chrome.storage.local.get('bridgeToken').then(({ bridgeToken }) => {
  if (bridgeToken) tokenInput.value = bridgeToken
})

document.getElementById('save').addEventListener('click', async () => {
  const bridgeToken = tokenInput.value.trim()
  await chrome.storage.local.set({ bridgeToken })
  status.textContent = bridgeToken ? 'Token saved.' : 'Token cleared.'
})

document.getElementById('test').addEventListener('click', async () => {
  const bridgeToken = tokenInput.value.trim()
  status.textContent = 'Testing…'
  try {
    const response = await fetch('http://127.0.0.1:47821/health', {
      headers: { 'x-stockroom-token': bridgeToken },
    })
    const body = await response.json().catch(() => ({}))
    status.textContent = response.ok
      ? 'Connected — Stockroom bridge is reachable.'
      : `Bridge answered HTTP ${response.status}: ${body.error || 'check the token and that the bridge is enabled in Stockroom Settings.'}`
  } catch {
    status.textContent = 'Could not reach Stockroom. Is the app running with the bridge enabled in Settings?'
  }
})

const grantStatus = document.getElementById('grant-status')
const WEBSITE_ORIGINS = ['https://*/*', 'http://*/*']

async function refreshGrantStatus() {
  const granted = await chrome.permissions.contains({ origins: WEBSITE_ORIGINS })
  grantStatus.textContent = granted
    ? 'Website access is allowed — images are fetched directly.'
    : 'Website access is not allowed — Stockroom will download images by address instead.'
}
void refreshGrantStatus()

document.getElementById('grant').addEventListener('click', async () => {
  const granted = await chrome.permissions.request({ origins: WEBSITE_ORIGINS })
  grantStatus.textContent = granted
    ? 'Website access allowed. You can revoke it anytime in chrome://extensions.'
    : 'Website access not allowed — saving by image address still works.'
})
