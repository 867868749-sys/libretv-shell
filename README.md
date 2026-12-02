# LibreTV 桌面封装壳 —— 源码说明

本仓库存放对开源项目 **LibreTV** 的 Electron 桌面封装壳源码。
按 AGPL-3.0 协议要求，二次封装与改动部分随分发一并公开。

## 一、上游归属

- 上游项目：LibreSpark / LibreTV
- 仓库：https://github.com/LibreSpark/LibreTV
- 版本：v2.24.1
- 协议：GNU AGPL-3.0（协议全文见 `LICENSE`）
- 本壳仅为桌面启动/窗口/托盘/自动登录封装，**LibreTV 服务本体不在本仓库**，
  其源码以上游官方仓库为准。

## 二、目录结构

```
libretv-shell-source/
├── app/
│   ├── main.js            # Electron 主进程：启动内置 Node 跑服务、等待就绪、自动登录、建窗口与托盘、单实例、窗口记忆、关闭询问弹窗
│   ├── preload.js         # 预加载脚本（预留 contextBridge 能力）
│   ├── dialog-preload.js  # 关闭询问/关于弹窗的 preload，暴露安全 IPC
│   ├── package.json       # 壳工程元信息（名称/版本/入口）
│   └── assets/
│       └── icon.ico       # 应用图标
├── libretv-sources.json   # 内置源清单（发布纯净版：无点播源，仅公开社区直播）
├── LICENSE                # AGPL-3.0 协议全文
└── README.md              # 本说明
```

## 二·补充、桌面交互特性

- **单实例锁**：再次启动只唤起已有窗口，不重复多开；
- **关闭询问**：点关闭弹出深色主题小窗，可选"最小化到托盘 / 直接退出 / 取消"，可勾选"下次不再提示"并记忆；
- **窗口记忆**：自动记录窗口位置与大小，下次启动还原；
- **托盘菜单**：打开、刷新页面、开机自启（勾选写入系统启动项）、关于、退出；
- **关于弹窗**：深色内嵌小窗，显示版本与开源/免责说明。

## 三、关键配置（app/main.js 顶部）

- `PORT`：本地服务端口（默认 8090）
- `HOST`：监听地址（127.0.0.1，仅本机回环）
- `PASSWORD`：服务固定密码，由壳自动登录，用户无需手输
- `SUBSCRIPTION_URLS`：在线订阅清单地址数组，留空则仅用内置源；
  填入在线 JSON raw 地址后，用户在 App 内刷新订阅即可更新源

## 四、运行/构建说明

### 开发运行
1. 准备 Node 18+ 与 Electron 33.x；
2. 将 LibreTV standalone 服务产物放到壳可定位的 `libretv-server` 目录；
3. `npm install electron` 后用 Electron 加载 `app/main.js` 启动。

### 打包绿色目录（当前分发方式）
1. 复制 Electron 运行时发布目录；
2. `resources/app/` 放入本壳代码；
3. `resources/libretv-server/` 放入 LibreTV 服务产物；
4. `resources/node/` 放入内置 Node 运行时；
5. 删除默认 `default_app.asar`，`electron.exe` 重命名为应用名。

> 注：本项目未使用 electron-builder，绿色目录为手动组装；Electron/Chromium/Node
> 各自遵循其开源许可，许可清单以分发包内 `LICENSE`、`LICENSES.chromium.html` 为准。

## 五、协议与合规

- 本壳及对上游的修改同样以 **AGPL-3.0** 发布；
- 不得删除上游版权声明与 LICENSE 文件；
- 不得将衍生作品声明为闭源专有软件；
- 第三方影视/直播内容版权归原方，本工具仅提供技术播放能力，详见分发包内《免责声明.txt》。
