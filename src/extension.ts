import * as vscode from 'vscode';
import * as https from 'https';
import type { Agent } from 'https';
import * as cp from 'child_process';
import * as os from 'os';
import * as fs from 'fs/promises';
import * as path from 'path';

type Pool = {
  name: string;
  used: number;
  limit: number;
  remaining: number;
  percent: number;
  /** percent = 接口直接返回的使用百分比；money = 美分换算后的金额 */
  displayMode: 'percent' | 'money';
};

type UsageMeta = {
  billingCycleStart?: Date;
  billingCycleEnd?: Date;
};

const LEGACY_SECRET_KEY = 'cursorUsagePro.sessionToken';
const TOKEN_DIR = path.join(os.homedir(), '.cursor', 'cursor-usage-pro');
const TOKEN_FILE = path.join(TOKEN_DIR, 'WorkosCursorSessionToken');

let statusItem: vscode.StatusBarItem;
let timer: NodeJS.Timeout | undefined;
let lastRawJson = '';
let extensionContext: vscode.ExtensionContext;

export function activate(context: vscode.ExtensionContext) {
  extensionContext = context;
  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusItem.command = 'cursorUsagePro.openDashboard';
  statusItem.text = '$(pulse) Cursor';
  statusItem.tooltip = 'Cursor Usage Pro: loading...';
  statusItem.show();

  context.subscriptions.push(statusItem);
  context.subscriptions.push(vscode.commands.registerCommand('cursorUsagePro.refresh', refresh));
  context.subscriptions.push(vscode.commands.registerCommand('cursorUsagePro.setup', () => runSetupWizard(context)));
  context.subscriptions.push(vscode.commands.registerCommand('cursorUsagePro.openSettings', openSettings));
  context.subscriptions.push(vscode.commands.registerCommand('cursorUsagePro.openDashboard', openDashboard));
  context.subscriptions.push(vscode.commands.registerCommand('cursorUsagePro.copyDebugJson', copyDebugJson));

  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration('cursorUsagePro')) {
      resetTimer(context);
      refresh();
    }
  }));

  void migrateLegacyToken(context).then(() => {
    resetTimer(context);
    refresh();
    void promptFirstRunSetup(context);
  });
}

export function deactivate() {
  if (timer) clearInterval(timer);
}

function cfg() {
  const c = vscode.workspace.getConfiguration('cursorUsagePro');
  return {
    autoReadBrowserCookie: c.get<boolean>('autoReadBrowserCookie', true),
    refreshMinutes: c.get<number>('refreshMinutes', 3),
    dashboardUrl: c.get<string>('dashboardUrl', 'https://cursor.com/dashboard?tab=spending'),
    apiUrl: c.get<string>('apiUrl', 'https://cursor.com/api/dashboard/get-current-period-usage'),
    warningPercent: c.get<number>('warningPercent', 80),
    dangerPercent: c.get<number>('dangerPercent', 95),
    compact: c.get<boolean>('compact', false),
    forceIPv4: c.get<boolean>('forceIPv4', false),
    requestTimeoutSeconds: c.get<number>('requestTimeoutSeconds', 30),
  };
}

function resetTimer(context: vscode.ExtensionContext) {
  if (timer) clearInterval(timer);
  const minutes = Math.max(1, cfg().refreshMinutes);
  timer = setInterval(refresh, minutes * 60 * 1000);
  context.subscriptions.push({ dispose: () => timer && clearInterval(timer) });
}

async function ensureTokenDir(): Promise<void> {
  await fs.mkdir(TOKEN_DIR, { recursive: true, mode: 0o700 });
}

async function readStoredToken(): Promise<string> {
  try {
    const data = await fs.readFile(TOKEN_FILE, 'utf8');
    return data.trim();
  } catch {
    return '';
  }
}

async function writeStoredToken(token: string): Promise<void> {
  await ensureTokenDir();
  await fs.writeFile(TOKEN_FILE, normalizeSessionToken(token), { mode: 0o600, encoding: 'utf8' });
}

async function deleteStoredToken(): Promise<void> {
  try {
    await fs.unlink(TOKEN_FILE);
  } catch {
    // ignore missing file
  }
}

