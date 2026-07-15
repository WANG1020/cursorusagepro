# Cursor Usage Pro

在 Cursor / VS Code **状态栏**实时显示 Auto / Composer 与 API 用量池。

## 功能

- 状态栏显示：`Auto 42% | API 15%` 或金额模式
- Hover 查看账单周期、进度条、各池详情
- 点击状态栏打开 Cursor Dashboard
- **配置向导**：`Cursor Usage Pro: Setup`（推荐）
- macOS 可自动从 Chrome / Edge / Arc / Brave 读取 Cookie
- Token 保存在本机 `~/.cursor/cursor-usage-pro/WorkosCursorSessionToken`，不上传

## 安装方式

### 方式 A：从 VSIX 安装（推荐给朋友）

1. 下载发布页里的 `cursor-usage-pro-x.x.x.vsix`
2. Cursor → 扩展 → 右上角 `...` → **从 VSIX 安装…**
3. 安装后执行 `Cursor Usage Pro: Setup` 完成首次配置

### 方式 B：Open VSX（公开分发）

发布到 [Open VSX](https://open-vsx.org/) 后，用户可在扩展市场搜索 `Cursor Usage Pro` 安装。

### 方式 C：本地开发调试

```bash
npm install
npm run compile
```

`fn + F5` 或 **Debug: Start Debugging** → **Run Extension**。

## 首次配置（友好向导）

1. `Ctrl + Shift + P`（Windows）或 `⌘ + Shift + P`（macOS）→ 输入 `Cursor Usage Pro: Setup`
2. 选择：
   - **自动读取浏览器 Cookie**（macOS，需已登录 cursor.com）
   - **手动粘贴 Session Token**
3. 配置成功后状态栏自动刷新

未配置时，状态栏显示 **「配置 Cursor 用量」**，点击即可进入向导。

## 发布到扩展市场

> **说明**：这是 **VS Code 扩展**（`.vsix`），不是 Cursor Plugin（skills/rules）。  
> Cursor 插件市场 [cursor.com/marketplace/publish](https://cursor.com/marketplace/publish) 面向 Plugin；本扩展应发布到 **Open VSX** 或通过 **GitHub Release 分发 VSIX**。

### 1. 打包

```bash
npm run compile
npm run package
```

生成 `cursor-usage-pro-0.3.2.vsix`。

### 2. 发布到 Open VSX

1. 注册 [open-vsx.org](https://open-vsx.org/) 账号
2. 创建 [Eclipse Publisher Agreement](https://www.eclipse.org/legal/open-vsx-registry-agreement/) 并接受
3. 生成 Personal Access Token
4. 发布：

```bash
npx ovsx publish cursor-usage-pro-0.3.1.vsix -p <YOUR_OVSX_TOKEN>
```

5. 将 `package.json` 里 `publisher` 和 `repository` 改成你的真实信息

### 3. GitHub Release（最简单）

1. 推送到公开仓库
2. 在 Release 附件上传 `.vsix`
3. README 里放下载链接

### 4. VS Code Marketplace（可选）

需要 [Azure DevOps Publisher](https://marketplace.visualstudio.com/manage) 账号：

```bash
npx vsce publish -p <AZURE_PAT>
```

## Token 存在哪里？

| 存储位置 | 说明 |
|---------|------|
| **`~/.cursor/cursor-usage-pro/WorkosCursorSessionToken`** | 配置向导保存的位置（推荐，权限 600） |
| **浏览器 Cookie** | `WorkosCursorSessionToken`，域名 `cursor.com`，Chrome 等浏览器的 Cookie 数据库 |
| ~~settings.json~~ | 旧版已移除，首次启动会自动迁移到 `~/.cursor` 并清除 |

**不会**把 Token 写入 Git 仓库或上传到任何服务器。请勿把 Token 提交到仓库或发给他人。

获取 Token：cursor.com/dashboard → F12 → Application → Cookies → `WorkosCursorSessionToken`。

## 常见问题

**显示 Cursor parse**  
Cursor 接口字段可能变更。执行 `Cursor Usage Pro: Copy Last Debug JSON`，把 JSON 提 Issue。

**命令找不到（command not found）**  
请卸载旧版，安装最新 **v0.3.2+** VSIX，然后 **重新加载窗口**（`Developer: Reload Window`）。

**网络错误**  
检查 `http.proxy`、`cursorUsagePro.forceIPv4`，或切换 VPN。

## License

MIT
