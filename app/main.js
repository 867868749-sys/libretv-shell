const { app, BrowserWindow, Tray, Menu, shell, nativeImage, session, ipcMain } = require('electron')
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
let quitDialog = null
let quitting = false

// ---- 用户偏好配置（记住"下次不再提示"的选择）----
function configFile() {
  return path.join(app.getPath('userData'), 'app-config.json')
}

function loadConfig() {
  const defaults = {
    closeAction: 'ask',
    rememberClose: false,
    autoStart: false,
    bounds: null // { x, y, width, height }
  }
  try {
    const raw = fs.readFileSync(configFile(), 'utf8')
    return { ...defaults, ...JSON.parse(raw) }
  } catch (e) {
    return defaults
  }
}

function saveConfig(cfg) {
  try {
    fs.writeFileSync(configFile(), JSON.stringify(cfg, null, 2), 'utf8')
  } catch (e) {
    console.error('保存配置失败:', e.message)
  }
}

// ---- 单实例锁：再次启动时聚焦已有窗口，避免重复多开 ----
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (win) {
      if (!win.isVisible()) win.show()
      win.focus()
    }
  })
}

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
  const saved = loadConfig().bounds
  const windowOpts = {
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
  }
  // 还原上次保存的窗口位置与大小（做基本合法性校验，避免落在屏幕外）
  if (saved && Number.isFinite(saved.width) && Number.isFinite(saved.height)) {
    windowOpts.width = Math.max(1024, saved.width)
    windowOpts.height = Math.max(640, saved.height)
    if (Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
      windowOpts.x = saved.x
      windowOpts.y = saved.y
    }
  }
  win = new BrowserWindow(windowOpts)
  win.loadURL(URL)
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })

  // 保存当前窗口位置与大小到配置
  function saveBounds() {
    if (!win || win.isMaximized()) return
    try {
      const b = win.getBounds()
      const cfg = loadConfig()
      saveConfig({ ...cfg, bounds: b })
    } catch (e) {}
  }
  // 拖动结束 / 缩放结束时保存；最大化状态不记录，避免下次位置异常
  win.on('moved', saveBounds)
  win.on('resized', saveBounds)
  // 窗口显示后记录一次默认位置与大小，保证配置里始终有 bounds
  win.once('show', () => setTimeout(saveBounds, 300))
  // 兜底：加载完成后再记录一次，防止 show/moved 事件未触发
  win.webContents.once('did-finish-load', () => setTimeout(saveBounds, 500))

  // 关闭窗口时：根据用户选择决定最小化到托盘还是退出；可勾选"下次不再提示"
  win.on('close', (e) => {
    saveBounds()
    if (quitting) return // 真正退出时不拦截
    const cfg = loadConfig()
    // 已记住选择：直接按记忆执行
    if (cfg.rememberClose && cfg.closeAction !== 'ask') {
      if (cfg.closeAction === 'minimize') {
        e.preventDefault()
        minimizeToTray()
      }
      return
    }
    // 否则弹出询问
    e.preventDefault()
    askCloseAction()
  })

  win.on('closed', () => { win = null })
}

function minimizeToTray() {
  if (!win) return
  win.hide()
}

// 弹窗通用关闭：关闭当前打开的内嵌小窗（关闭询问 / 关于）
ipcMain.on('close-action-cancel', () => {
  if (quitDialog) { try { quitDialog.close() } catch (e) {} }
})

// 关闭询问：弹出与软件深色主题一致的小型内嵌窗口（非系统原生弹窗）
function askCloseAction() {
  if (quitDialog) { try { quitDialog.focus() } catch (e) {} return }
  const cfg = loadConfig()

  const parent = win && !win.isDestroyed() ? win : null
  const dlg = new BrowserWindow({
    width: 380,
    height: 268,
    parent: parent || undefined,
    modal: !!parent,
    frame: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    show: false,
    center: true,
    backgroundColor: '#12161f',
    title: '关闭 LibreTV',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, 'dialog-preload.js')
    }
  })
  quitDialog = dlg

  dlg.on('closed', () => { quitDialog = null })

  // 用户在弹窗里点了某一项
  ipcMain.once('close-action-reply', (event, payload) => {
    const { action, remember } = payload || {}
    if (action === 'cancel') {
      // 取消：什么都不做，窗口保持原样
      if (quitDialog) { try { quitDialog.close() } catch (e) {} }
      return
    }
    if (remember) {
      saveConfig({ ...cfg, closeAction: action, rememberClose: true })
    } else {
      saveConfig({ ...cfg, closeAction: action, rememberClose: false })
    }
    if (quitDialog) { try { quitDialog.close() } catch (e) {} }
    if (action === 'minimize') {
      minimizeToTray()
    } else {
      quitting = true
      app.quit()
    }
  })

  dlg.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(buildDialogHtml()))
  dlg.once('ready-to-show', () => dlg.show())
}