async function migrateLegacyToken(context: vscode.ExtensionContext): Promise<void> {
  const fromFile = await readStoredToken();
  if (fromFile) return;

  const legacySettings = vscode.workspace.getConfiguration('cursorUsagePro').get<string>('sessionToken', '').trim();
  const legacySecret = await context.secrets.get(LEGACY_SECRET_KEY);
  const legacy = legacySettings || legacySecret?.trim() || '';

  if (legacy) {
    await writeStoredToken(legacy);
  }

  if (legacySettings) {
    await vscode.workspace.getConfiguration('cursorUsagePro').update(
      'sessionToken',
      undefined,
      vscode.ConfigurationTarget.Global
    );
  }
  if (legacySecret) {
    await context.secrets.delete(LEGACY_SECRET_KEY);
  }
}

async function promptFirstRunSetup(context: vscode.ExtensionContext): Promise<void> {
  const token = await resolveSessionToken(context);
  if (token) return;

  const choice = await vscode.window.showInformationMessage(
    '欢迎使用 Cursor Usage Pro！配置登录态后，状态栏会显示 Auto / API 用量。',
    '立即配置',
    '稍后'
  );
  if (choice === '立即配置') {
    await runSetupWizard(context);
  }
}

async function runSetupWizard(context: vscode.ExtensionContext): Promise<void> {
  const isMac = os.platform() === 'darwin';
  const items: vscode.QuickPickItem[] = [];

  if (isMac) {
    items.push({
      label: '$(sparkle) 自动读取浏览器 Cookie',
      description: '推荐',
      detail: '从 Chrome / Edge / Arc / Brave 读取 cursor.com 登录态（需已登录）',
    });
  }
  items.push(
    {
      label: '$(key) 手动粘贴 Session Token',
      detail: '从 cursor.com 开发者工具复制 WorkosCursorSessionToken',
    },
    {
      label: '$(book) 查看图文说明',
      detail: '打开设置页并显示获取 Token 的步骤',
    },
    {
      label: '$(trash) 清除已保存的 Token',
      detail: '从本机安全存储中删除登录态',
    }
  );

  const picked = await vscode.window.showQuickPick(items, {
    title: 'Cursor Usage Pro 配置向导',
    placeHolder: isMac ? '选择配置方式' : 'macOS 可自动读 Cookie；其他系统请选手动粘贴',
    ignoreFocusOut: true,
  });
  if (!picked) return;

  if (picked.label.includes('自动读取')) {
    await setupFromBrowserCookie(context);
  } else if (picked.label.includes('手动粘贴')) {
    await setupFromManualInput(context);
  } else if (picked.label.includes('查看图文说明')) {
    await showSetupGuide();
  } else if (picked.label.includes('清除')) {
    await clearStoredToken(context);
  }
}

async function setupFromBrowserCookie(context: vscode.ExtensionContext): Promise<void> {
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: '正在读取浏览器 Cookie...', cancellable: false },
    async () => {
      const token = await tryReadCookieFromBrowsers();
      if (!token) {
        const retry = await vscode.window.showWarningMessage(
          '未能从浏览器读取 Cookie。请确认已在 Chrome / Edge / Arc 登录 cursor.com。',
          '改用手动粘贴',
          '打开 Dashboard 登录',
          '取消'
        );
        if (retry === '改用手动粘贴') await setupFromManualInput(context);
        if (retry === '打开 Dashboard 登录') await openDashboard();
        return;
      }
      await storeSessionToken(context, token);
      vscode.window.showInformationMessage('Cursor Usage Pro：已保存登录态，正在刷新用量。');
      await refresh();
    }
  );
}

async function setupFromManualInput(context: vscode.ExtensionContext): Promise<void> {
  const token = await vscode.window.showInputBox({
    title: 'Cursor Usage Pro',
    prompt: '粘贴 WorkosCursorSessionToken（从 cursor.com Cookie 复制）',
    placeHolder: 'user_xxx::eyJhbGciOiJIUzI1NiIs...',
    password: true,
    ignoreFocusOut: true,
    validateInput: (value) => {
      const v = value.trim();
      if (!v) return 'Token 不能为空';
      if (v.length < 20) return 'Token 看起来太短，请确认已完整复制';
      return undefined;
    },
  });
  if (!token?.trim()) return;

  await storeSessionToken(context, token.trim());
  vscode.window.showInformationMessage('Cursor Usage Pro：已保存登录态，正在刷新用量。');
  await refresh();
}

