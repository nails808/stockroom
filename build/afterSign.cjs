// Ad-hoc sign the macOS app during packaging (no Developer ID yet).
// Without this, electron-builder with identity:null leaves a broken linker
// signature and Apple Silicon Macs report the app as damaged. Ad-hoc signing
// still triggers a Gatekeeper warning on first open (right-click > Open),
// but the app runs. Replace with Developer ID + notarisation when available.
const { execFileSync } = require('node:child_process')

exports.default = async function afterSign(context) {
  if (context.electronPlatformName !== 'darwin') return
  const appPath = `${context.appOutDir}/${context.packager.appInfo.productFilename}.app`
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath], { stdio: 'inherit' })
  execFileSync('codesign', ['--verify', '--deep', '--strict', appPath], { stdio: 'inherit' })
}
