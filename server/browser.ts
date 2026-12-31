import { execa } from 'execa'

// Ask the OS to open only the newly bound loopback URL. No browser session,
// shell interpolation or user-supplied command is involved.
export async function openBoard(url: string) {
  if (!/^http:\/\/127\.0\.0\.1:\d+\/$/.test(url)) throw new Error('工作台地址无效')
  const options = { stdio: 'ignore', timeout: 5000, windowsHide: true } as const
  if (process.platform === 'win32') {
    await execa('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command', 'Start-Process -FilePath $env:COLLAB_BOARD_URL -ErrorAction Stop'
    ], { ...options, env: { COLLAB_BOARD_URL: url } })
  } else if (process.platform === 'darwin') {
    await execa('/usr/bin/open', ['-g', url], options)
  } else {
    await execa('xdg-open', [url], options)
  }
}