async function showSetupGuide(): Promise<void> {
  const choice = await vscode.window.showInformationMessage(
    '获取 WorkosCursorSessionToken：\n\n' +
    '1. 浏览器打开 cursor.com/dashboard 并登录\n' +
    '2. F12 → Application → Cookies → cursor.com\n' +
    '3. 复制 WorkosCursorSessionToken 的 Value\n' +
    '4. 回到 Cursor 执行「开始配置」→ 手动粘贴\n\n' +
    'Token 仅保存在 `~/.cursor/cursor-usage-pro/`，不会上传。',
    { modal: true },
    '打开 Dashboard',
    '开始配置',
    '打开设置'
  );
  if (choice === '打开 Dashboard') await openDashboard();
  if (choice === '开始配置') await runSetupWizard(extensionContext);
  if (choice === '打开设置') await openSettings();
}

async function clearStoredToken(_context: vscode.ExtensionContext): Promise<void> {
  const confirm = await vscode.window.showWarningMessage(
    '确定清除本机保存的 Cursor 登录态？清除后需重新配置。',
    { modal: true },
    '清除',
    '取消'
  );
  if (confirm !== '清除') return;
  await deleteStoredToken();
  vscode.window.showInformationMessage('Cursor Usage Pro：已清除登录态。');
  await refresh();
}

async function storeSessionToken(_context: vscode.ExtensionContext, token: string): Promise<void> {
  await writeStoredToken(token);
}

async function resolveSessionToken(_context: vscode.ExtensionContext): Promise<string> {
  const fromFile = await readStoredToken();
  if (fromFile) return fromFile;

  if (cfg().autoReadBrowserCookie) {
    return tryReadCookieFromBrowsers();
  }
  return '';
}

async function openSettings() {
  await vscode.commands.executeCommand('workbench.action.openSettings', 'cursorUsagePro');
}

async function openDashboard() {
  await vscode.env.openExternal(vscode.Uri.parse(cfg().dashboardUrl));
}

async function copyDebugJson() {
  if (!lastRawJson) {
    vscode.window.showInformationMessage('Cursor Usage Pro: 暂无 debug JSON，先刷新一次。');
    return;
  }
  await vscode.env.clipboard.writeText(lastRawJson);
  vscode.window.showInformationMessage('Cursor Usage Pro: 已复制最近一次接口 JSON。');
}

async function refresh() {
  const c = cfg();
  try {
    statusItem.text = '$(sync~spin) Cursor';
    const token = await resolveSessionToken(extensionContext);

    if (!token) {
      statusItem.text = '$(account) 配置 Cursor 用量';
      statusItem.command = 'cursorUsagePro.setup';
      statusItem.tooltip = new vscode.MarkdownString(
        '### Cursor Usage Pro\n\n' +
        '尚未配置登录态，无法拉取用量。\n\n' +
        '**点击状态栏** 或执行命令 `Cursor Usage Pro: Setup` 开始配置。\n\n' +
        (os.platform() === 'darwin'
          ? '**macOS 推荐**：自动从浏览器读取 `WorkosCursorSessionToken` Cookie。\n\n'
          : '**手动方式**：从 cursor.com 开发者工具复制 Cookie。\n\n') +
        'Token 保存在 `~/.cursor/cursor-usage-pro/WorkosCursorSessionToken`，不会上传。'
      );
      return;
    }

    statusItem.command = 'cursorUsagePro.openDashboard';

    const raw = await fetchUsageData(c.apiUrl, token);
    lastRawJson = JSON.stringify(raw, null, 2);
    const pools = normalizeUsage(raw);

    if (!pools.length) {
      statusItem.text = '$(warning) Cursor parse';
      statusItem.tooltip = buildDebugTooltip(raw);
      return;
    }

    render(pools, c, raw);
  } catch (err: any) {
    statusItem.text = '$(error) Cursor';
    statusItem.tooltip = buildNetworkErrorTooltip(err);
  }
}