// 内嵌弹窗页面：深蓝黑主题、圆角、与主窗口风格统一
function buildDialogHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'" />
<style>
  :root{
    --bg:#12161f; --card:#1a2029; --line:#2a313c;
    --text:#e8ecf1; --sub:#9aa6b2;
    --primary:#3b82f6; --primary-hover:#2f6fe0;
    --ghost:#232a34; --ghost-hover:#2c3440;
  }
  *{box-sizing:border-box;margin:0;padding:0}
  html,body{height:100%}
  body{
    background:var(--bg); color:var(--text);
    font-family:"Segoe UI","Microsoft YaHei",system-ui,sans-serif;
    display:flex;flex-direction:column;overflow:hidden;
    border-radius:12px;
  }
  .titlebar{
    display:flex;align-items:center;justify-content:space-between;
    padding:14px 16px 0 16px;
  }
  .title{font-size:15px;font-weight:600;letter-spacing:.2px}
  .close-x{
    width:26px;height:26px;border:none;border-radius:7px;background:transparent;
    color:var(--sub);font-size:15px;cursor:pointer;line-height:1;
  }
  .close-x:hover{background:var(--ghost-hover);color:var(--text)}
  .body{padding:12px 16px 0 16px;flex:1}
  .msg{font-size:14px;line-height:1.55}
  .hint{margin-top:8px;font-size:12.5px;color:var(--sub);line-height:1.6}
  .row{display:flex;align-items:center;gap:8px;padding:4px 16px 0 16px}
  .row label{font-size:12.5px;color:var(--sub);cursor:pointer;user-select:none}
  .check{width:15px;height:15px;accent-color:var(--primary);cursor:pointer}
  .actions{
    display:flex;gap:10px;padding:14px 16px 16px 16px;
  }
  .btn{
    flex:1;height:38px;border:none;border-radius:9px;font-size:13.5px;
    cursor:pointer;transition:background .15s;
  }
  .btn-primary{background:var(--primary);color:#fff}
  .btn-primary:hover{background:var(--primary-hover)}
  .btn-ghost{background:var(--ghost);color:var(--text)}
  .btn-ghost:hover{background:var(--ghost-hover)}
  .btn-quit{background:var(--ghost);color:#f87171}
  .btn-quit:hover{background:var(--ghost-hover)}
</style>
</head>
<body>
  <div class="titlebar">
    <div class="title">关闭 LibreTV</div>
    <button class="close-x" id="btnCancel" title="取消">×</button>
  </div>
  <div class="body">
    <div class="msg">关闭窗口后要如何处理？</div>
    <div class="hint">最小化到托盘：程序继续在后台运行，可从托盘图标重新打开。<br>直接退出：关闭程序并停止后台服务。</div>
  </div>
  <div class="row">
    <input type="checkbox" id="remember" class="check" />
    <label for="remember">下次不再提示（记住我的选择）</label>
  </div>
  <div class="actions">
    <button class="btn btn-ghost" id="btnMin">最小化到托盘</button>
    <button class="btn btn-quit" id="btnQuit">直接退出</button>
    <button class="btn btn-primary" id="btnOk">取消</button>
  </div>
  <script>
    const remember = document.getElementById('remember')
    function send(action){ window.closeAction.send(action, remember.checked) }
    document.getElementById('btnMin').onclick = () => send('minimize')
    document.getElementById('btnQuit').onclick = () => send('quit')
    document.getElementById('btnOk').onclick = () => send('cancel')
    document.getElementById('btnCancel').onclick = () => window.closeAction.cancel()
  </script>
</body>
</html>`
}

// 唤起已有窗口（托盘点击 / 任务栏再次启动时复用，不新开窗口）
function showExistingWindow() {
  if (!win) {
    createWindow()
    return
  }
  if (!win.isVisible()) win.show()
  win.focus()
}

function createTray() {
  const iconPath = path.join(__dirname, 'assets', 'icon.ico')
  let img = nativeImage.createFromPath(iconPath)
  if (img.isEmpty()) img = nativeImage.createEmpty()
  tray = new Tray(img)

  // 开机自启：与系统注册表状态保持一致，并写入配置
  function isAutoStart() {
    try { return app.getLoginItemSettings().openAtLogin } catch (e) { return false }
  }
  function applyAutoStart(enabled) {
    try {
      app.setLoginItemSettings({ openAtLogin: enabled })
      const cfg = loadConfig()
      saveConfig({ ...cfg, autoStart: enabled })
    } catch (e) {
      console.error('设置开机自启失败:', e.message)
    }
  }

  function buildMenu() {
    const auto = isAutoStart()
    return Menu.buildFromTemplate([
      { label: '打开 LibreTV', click: () => showExistingWindow() },
      { label: '刷新页面', click: () => { if (win) win.reload() } },
      { type: 'separator' },
      {
        label: '开机自启',
        type: 'checkbox',
        checked: auto,
        click: (item) => applyAutoStart(item.checked)
      },
      {
        label: '关于 LibreTV',
        click: () => {
          dialogShowAbout()
        }
      },
      { type: 'separator' },
      { label: '退出', click: () => { quitting = true; app.quit() } }
    ])
  }

  tray.setToolTip('LibreTV')
  tray.setContextMenu(buildMenu())
  // 右键展开菜单时重建一次，刷新勾选状态
  tray.on('right-click', () => tray.setContextMenu(buildMenu()))
  tray.on('click', () => showExistingWindow())
}

// 关于信息：深色内嵌小窗（与关闭弹窗同一套风格）
function dialogShowAbout() {
  if (quitDialog) { try { quitDialog.focus() } catch (e) {} return }
  const parent = win && !win.isDestroyed() ? win : null
  const dlg = new BrowserWindow({
    width: 380,
    height: 250,
    parent: parent || undefined,
    modal: !!parent,
    frame: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    show: false,
    center: true,
    backgroundColor: '#12161f',
    title: '关于 LibreTV',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, 'dialog-preload.js')
    }
  })
  quitDialog = dlg
  dlg.on('closed', () => { quitDialog = null })
  ipcMain.once('about-close', () => {
    if (quitDialog) { try { quitDialog.close() } catch (e) {} }
  })
  dlg.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(buildAboutHtml()))
  dlg.once('ready-to-show', () => dlg.show())
}

function buildAboutHtml() {
  const version = app.getVersion() || '2.24.1'
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'" />
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  html,body{height:100%}
  body{background:#12161f;color:#e8ecf1;font-family:"Segoe UI","Microsoft YaHei",system-ui,sans-serif;display:flex;flex-direction:column;overflow:hidden;border-radius:12px}
  .titlebar{display:flex;align-items:center;justify-content:space-between;padding:14px 16px 0 16px}
  .title{font-size:15px;font-weight:600}
  .close-x{width:26px;height:26px;border:none;border-radius:7px;background:transparent;color:#9aa6b2;font-size:15px;cursor:pointer}
  .close-x:hover{background:#2c3440;color:#e8ecf1}
  .body{padding:16px;flex:1;line-height:1.7}
  .name{font-size:16px;font-weight:600;margin-bottom:6px}
  .ver{font-size:12.5px;color:#9aa6b2;margin-bottom:10px}
  .desc{font-size:12.5px;color:#9aa6b2}
  .actions{padding:0 16px 16px 16px}
  .btn{width:100%;height:38px;border:none;border-radius:9px;background:#3b82f6;color:#fff;font-size:13.5px;cursor:pointer}
  .btn:hover{background:#2f6fe0}
</style>
</head>
<body>
  <div class="titlebar">
    <div class="title">关于 LibreTV</div>
    <button class="close-x" id="x">×</button>
  </div>
  <div class="body">
    <div class="name">LibreTV 桌面版</div>
    <div class="ver">版本 ${version} · 基于开源项目 LibreTV (AGPL-3.0) 二次封装</div>
    <div class="desc">本客户端仅提供本地运行壳，不内置任何影视内容与播放源；第三方源与内容版权归各自所有者，使用风险自负。</div>
  </div>
  <div class="actions"><button class="btn" id="ok">关闭</button></div>
  <script>
    document.getElementById('x').onclick = () => window.closeAction.cancel()
    document.getElementById('ok').onclick = () => window.closeAction.cancel()
  </script>
</body>
</html>`
}

app.whenReady().then(async () => {
  // 启动时按配置同步开机自启状态（以系统实际状态为准回填）
  try {
    const cfg = loadConfig()
    const sysAuto = app.getLoginItemSettings().openAtLogin
    if (cfg.autoStart !== sysAuto) {
      app.setLoginItemSettings({ openAtLogin: !!cfg.autoStart })
    }
  } catch (e) { console.error('同步开机自启失败:', e.message) }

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
  // 关闭窗口已被拦截为最小化到托盘；只有真正退出(quitting)时才结束进程与服务。
  if (!quitting) return
  stopServer()
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', () => {
  quitting = true
  stopServer()
})
