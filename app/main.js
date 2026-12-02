const { app, BrowserWindow, Tray, Menu, shell, nativeImage, session } = require('electron')
const { spawn } = require('child_process')
const path = require('path')
const fs = require('fs')
const http = require('http')

const PORT = 8090
const HOST = '127.0.0.1'
// LibreTV 强制要求设置 PASSWORD；这里设固定密码，由壳程序自动登录，用户打开窗口无需手输。
const PASSWORD = 'libretv'
const URL = `http://${HOST}:${PORT}`

// 在线订阅清单地址（可选）。
// 把同目录《订阅源清单-在线模板.json》上传到可公开访问的 raw 地址（如 GitHub raw），
// 把链接填到下面数组里。之后只需更新那份在线清单，用户在 App 内刷新订阅即可拿到新源，
// 无需重新分发安装包。留空数组 [] 则仅使用内置兜底源。
const SUBSCRIPTION_URLS = [
  // 'https://raw.githubusercontent.com/你的用户名/你的仓库/main/libretv-sources.json'
]

let serverProc = null
let win = null
let tray = null
let quitting = false

// 定位 LibreTV 服务目录：打包后在 resources/libretv-server，开发时在 ../LibreTV
function resolveServerDir() {
  const packed = path.join(process.resourcesPath, 'libretv-server')
  if (fs.existsSync(path.join(packed, 'server.js'))) return packed
  return path.join(__dirname, '..', 'LibreTV')
}

function resolveSourcesFile() {
  const packed = path.join(process.resourcesPath, 'libretv-sources.json')
  if (fs.existsSync(packed)) return packed
  return path.join(__dirname, '..', 'libretv-sources.json')
}

// 读取本地兜底源清单，构造预置环境变量 JSON
function buildSourceEnv() {
  const env = {}
  try {
    const raw = fs.readFileSync(resolveSourcesFile(), 'utf8')
    const cfg = JSON.parse(raw)
    env.DEFAULT_SOURCES = JSON.stringify(cfg.sources || [])
    env.DEFAULT_LIVE_SOURCES = JSON.stringify(cfg.liveSources || [])
  } catch (e) {
    console.error('读取兜底源清单失败，使用空源:', e.message)
    env.DEFAULT_SOURCES = '[]'
    env.DEFAULT_LIVE_SOURCES = '[]'
  }
  // 在线订阅链接：更新在线清单即可批量下发新源，无需重新打包。
  env.DEFAULT_SUBSCRIPTIONS = JSON.stringify(SUBSCRIPTION_URLS)
  return env
}

function findNodeCmd() {
  // 优先使用随包内置的 node（resources/node/node.exe），实现免安装运行；
  // 找不到再回退系统 PATH 中的 node。
  const packedNode = path.join(process.resourcesPath, 'node', 'node.exe')
  if (fs.existsSync(packedNode)) return packedNode
  return process.env.NODE_EXE || 'node'
}

function startServer() {
  const serverDir = resolveServerDir()
  const sourceEnv = buildSourceEnv()
  const env = {
    ...process.env,
    PORT: String(PORT),
    HOSTNAME: HOST,
    PASSWORD,
    NODE_ENV: 'production',
    ...sourceEnv
  }
  serverProc = spawn(findNodeCmd(), ['server.js'], {
    cwd: serverDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  })
  serverProc.stdout.on('data', d => console.log('[server]', d.toString().trim()))
  serverProc.stderr.on('data', d => console.error('[server]', d.toString().trim()))
  serverProc.on('exit', code => {
    console.log('[server] exited', code)
    serverProc = null
  })
}

function waitForServer(timeoutMs = 30000) {
  const start = Date.now()
  return new Promise((resolve, reject) => {
    const tick = () => {
      const req = http.get(`${URL}/api/status`, { timeout: 3000 }, res => {
        res.resume()
        if (res.statusCode === 200) return resolve(true)
        retry()
      })
      req.on('error', retry)
      req.on('timeout', () => req.destroy())
      function retry() {
        if (Date.now() - start > timeoutMs) return reject(new Error('server start timeout'))
        setTimeout(tick, 600)
      }
    }
    tick()
  })
}

// 自动登录：用固定密码请求 /api/auth，把返回的会话 cookie 写入 Electron 会话，
// 这样窗口加载时已是登录态，用户无需手动输入密码。
function autoLogin() {
  return new Promise(resolve => {
    const body = JSON.stringify({ password: PASSWORD })
    const req = http.request(`${URL}/api/auth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    }, async res => {
      try {
        const setCookie = res.headers['set-cookie'] || []
        const cookies = []
        for (const raw of setCookie) {
          const parts = raw.split(';')[0]
          const eq = parts.indexOf('=')
          if (eq > 0) {
            cookies.push({
              url: URL,
              name: parts.slice(0, eq).trim(),
              value: parts.slice(eq + 1).trim()
            })
          }
        }
        for (const c of cookies) {
          try {
            // 先清除同名旧 cookie（可能是 HttpOnly），避免覆盖被拒
            await session.defaultSession.cookies.remove(URL, c.name).catch(() => {})
            await session.defaultSession.cookies.set({ ...c, httpOnly: true })
          } catch (e) {
            console.error('[autoLogin] cookie set fail:', c.name, e.message)
          }
        }
        res.resume()
      } catch (e) {
        console.error('自动登录写 cookie 失败:', e.message)
      }
      resolve(res.statusCode === 200)
    })
    req.on('error', e => { console.error('自动登录请求失败:', e.message); resolve(false) })
    req.write(body)
    req.end()
  })
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 1024,
    minHeight: 640,
    title: 'LibreTV',
    autoHideMenuBar: true,
    backgroundColor: '#0f1115',
    icon: path.join(__dirname, 'assets', 'icon.ico'),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false
    }
  })
  win.loadURL(URL)
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })
  win.on('closed', () => { win = null })
}

function createTray() {
  const iconPath = path.join(__dirname, 'assets', 'icon.ico')
  let img = nativeImage.createFromPath(iconPath)
  if (img.isEmpty()) img = nativeImage.createEmpty()
  tray = new Tray(img)
  const menu = Menu.buildFromTemplate([
    { label: '打开 LibreTV', click: () => { if (win) win.show() } },
    { label: '刷新页面', click: () => { if (win) win.reload() } },
    { type: 'separator' },
    { label: '退出', click: () => { quitting = true; app.quit() } }
  ])
  tray.setToolTip('LibreTV')
  tray.setContextMenu(menu)
  tray.on('click', () => { if (win) win.isVisible() ? win.focus() : win.show() })
}

app.whenReady().then(async () => {
  startServer()
  try {
    await waitForServer()
    await autoLogin()
  } catch (e) {
    console.error(e)
  }
  createWindow()
  createTray()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

function stopServer() {
  if (serverProc) {
    try { serverProc.kill() } catch (e) {}
    serverProc = null
  }
}

app.on('window-all-closed', () => {
  if (!quitting) return // 关窗口不退出，保留托盘；如需关窗即退出可改为下方退出
  stopServer()
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', () => {
  quitting = true
  stopServer()
})