function render(pools: Pool[], c: ReturnType<typeof cfg>, raw: unknown) {
  const auto = findPool(pools, ['auto', 'composer']);
  const api = findPool(pools, ['api', 'usage based']);
  const displayPools = ([auto, api].filter(Boolean) as Pool[]);
  const shown = displayPools.length ? displayPools : pools.slice(0, 2);

  const maxPercent = Math.max(...shown.map(p => p.percent));
  const icon = maxPercent >= c.dangerPercent ? '$(error)' : maxPercent >= c.warningPercent ? '$(warning)' : '$(pulse)';

  statusItem.text = c.compact
    ? `${icon} ${shown.map(p => `${labelOf(p)}:${Math.round(p.percent)}%`).join(' | ')}`
    : `${icon} ${shown.map(shortPoolText).join(' | ')}`;

  statusItem.tooltip = buildTooltip(pools, extractUsageMeta(raw));
}

function labelOf(p: Pool): string {
  const n = p.name.toLowerCase();
  if (n.includes('api')) return 'API';
  if (n.includes('composer') || n.includes('auto')) return 'Auto';
  return p.name.length > 10 ? p.name.slice(0, 10) : p.name;
}

function shortPoolText(p: Pool): string {
  if (p.displayMode === 'percent') {
    return `${labelOf(p)} ${p.percent.toFixed(0)}%`;
  }
  return `${labelOf(p)} ${fmtMoney(p.used)}/${fmtMoney(p.limit)}`;
}

function buildTooltip(pools: Pool[], meta: UsageMeta): vscode.MarkdownString {
  const md = new vscode.MarkdownString(undefined, true);
  md.isTrusted = false;

  if (meta.billingCycleStart && meta.billingCycleEnd) {
    md.appendMarkdown(`**账单周期**  \n`);
    md.appendMarkdown(`${fmtDateTime(meta.billingCycleStart)} → ${fmtDateTime(meta.billingCycleEnd)}  \n`);
    const daysLeft = daysUntil(meta.billingCycleEnd);
    if (daysLeft !== undefined) {
      md.appendMarkdown(daysLeft > 0 ? `剩余 **${daysLeft}** 天\n\n` : `本周期**已结束**\n\n`);
    } else {
      md.appendMarkdown('\n');
    }
  }

  const ordered = [
    findPool(pools, ['auto', 'composer']),
    findPool(pools, ['api']),
    findPool(pools, ['total', 'plan']),
  ].filter(Boolean) as Pool[];

  for (const p of ordered) {
    md.appendMarkdown(`${escapeMd(tooltipLabel(p))}  ${bar(p.percent)} ${p.percent.toFixed(1)}%\n\n`);
  }

  return md;
}

function tooltipLabel(p: Pool): string {
  const n = p.name.toLowerCase();
  if (n.includes('auto') || n.includes('composer')) return 'Auto / Composer';
  if (n.includes('api')) return 'API';
  if (n.includes('total') || n.includes('plan')) return 'Total';
  return p.name;
}

function buildDebugTooltip(raw: unknown): vscode.MarkdownString {
  const md = new vscode.MarkdownString(undefined, true);
  md.appendMarkdown(`### Cursor Usage Pro 解析失败\n\n`);
  md.appendMarkdown(`Cursor 可能改了接口字段。执行命令 \`Cursor Usage Pro: Copy Last Debug JSON\`，把 JSON 发给我，我帮你适配。\n\n`);
  md.appendCodeblock(JSON.stringify(raw, null, 2).slice(0, 6000), 'json');
  return md;
}

function bar(percent: number): string {
  const total = 12;
  const filled = Math.max(0, Math.min(total, Math.round(percent / 100 * total)));
  return '█'.repeat(filled) + '░'.repeat(total - filled);
}

function fmtMoney(n: number): string {
  if (!Number.isFinite(n)) return '$0';
  return `$${Number(n).toFixed(n % 1 === 0 ? 0 : 2)}`;
}

function fmtDateTime(d: Date): string {
  return d.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function parseTimestamp(value: unknown): Date | undefined {
  if (value == null) return undefined;
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value < 1e12 ? value * 1000 : value;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? undefined : d;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const asNum = Number(value);
    if (Number.isFinite(asNum)) {
      const ms = asNum < 1e12 ? asNum * 1000 : asNum;
      const d = new Date(ms);
      if (!Number.isNaN(d.getTime())) return d;
    }
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? undefined : d;
  }
  return undefined;
}

function daysUntil(end: Date): number | undefined {
  const diff = end.getTime() - Date.now();
  if (!Number.isFinite(diff)) return undefined;
  return Math.max(0, Math.ceil(diff / 86_400_000));
}

function extractUsageMeta(raw: unknown): UsageMeta {
  if (!raw || typeof raw !== 'object') return {};
  const r = raw as Record<string, unknown>;
  return {
    billingCycleStart: parseTimestamp(r.billingCycleStart),
    billingCycleEnd: parseTimestamp(r.billingCycleEnd),
  };
}

function escapeMd(s: string): string {
  return s.replace(/[\\`*_{}[\]()#+\-.!|]/g, '\\$&');
}

function findPool(pools: Pool[], keys: string[]): Pool | undefined {
  return pools.find(p => keys.some(k => p.name.toLowerCase().includes(k)));
}

function normalizeUsage(raw: any): Pool[] {
  const pools: Pool[] = [];

  // Cursor 2025+ dashboard: planUsage / individualUsage / spendLimitUsage
  if (raw?.planUsage) pools.push(...poolsFromUsageSection(raw.planUsage, 'cents'));
  if (raw?.individualUsage?.plan) pools.push(...poolsFromUsageSection(raw.individualUsage.plan, detectValueKind(raw.individualUsage.plan)));
  if (raw?.individualUsage?.onDemand) {
    const od = poolFromUsageBlock(raw.individualUsage.onDemand, 'On-Demand', 'cents');
    if (od) pools.push(od);
  }
  if (raw?.teamUsage?.onDemand) {
    const od = poolFromUsageBlock(raw.teamUsage.onDemand, 'Team On-Demand', 'cents');
    if (od) pools.push(od);
  }
  if (raw?.spendLimitUsage) {
    const sl = raw.spendLimitUsage;
    const individual = poolFromUsageBlock(
      { used: sl.individualUsed, limit: sl.individualLimit, remaining: sl.individualRemaining },
      'On-Demand',
      'cents'
    );
    const pooled = poolFromUsageBlock(
      { used: sl.pooledUsed, limit: sl.pooledLimit, remaining: sl.pooledRemaining },
      'Team Pool',
      'cents'
    );
    if (individual) pools.push(individual);
    if (pooled) pools.push(pooled);
  }

  walk(raw, (obj) => {
    const p = poolFromObject(obj);
    if (p) pools.push(p);
  });

  // 常见扁平字段兜底
  const flat = [
    ['Auto', ['autoUsedCents','autoSpendCents','autoUsed','composerUsedCents','composerSpendCents'], ['autoLimitCents','autoIncludedCents','composerLimitCents','composerIncludedCents']],
    ['API', ['apiUsedCents','apiSpendCents','usageBasedUsedCents','thirdPartyApiUsedCents'], ['apiLimitCents','apiIncludedCents','usageBasedLimitCents','thirdPartyApiLimitCents']]
  ] as const;

  for (const [name, usedKeys, limitKeys] of flat) {
    const used = firstNumberDeep(raw, usedKeys as unknown as string[]);
    const limit = firstNumberDeep(raw, limitKeys as unknown as string[]);
    if (used !== undefined && limit !== undefined) pools.push(makePool(name, centsMaybe(used), centsMaybe(limit)));
  }

  return dedupePools(pools)
    .filter(p => p.displayMode === 'percent' || p.limit > 0)
    .sort((a, b) => scorePool(b.name) - scorePool(a.name));
}

type ValueKind = 'cents' | 'raw';

function poolsFromUsageSection(section: any, valueKind: ValueKind): Pool[] {
  const pools: Pool[] = [];
  const limit = firstNumber(section, ['limit', 'includedCents', 'quotaCents']);
  const used = resolveUsed(section, limit);
  const autoPct = firstNumber(section, ['autoPercentUsed']);
  const apiPct = firstNumber(section, ['apiPercentUsed']);
  const totalPct = firstNumber(section, ['totalPercentUsed']);

  if (autoPct !== undefined) {
    pools.push(makePoolFromPercent('Auto / Composer', autoPct));
  }
  if (apiPct !== undefined) {
    pools.push(makePoolFromPercent('API', apiPct));
  }
  if (limit !== undefined && limit > 0 && used !== undefined) {
    pools.push(makePoolFromPlanSpend('Total', used, limit, totalPct, valueKind));
  } else if (totalPct !== undefined && autoPct === undefined && apiPct === undefined) {
    pools.push(makePoolFromPercent('Total', totalPct));
  }

  return pools;
}

function resolveUsed(section: any, limit?: number): number | undefined {
  const includedSpend = firstNumber(section, ['includedSpend', 'totalSpend', 'used', 'spendCents', 'usedCents']);
  if (includedSpend !== undefined) return includedSpend;
  const remaining = firstNumber(section, ['remaining']);
  if (limit !== undefined && remaining !== undefined) return Math.max(0, limit - remaining);
  return undefined;
}

function poolFromUsageBlock(block: any, name: string, valueKind: ValueKind): Pool | undefined {
  const limit = firstNumber(block, ['limit', 'pooledLimit', 'individualLimit']);
  const used = resolveUsed(block, limit);
  if (limit === undefined || limit <= 0 || used === undefined) return undefined;
  return makePoolFromValues(name, used, limit, valueKind);
}

function makePoolFromPercent(name: string, percent: number): Pool {
  const safePercent = Math.max(0, Math.min(999, percent));
  return {
    name,
    used: safePercent,
    limit: 100,
    remaining: Math.max(0, 100 - safePercent),
    percent: safePercent,
    displayMode: 'percent',
  };
}

function makePoolFromPlanSpend(
  name: string,
  usedCents: number,
  limitCents: number,
  totalPercentUsed: number | undefined,
  valueKind: ValueKind
): Pool {
  const used = valueKind === 'cents' ? usedCents / 100 : usedCents;
  const limit = valueKind === 'cents' ? limitCents / 100 : limitCents;
  const pool = makePool(name, used, limit);
  if (totalPercentUsed !== undefined) {
    pool.percent = Math.max(0, Math.min(999, totalPercentUsed));
  }
  return pool;
}

function detectValueKind(section: any): ValueKind {
  if (firstNumber(section, ['includedSpend', 'totalSpend']) !== undefined) return 'cents';
  const limit = firstNumber(section, ['limit']);
  if (limit !== undefined && limit >= 10000) return 'cents';
  return 'raw';
}

function makePoolFromValues(name: string, used: number, limit: number, valueKind: ValueKind): Pool {
  if (valueKind === 'cents') {
    return makePool(name, used / 100, limit / 100);
  }
  return makePool(name, used, limit);
}

function walk(value: any, visit: (obj: any) => void, depth = 0) {
  if (depth > 6 || value == null) return;
  if (Array.isArray(value)) {
    for (const v of value) walk(v, visit, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    visit(value);
    for (const v of Object.values(value)) walk(v, visit, depth + 1);
  }
}

function poolFromObject(item: any): Pool | undefined {
  if (!item || typeof item !== 'object') return undefined;

  const nameValue = item.name ?? item.poolName ?? item.type ?? item.usageType ?? item.displayName ?? item.description ?? item.kind;
  if (!nameValue) return undefined;
  const name = String(nameValue);

  const usedRaw = firstNumber(item, [
    'usedCents', 'spendCents', 'amountCents', 'used',
    'spent', 'currentSpend', 'currentSpendCents', 'usageCents',
    'consumedCents', 'consumed', 'currentUsage', 'currentUsageCents'
  ]);

  const limitRaw = firstNumber(item, [
    'limitCents', 'includedCents', 'quotaCents', 'maxCents',
    'limit', 'included', 'quota', 'allowance', 'capCents', 'cap',
    'totalCents', 'total'
  ]);

  if (usedRaw === undefined || limitRaw === undefined) return undefined;
  return makePool(prettyName(name), centsMaybe(usedRaw), centsMaybe(limitRaw));
}

function prettyName(name: string): string {
  const n = name.toLowerCase();
  if (n.includes('composer') || n.includes('auto')) return 'Auto / Composer';
  if (n.includes('api') || n.includes('usage_based')) return 'API';
  return name;
}

function scorePool(name: string): number {
  const n = name.toLowerCase();
  if (n.includes('auto') || n.includes('composer')) return 100;
  if (n.includes('api')) return 90;
  if (n.includes('total') || n.includes('plan')) return 50;
  return 1;
}

function makePool(name: string, used: number, limit: number): Pool {
  const safeLimit = Math.max(0, limit);
  const remaining = Math.max(0, safeLimit - used);
  const percent = safeLimit > 0 ? Math.min(999, used / safeLimit * 100) : 0;
  return { name, used, limit: safeLimit, remaining, percent, displayMode: 'money' };
}

function centsMaybe(n: number): number {
  if (Number.isInteger(n) && Math.abs(n) >= 1000) return n / 100;
  return n;
}

function firstNumber(obj: any, keys: string[]): number | undefined {
  for (const k of keys) {
    const v = obj?.[k];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  }
  return undefined;
}

function firstNumberDeep(obj: any, keys: string[]): number | undefined {
  let found: number | undefined;
  walk(obj, (o) => {
    if (found !== undefined) return;
    found = firstNumber(o, keys);
  });
  return found;
}

function dedupePools(pools: Pool[]): Pool[] {
  const map = new Map<string, Pool>();
  for (const p of pools) {
    const key = p.name.toLowerCase();
    if (!map.has(key)) map.set(key, p);
  }
  return Array.from(map.values());
}

function normalizeSessionToken(token: string): string {
  const trimmed = token.trim();
  try {
    return decodeURIComponent(trimmed);
  } catch {
    return trimmed;
  }
}

async function fetchUsageData(apiUrl: string, token: string): Promise<unknown> {
  const primary = await fetchJson(apiUrl, token, 'POST');
  if (normalizeUsage(primary).length > 0) return primary;

  const origin = new URL(apiUrl).origin;
  try {
    const summary = await fetchJson(`${origin}/api/usage-summary`, token, 'GET');
    if (normalizeUsage(summary).length > 0) return summary;
    return { ...asRecord(primary), ...asRecord(summary) };
  } catch {
    return primary;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function fetchJson(apiUrl: string, token: string, method: 'GET' | 'POST'): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const body = method === 'POST' ? '{}' : undefined;
    const url = new URL(apiUrl);
    const origin = url.origin;
    const sessionToken = normalizeSessionToken(token);
    const c = cfg();

    const headers: Record<string, string> = {
      'Accept': 'application/json',
      'Cookie': `WorkosCursorSessionToken=${sessionToken}`,
      'User-Agent': 'CursorUsagePro/0.3.2'
    };
    if (method === 'POST') {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(body!));
      headers['Origin'] = origin;
      headers['Referer'] = `${origin}/dashboard`;
    }

    const agent = createRequestAgent(url.hostname, c.forceIPv4);
    const timeoutMs = Math.max(5, c.requestTimeoutSeconds) * 1000;

    const req = https.request({
      method,
      hostname: url.hostname,
      path: url.pathname + url.search,
      headers,
      agent,
      family: c.forceIPv4 ? 4 : undefined,
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
          reject(new Error(`HTTP ${res.statusCode}: ${data.slice(0, 500)}`));
          return;
        }
        try {
          resolve(JSON.parse(data));
        } catch {
          reject(new Error(`Invalid JSON: ${data.slice(0, 500)}`));
        }
      });
    });

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Request timed out after ${timeoutMs / 1000}s`));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function createRequestAgent(hostname: string, forceIPv4: boolean): Agent | undefined {
  const proxyUrl = resolveProxyUrl(hostname);
  if (proxyUrl) {
    try {
      // 延迟加载，避免 VSIX 未打包依赖时扩展无法激活
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { HttpsProxyAgent } = require('https-proxy-agent') as typeof import('https-proxy-agent');
      const httpConfig = vscode.workspace.getConfiguration('http');
      const strictSsl = httpConfig.get<boolean>('proxyStrictSSL', true);
      return new HttpsProxyAgent(proxyUrl, { rejectUnauthorized: strictSsl });
    } catch {
      console.warn('Cursor Usage Pro: https-proxy-agent unavailable, proxy ignored.');
    }
  }
  if (forceIPv4) {
    return new https.Agent({ family: 4 });
  }
  return undefined;
}

function resolveProxyUrl(hostname: string): string | undefined {
  const httpConfig = vscode.workspace.getConfiguration('http');
  const proxySupport = httpConfig.get<string>('proxySupport', 'override');
  if (proxySupport === 'off' || isNoProxyHost(hostname)) {
    return undefined;
  }

  const configuredProxy = httpConfig.get<string>('proxy', '')?.trim();
  if (configuredProxy) {
    return configuredProxy;
  }

  return (
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy
  )?.trim() || undefined;
}

function isNoProxyHost(hostname: string): boolean {
  const entries = (process.env.NO_PROXY || process.env.no_proxy || '')
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean);

  const host = hostname.toLowerCase();
  for (const entry of entries) {
    if (entry === '*') return true;
    if (entry.startsWith('.')) {
      const suffix = entry.slice(1);
      if (host === suffix || host.endsWith(entry)) return true;
      continue;
    }
    if (host === entry || host.endsWith(`.${entry}`)) return true;
  }
  return false;
}

function buildNetworkErrorTooltip(err: unknown): vscode.MarkdownString {
  const message = err instanceof Error ? err.message : String(err);
  const md = new vscode.MarkdownString(undefined, true);
  md.isTrusted = false;
  md.appendMarkdown('### Cursor Usage Pro 刷新失败\n\n');
  md.appendMarkdown(`\`${message}\`\n\n`);

  if (/tls|socket disconnected|ECONNRESET|ETIMEDOUT|ENOTFOUND/i.test(message)) {
    md.appendMarkdown('**常见原因与处理：**\n\n');
    md.appendMarkdown('1. 扩展未走代理：在 Cursor 设置里配置 `http.proxy`（与浏览器/系统代理一致）\n');
    md.appendMarkdown('2. IPv6 问题：开启 `cursorUsagePro.forceIPv4 = true`\n');
    md.appendMarkdown('3. 网络/VPN 不稳定：切换节点或关闭 VPN 后重试\n');
    md.appendMarkdown('4. 公司防火墙拦截：确认终端能访问 `https://cursor.com`\n\n');
    md.appendMarkdown('命令：`Cursor Usage Pro: Refresh`');
  }

  return md;
}

function tryReadCookieFromBrowsers(): Promise<string> {
  if (os.platform() !== 'darwin') return Promise.resolve('');

  const script = String.raw`
import os, sqlite3, tempfile, shutil, sys, glob
names = ["WorkosCursorSessionToken", "cursor_session_token", "__Secure-next-auth.session-token", "next-auth.session-token"]
paths = [
  os.path.expanduser("~/Library/Application Support/Google/Chrome/Default/Cookies"),
  os.path.expanduser("~/Library/Application Support/Google/Chrome/Profile 1/Cookies"),
  os.path.expanduser("~/Library/Application Support/Microsoft Edge/Default/Cookies"),
  os.path.expanduser("~/Library/Application Support/Arc/User Data/Default/Cookies"),
  os.path.expanduser("~/Library/Application Support/BraveSoftware/Brave-Browser/Default/Cookies"),
]
paths += glob.glob(os.path.expanduser("~/Library/Application Support/Google/Chrome/Profile */Cookies"))
for path in paths:
  if not os.path.exists(path): 
    continue
  tmp = tempfile.NamedTemporaryFile(delete=False).name
  try:
    shutil.copy2(path, tmp)
    con = sqlite3.connect(tmp)
    cur = con.cursor()
    for name in names:
      try:
        cur.execute("select value from cookies where host_key like '%cursor.com%' and name=? order by expires_utc desc limit 1", (name,))
        row = cur.fetchone()
        if row and row[0]:
          print(row[0])
          sys.exit(0)
      except Exception:
        pass
    con.close()
  except Exception:
    pass
  finally:
    try: os.remove(tmp)
    except Exception: pass
sys.exit(1)
`;

  return new Promise(resolve => {
    cp.execFile('python3', ['-c', script], { timeout: 5000 }, (err, stdout) => {
      if (err) return resolve('');
      resolve(stdout.trim().split('\n')[0] || '');
    });
  });
}
