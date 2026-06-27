const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { chromium } = require('playwright-core');

process.on('unhandledRejection', error => { throw error; });
process.on('uncaughtException', error => { throw error; });

const WORKDIR = path.resolve(__dirname, '..');
const SESSION_PATH = path.join(WORKDIR, 'work', 'ziniao_webdriver_session.json');
const BASE_DIR = 'C:\\Users\\MY-PC-Roman02\\WPSDrive\\1455403809\\WPS企业云盘\\明洋科技\\团队文档\\系统自动化文件集\\数据';
const DEFAULT_SELLER_CENTRAL_ORIGIN = 'https://sellercentral.amazon.co.uk';
const ACCOUNT_SWITCHER_PATH = '/account-switcher/default/merchantMarketplace?returnTo=%2Freportcentral';
const ROW_SELECTOR = 'tr, [role="row"], kat-table-row, kat-data-table-row';
const DOWNLOAD_DIR_NAME = '_download';
const REPORT_NAME = 'Amazon VAT Transactions Report';
const REPORT_TIMEOUT_MS = Math.max(1, Number(process.env.AMZ_VAT_REPORT_TIMEOUT_MINUTES || 30)) * 60 * 1000;
const DRY_RUN = /^(1|true|yes)$/i.test(process.env.AMZ_VAT_DRY_RUN || '');
let lastAccountProtectionDialogAt = 0;

const STORE_CONFIGS = {
  kka: {
    key: 'kka',
    displayName: 'KKaccessory-UK-EU',
    storeName: process.env.KKA_STORE_NAME || 'KKaccessory-UK-EU',
    email: process.env.AMZ_VAT_KKA_AMAZON_EMAIL || process.env.KKA_AMAZON_EMAIL || process.env.AMZ_VAT_AMAZON_EMAIL || '',
    aliases: ['KKaccessory', 'KKA'],
    defaultMarketplace: 'United Kingdom',
    outputBaseName: 'KKA亚马逊增值税交易报告',
  },
  kk: {
    key: 'kk',
    displayName: 'KK老店',
    storeName: process.env.KK_STORE_NAME || 'KK老店',
    email: process.env.AMZ_VAT_KK_AMAZON_EMAIL || process.env.KK_AMAZON_EMAIL || process.env.AMZ_VAT_AMAZON_EMAIL || '',
    aliases: ['KK老店', 'KK', 'Krone Kalpasmos'],
    defaultMarketplace: process.env.AMZ_VAT_KK_MARKETPLACE || 'United Kingdom',
    outputBaseName: 'KK亚马逊增值税交易报告',
  },
};

const STORE_ORDER = ['kka', 'kk'];
const ONLY_STORE = (process.env.AMZ_VAT_ONLY_STORE || '').trim().toLowerCase();
const REPORT_PAGE_CANDIDATES = [
  '/reportcentral/VAT_TRANSACTION/1',
  '/reportcentral/FULFILLMENT/1',
  '/reportcentral/FULFILLMENT_BY_AMAZON/1',
  '/reportcentral/FBA/1',
  '/reportcentral',
  '/hz/reports/fulfillment',
  '/gp/ssof/reports/search.html',
];

function envValue(name) {
  return process.env[`AMZ_VAT_${name}`] || '';
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function randomInt(min, max) {
  return min + Math.floor(Math.random() * (max - min + 1));
}

function now() {
  return new Date().toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');
}

function timestampForPath() {
  const date = new Date();
  return [
    date.getFullYear(),
    pad2(date.getMonth() + 1),
    pad2(date.getDate()),
    '-',
    pad2(date.getHours()),
    pad2(date.getMinutes()),
    pad2(date.getSeconds()),
  ].join('');
}

function normalizeText(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sanitizeFilename(value) {
  return String(value || '').replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').trim();
}

function log(line) {
  const text = `[${now()}] ${line}`;
  console.log(text);
  fs.mkdirSync(path.join(WORKDIR, 'work'), { recursive: true });
  fs.appendFileSync(path.join(WORKDIR, 'work', 'vat_transactions_run.log'), `${text}\r\n`, 'utf8');
}

async function humanPause(min = 0, max = 2500) {
  await sleep(randomInt(min, max));
}

async function humanClick(page, locator, options = {}) {
  await locator.scrollIntoViewIfNeeded().catch(() => {});
  const box = await locator.boundingBox({ timeout: options.timeout || 10000 });
  if (!box) throw new Error('Cannot click invisible element');
  await humanPause(options.minPause ?? 0, options.maxPause ?? 2500);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: randomInt(8, 16) });
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
}

async function clickKatButtonBySelector(page, selector) {
  return await page.evaluate(sel => {
    const visible = el => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const host = [...document.querySelectorAll(sel)].find(visible);
    if (!host) return false;
    host.scrollIntoView({ block: 'center', inline: 'center' });
    const innerButton = host.shadowRoot?.querySelector('button:not([disabled]), [role="button"]:not([disabled])');
    if (innerButton) {
      innerButton.click();
      return true;
    }
    host.click();
    return true;
  }, selector).catch(() => false);
}

async function gotoDomContentLoaded(page, url) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      return;
    } catch (error) {
      if (attempt === 3) throw error;
      await sleep(2500);
    }
  }
}

function resolveTargetMonth() {
  const year = Number(process.env.AMZ_VAT_TARGET_YEAR);
  const month = Number(process.env.AMZ_VAT_TARGET_MONTH);
  if (year && month >= 1 && month <= 12) return { year, month };
  const today = new Date();
  let y = today.getFullYear();
  let m = today.getMonth();
  if (m === 0) {
    y -= 1;
    m = 12;
  }
  return { year: y, month: m };
}

const TARGET_MONTH = resolveTargetMonth();
const REPORT_YEAR = TARGET_MONTH.year;
const REPORT_MONTH = TARGET_MONTH.month;
const REPORT_MONTH_PADDED = pad2(REPORT_MONTH);
const MONTH_DIR = path.join(BASE_DIR, `${REPORT_YEAR}${REPORT_MONTH_PADDED}国外VAT`);
const DOWNLOAD_DIR = path.join(MONTH_DIR, DOWNLOAD_DIR_NAME);
const COMPLETION_LOG = path.join(MONTH_DIR, 'VAT交易报告下载记录.txt');

function ensureMonthDirs() {
  fs.mkdirSync(MONTH_DIR, { recursive: true });
  fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
}

function ensureLogs() {
  if (!fs.existsSync(COMPLETION_LOG)) {
    fs.writeFileSync(COMPLETION_LOG, '时间\t店铺\t格式\t状态\t文件路径\t说明\r\n', 'utf8');
  }
}

function appendCompletion(store, kind, status, filePath = '', note = '') {
  fs.appendFileSync(COMPLETION_LOG, `${now()}\t${store.displayName}\t${kind}\t${status}\t${filePath}\t${note}\r\n`, 'utf8');
}

function closeZiniaoProcesses() {
  const command = [
    '$names=@("ziniao","ziniaobrowser","ziniao-gateway");',
    'Get-Process -Name $names -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue;',
    'for ($i=0; $i -lt 20; $i++) {',
    '  $remaining=Get-Process -Name $names -ErrorAction SilentlyContinue;',
    '  if (-not $remaining) { exit 0 }',
    '  Start-Sleep -Milliseconds 500',
    '}',
    '$remaining | Select-Object ProcessName,Id,StartTime | Format-Table -AutoSize;',
    'exit 1',
  ].join(' ');
  const result = spawnSync('powershell', ['-NoProfile', '-Command', command], { stdio: 'inherit' });
  if (result.status !== 0) throw new Error('Ziniao browser processes did not fully close');
}

function sessionFingerprintData(session) {
  const target = session?.targetBrowser || {};
  const selector = session?.storeSelector || {};
  const start = session?.startBrowser || {};
  return {
    browserName: target.browserName || target.name || '',
    browserId: String(target.browserId || target.id || selector.browserId || ''),
    browserOauth: String(target.browserOauth || selector.browserOauth || ''),
    browserIp: String(target.browserIp || target.ip || start.browserIp || start.ip || ''),
    siteId: String(target.siteId || ''),
    platformId: String(target.platform_id || target.platformId || ''),
    storeUsername: String(target.store_username || target.storeUsername || ''),
    tags: Array.isArray(target.tags) ? target.tags.join(',') : String(target.tags || ''),
  };
}

function sessionFingerprint(session) {
  return JSON.stringify(sessionFingerprintData(session));
}

function assertDifferentZiniaoDevice(currentKey, currentSession, otherKey, otherSession) {
  const current = sessionFingerprintData(currentSession);
  const other = sessionFingerprintData(otherSession);
  const required = ['browserName', 'browserId', 'browserOauth', 'browserIp', 'siteId', 'storeUsername'];
  const missing = [];
  for (const field of required) {
    if (!current[field]) missing.push(`${currentKey}.${field}`);
    if (!other[field]) missing.push(`${otherKey}.${field}`);
  }
  if (missing.length) throw new Error(`Missing Ziniao device isolation evidence: ${missing.join(', ')}`);

  const mustDiffer = ['browserName', 'browserId', 'browserOauth', 'browserIp', 'siteId', 'storeUsername'];
  const conflicts = mustDiffer.filter(field => current[field] === other[field]);
  if (conflicts.length) {
    throw new Error(`Ziniao device isolation failed for ${currentKey} and ${otherKey}; matching fields: ${conflicts.join(', ')}; evidence=${JSON.stringify({ current, other })}`);
  }
}

function readSession() {
  return JSON.parse(fs.readFileSync(SESSION_PATH, 'utf8'));
}

function runCommand(command, args, env) {
  const result = spawnSync(command, args, {
    cwd: WORKDIR,
    env: { ...process.env, ...env },
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} exited with ${result.status}`);
}

async function connectBrowser() {
  const session = readSession();
  const port = session.startBrowser?.debuggingPort;
  if (!port) throw new Error('Missing debuggingPort in ziniao session');
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
      return { browser, session };
    } catch (error) {
      if (attempt === 5) throw error;
      await sleep(3000);
    }
  }
}

async function pickAutomationPage(context, store) {
  const pages = context.pages();
  for (const page of pages) {
    const url = page.url();
    if (!/^chrome-error:\/\//i.test(url) && (/sellercentral\.amazon\./i.test(url) || /\/ap\/signin|\/ap\/mfa/i.test(url))) {
      log(`${store.displayName}: using existing Amazon tab ${url}`);
      await page.bringToFront().catch(() => {});
      return page;
    }
  }
  const page = await context.newPage();
  log(`${store.displayName}: created a clean Seller Central tab because existing tabs were extension pages`);
  await gotoDomContentLoaded(page, `${DEFAULT_SELLER_CENTRAL_ORIGIN}/reportcentral`);
  return page;
}

async function currentPageSummary(page) {
  return await page.evaluate(() => ({
    url: location.href,
    title: document.title,
    text: document.body.innerText.slice(0, 5000),
    inputs: document.querySelectorAll('input').length,
    buttons: document.querySelectorAll('button').length,
    rows: document.querySelectorAll('tr, [role="row"], kat-table-row, kat-data-table-row').length,
  })).catch(() => ({
    url: page.url(),
    title: '',
    text: '',
    inputs: 0,
    buttons: 0,
    rows: 0,
  }));
}

function isLoginSummary(summary) {
  return /Amazon Sign In|Amazon Sign-In|Two-Step Verification|Choose where to receive or generate the code|\/ap\/signin|\/ap\/mfa/i.test(`${summary.title} ${summary.url} ${summary.text}`);
}

function isServerBusySummary(summary) {
  return /Server Busy/i.test(`${summary.title} ${summary.text}`);
}

async function submitVisibleAmazonInput(page, selector) {
  const input = page.locator(selector).first();
  await input.waitFor({ state: 'visible', timeout: 10000 });
  await humanClick(page, input, { minPause: 0, maxPause: 1200 });
}

async function dumpPageState(page, label, extra = {}) {
  const state = await page.evaluate(() => ({
    url: location.href,
    title: document.title,
    text: document.body.innerText.slice(0, 10000),
    html: document.body.innerHTML.slice(0, 16000),
    inputs: document.querySelectorAll('input').length,
    buttons: document.querySelectorAll('button').length,
    rows: document.querySelectorAll('tr, [role="row"], kat-table-row, kat-data-table-row').length,
  })).catch(() => ({
    url: page.url(),
    title: '',
    text: '',
    html: '',
    inputs: 0,
    buttons: 0,
    rows: 0,
  }));
  const file = path.join(WORKDIR, 'work', `${label}.json`);
  fs.writeFileSync(file, JSON.stringify({ ...extra, capturedAt: now(), ...state }, null, 2), 'utf8');
  if (!extra.skipScreenshot) {
    await page.screenshot({ path: path.join(WORKDIR, 'work', `${label}.png`), fullPage: false, timeout: 5000 }).catch(() => {});
  }
  log(`${label}: saved debug snapshot to ${file}`);
}

async function clickVisibleTextCandidate(page, pattern, options = {}) {
  const source = pattern instanceof RegExp ? pattern.source : String(pattern).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const result = await page.evaluate(reSource => {
    const re = new RegExp(reSource, 'i');
    const nodes = [...document.querySelectorAll('button,a,[role="button"],li,div,span')];
    for (const el of nodes) {
      const text = (el.innerText || el.textContent || el.getAttribute('aria-label') || '').trim();
      if (!text || !re.test(text)) continue;
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      if (!rect.width || !rect.height || style.visibility === 'hidden' || style.display === 'none') continue;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      el.click();
      return { text: text.slice(0, 180), tag: el.tagName };
    }
    return null;
  }, source);
  if (result && options.logText) log(`${options.logText}: ${result.text}`);
  return Boolean(result);
}

async function clickExactVisibleTextCandidate(page, exactText, options = {}) {
  const result = await page.evaluate(textToMatch => {
    const clean = value => String(value || '').replace(/\s+/g, ' ').trim();
    const visible = el => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const nodes = [...document.querySelectorAll('a,button,[role="button"],li,span,div')];
    const candidates = [];
    for (const el of nodes) {
      const text = clean(el.innerText || el.textContent || el.getAttribute('aria-label') || '');
      if (text !== textToMatch || !visible(el)) continue;
      const clickable = el.closest('a,button,[role="button"],li,[onclick]') || el;
      const rect = clickable.getBoundingClientRect();
      const tag = clickable.tagName.toLowerCase();
      const href = clickable.getAttribute('href') || '';
      const role = clickable.getAttribute('role') || '';
      let score = rect.width * rect.height;
      if (/report|tax|vat|download/i.test(href)) score -= 1000000;
      if (tag === 'a' || tag === 'button' || role === 'button') score -= 500000;
      if (tag === 'li') score -= 250000;
      candidates.push({ el, clickable, text, tag, href, role, score });
    }
    candidates.sort((a, b) => a.score - b.score);
    const chosen = candidates[0];
    if (!chosen) return null;
    chosen.clickable.scrollIntoView({ block: 'center', inline: 'center' });
    chosen.clickable.click();
    return {
      text: chosen.text,
      tag: chosen.tag,
      href: chosen.href,
      role: chosen.role,
      score: chosen.score,
    };
  }, exactText).catch(() => null);
  if (result && options.logText) log(`${options.logText}: ${result.text}${result.href ? ` (${result.href})` : ''}`);
  return Boolean(result);
}

async function closeReportsNoise(page) {
  await page.evaluate(() => {
    const pageText = document.body?.innerText || '';
    for (const el of document.querySelectorAll('button,a,[role="button"]')) {
      const text = (el.innerText || el.textContent || el.getAttribute('aria-label') || '').trim().toLowerCase();
      if (['close', 'dismiss', 'not now', 'maybe later', 'skip', 'got it', 'no thanks'].includes(text)) el.click();
      if (text === 'cancel' && /rate this page|feedback subject|how satisfied are you|what is your feedback/i.test(pageText)) el.click();
    }
  }).catch(() => {});
}

async function selectAllowedAmazonAccount(page, store) {
  const email = page.locator('input#ap_email[name="email"]:not([type="hidden"]), input[name="email"]:not([type="hidden"])').first();
  if (!await email.isVisible({ timeout: 2500 }).catch(() => false)) return false;
  await humanClick(page, email, { minPause: 0, maxPause: 1000 });
  await sleep(800);

  const configuredEmail = store.email || envValue('AMAZON_EMAIL') || '';
  if (configuredEmail) {
    const selectedFromNativeSelect = await page.evaluate(emailValue => {
      for (const select of document.querySelectorAll('select')) {
        const option = [...select.options].find(item => item.textContent.includes(emailValue) || item.value.includes(emailValue));
        if (!option) continue;
        select.value = option.value;
        select.dispatchEvent(new Event('input', { bubbles: true }));
        select.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      }
      return false;
    }, configuredEmail).catch(() => false);
    if (selectedFromNativeSelect) return true;

    if (await clickVisibleTextCandidate(page, new RegExp(escapeRegExp(configuredEmail)), { logText: `${store.displayName}: selected saved Amazon email` })) return true;
  }

  const current = (await email.inputValue().catch(() => '')).trim();
  if (current.includes('@')) return true;

  if (!configuredEmail) {
    await sleep(3000);
    const afterWait = (await email.inputValue().catch(() => '')).trim();
    if (afterWait.includes('@')) return true;
  }

  return false;
}

async function clickZiniaoOtpRefreshIfVisible(page) {
  return await clickVisibleTextCandidate(page, /重新获取验证码|获取验证码|验证码|verification|code/i, {
    logText: 'clicked Ziniao verification-code refresh',
  });
}

async function refreshOtpViaZiniaoService(page, previousCode = '') {
  const otp = page.locator('input#auth-mfa-otpcode[name="otpCode"]').first();
  log("waiting for Ziniao OTP service refresh; not clicking Amazon Didn't receive the code?");
  for (let i = 0; i < 24; i += 1) {
    if (await otp.isVisible({ timeout: 1000 }).catch(() => false)) {
      const code = await otp.inputValue().catch(() => '');
      if (/^\d{6,8}$/.test(code) && code !== previousCode) return true;
    }
    if (i === 2 || i === 10) await clickZiniaoOtpRefreshIfVisible(page);
    await sleep(1000);
  }
  return false;
}

async function handleOtp(page) {
  let lastSubmittedCode = '';
  for (let cycle = 1; cycle <= 3; cycle += 1) {
    const authenticator = page.locator('input[type="radio"]').first();
    if (await authenticator.isVisible({ timeout: 1200 }).catch(() => false)) {
      await authenticator.check().catch(async () => {
        await humanClick(page, authenticator, { minPause: 0, maxPause: 800 });
      });
      await submitVisibleAmazonInput(page, 'input[type="submit"]');
      await sleep(900);
    }

    for (let i = 0; i < 16; i += 1) {
      const otp = page.locator('input#auth-mfa-otpcode[name="otpCode"]').first();
      if (await otp.isVisible({ timeout: 1000 }).catch(() => false)) {
        const code = await otp.inputValue().catch(() => '');
        if (/^\d{6,8}$/.test(code) && code !== lastSubmittedCode) {
          log(`OTP autofilled by Ziniao; submitting immediately (cycle ${cycle})`);
          lastSubmittedCode = code;
          await submitVisibleAmazonInput(page, 'input#auth-signin-button[name="mfaSubmit"]');
          await sleep(5000);
          const summary = await currentPageSummary(page);
          if (!/Two-Step Verification|not valid|problem/i.test(summary.text)) return true;
          log('OTP expired or invalid; waiting for Ziniao verification service refresh');
          break;
        }
      }
      await sleep(700);
    }

    const refreshed = await refreshOtpViaZiniaoService(page, lastSubmittedCode);
    if (!refreshed) break;
    await sleep(1200);
  }
  return false;
}

async function handleAmazonLoginIfNeeded(page, store) {
  for (let step = 1; step <= 22; step += 1) {
    const summary = await currentPageSummary(page);
    if (/sellercentral\.amazon\./i.test(summary.url) && !isLoginSummary(summary)) return false;
    if (isServerBusySummary(summary)) {
      log(`${store.displayName}: Amazon Server Busy; reloading current page`);
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
      await sleep(4000);
      continue;
    }
    if (!isLoginSummary(summary)) return false;

    log(`${store.displayName}: handling Amazon login/verification page (step ${step}, ${summary.title || 'no title'})`);

    const email = page.locator('input#ap_email[name="email"]:not([type="hidden"]), input[name="email"]:not([type="hidden"])').first();
    if (await email.isVisible({ timeout: 2500 }).catch(() => false)) {
      const currentEmail = (await email.inputValue().catch(() => '')).trim();
      if (currentEmail.includes('@')) {
        log(`${store.displayName}: Amazon email already filled by Ziniao/browser; clicking Continue`);
      } else {
        const selectedAllowed = await selectAllowedAmazonAccount(page, store);
        const selectedEmail = (await email.inputValue().catch(() => '')).trim();
        if (!selectedAllowed && !selectedEmail.includes('@')) {
          const configuredEmail = store.email || envValue('AMAZON_EMAIL') || '';
          if (configuredEmail) {
            await email.fill('');
            await email.type(configuredEmail, { delay: randomInt(35, 90) });
          } else {
            log(`${store.displayName}: Amazon email is not configured; waiting for Ziniao browser autofill/account selection`);
            await sleep(3000);
          }
        }
      }
      const continueButton = page.locator('input#continue, button:has-text("Continue")').first();
      if (await continueButton.isVisible({ timeout: 3000 }).catch(() => false)) {
        await submitVisibleAmazonInput(page, 'input#continue, button:has-text("Continue")');
        await sleep(2500);
      } else {
        await sleep(2500);
      }
      if (Date.now() - lastAccountProtectionDialogAt < 5000) {
        log(`${store.displayName}: Ziniao account-protection dialog appeared; returning to email chooser`);
        await page.keyboard.press('Escape').catch(() => {});
        await sleep(1500);
      }
      continue;
    }

    const password = page.locator('input#ap_password[name="password"]').first();
    if (await password.isVisible({ timeout: 2500 }).catch(() => false)) {
      const started = Date.now();
      while (Date.now() - started < 12000) {
        if ((await password.inputValue().catch(() => '')).length > 0) break;
        await sleep(300);
      }
      if ((await password.inputValue().catch(() => '')).length === 0) {
        throw new Error(`${store.displayName}: Amazon password was not autofilled; please complete login in the current Ziniao browser and save credentials`);
      }
      await submitVisibleAmazonInput(page, 'input#signInSubmit[type="submit"]');
      await sleep(2500);
      continue;
    }

    if (/Two-Step Verification|Choose where to receive or generate the code|\/ap\/mfa/i.test(`${summary.title} ${summary.url} ${summary.text}`)) {
      const ok = await handleOtp(page);
      if (!ok) throw new Error(`${store.displayName}: OTP did not auto-complete through Ziniao verification service; please complete OTP in the current Ziniao browser`);
      continue;
    }

    await sleep(1200);
  }
  throw new Error(`${store.displayName}: Amazon login/verification page handling timed out`);
}

async function openAccountSwitcher(page, store, options = {}) {
  const origin = options.origin || DEFAULT_SELLER_CENTRAL_ORIGIN;
  const switchUrl = `${origin}${ACCOUNT_SWITCHER_PATH}`;
  await gotoDomContentLoaded(page, switchUrl);
  await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {});
  await handleAmazonLoginIfNeeded(page, store);
  await gotoDomContentLoaded(page, switchUrl);
  await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {});
}

async function selectStoreOnAccountSwitcher(page, store, options = {}) {
  const marketplaceName = options.marketplaceName || store.defaultMarketplace || 'United Kingdom';
  const buttons = page.locator('button.full-page-account-switcher-account-details');
  if (!await buttons.first().isVisible({ timeout: 15000 }).catch(() => false)) return false;

  const marketplaceButton = page.locator('button.full-page-account-switcher-account-details', { hasText: marketplaceName }).first();
  if (!await marketplaceButton.isVisible({ timeout: 5000 }).catch(() => false)) {
    const storeButton = page.locator('button.full-page-account-switcher-account-details').first();
    log(`${store.displayName}: Select an account shows store row first; clicking it before marketplace selection`);
    await humanClick(page, storeButton, { minPause: 0, maxPause: 1200 });
    await sleep(1500);
  }

  const countryButton = page.locator('button.full-page-account-switcher-account-details', { hasText: marketplaceName }).first();
  if (!await countryButton.isVisible({ timeout: 30000 }).catch(() => false)) {
    await dumpPageState(page, `${store.key}_vat_transactions_country_not_visible`, { store: store.displayName, marketplaceName });
    throw new Error(`${store.displayName}: requested marketplace is not visible on Select an account: ${marketplaceName}`);
  }

  await humanClick(page, countryButton);
  const selected = await page.waitForFunction(name => {
    const normalizedName = String(name || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const buttons = [...document.querySelectorAll('button.full-page-account-switcher-account-details')];
    const button = buttons.find(btn => (btn.innerText || btn.textContent || '').toLowerCase().replace(/\s+/g, ' ').trim().includes(normalizedName));
    return button && (
      button.classList.contains('full-page-account-switcher-account-selected')
      || /\(current\)/i.test(button.innerText || button.textContent || '')
    );
  }, marketplaceName, { timeout: 10000 }).then(() => true).catch(() => false);
  if (!selected) {
    await dumpPageState(page, `${store.key}_vat_transactions_country_not_selected`, { store: store.displayName, marketplaceName });
    throw new Error(`${store.displayName}: clicked marketplace row but it did not become selected/current: ${marketplaceName}`);
  }
  await humanPause(300, 800);

  const selectButton = page.locator('button:has-text("Select account")').first();
  await selectButton.waitFor({ state: 'visible', timeout: 10000 });
  const selectEnabled = await selectButton.isEnabled({ timeout: 10000 }).catch(() => false);
  if (!selectEnabled) {
    await dumpPageState(page, `${store.key}_vat_transactions_select_account_disabled`, { store: store.displayName, marketplaceName });
    throw new Error(`${store.displayName}: Select account button is not enabled after selecting marketplace: ${marketplaceName}`);
  }

  await Promise.all([
    page.waitForURL(url => !/account-switcher/.test(url.toString()), { timeout: 60000 }).catch(() => null),
    humanClick(page, selectButton, { minPause: 500, maxPause: 2000 }),
  ]);

  log(`${store.displayName}: selected ${marketplaceName}; waiting 75 seconds for Amazon marketplace redirect to settle`);
  await page.waitForLoadState('domcontentloaded', { timeout: 60000 }).catch(() => {});
  await sleep(75000);
  await handleAmazonLoginIfNeeded(page, store);
  return true;
}

async function clickNavigationText(page, pattern, label) {
  const clicked = await clickVisibleTextCandidate(page, pattern, { logText: label }).catch(() => false);
  if (clicked) {
    await page.waitForLoadState('domcontentloaded', { timeout: 30000 }).catch(() => {});
    await page.waitForLoadState('networkidle', { timeout: 12000 }).catch(() => {});
    await sleep(1500);
  }
  return clicked;
}

async function pageHasVatReportControls(page) {
  return await page.evaluate(reportName => {
    const text = document.body?.innerText || '';
    const hasReportName = new RegExp(reportName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(text);
    const hasKatRequests = Boolean(
      document.querySelector('kat-button[label*="Request .csv Download"], kat-button[value="CSV"]')
      && document.querySelector('kat-button[label*="Request .txt Download"], kat-button[value="TSV"]')
    );
    const hasTextRequests = /Request\s*\.csv\s*Download/i.test(text) && /Request\s*\.txt\s*Download/i.test(text);
    const onVatUrl = /\/reportcentral\/VAT_TRANSACTION\//i.test(location.pathname);
    return hasReportName && (hasKatRequests || hasTextRequests || onVatUrl);
  }, REPORT_NAME).catch(() => false);
}

async function navigateViaSellerCentralUi(page, store) {
  await clickNavigationText(page, /^Menu$/i, `${store.displayName}: opened Seller Central menu`);
  await clickNavigationText(page, /^Reports$/i, `${store.displayName}: opened Reports menu`);
  await clickNavigationText(page, /Fulfilment by Amazon|Fulfillment by Amazon/i, `${store.displayName}: clicked Fulfilment by Amazon`);
  await clickNavigationText(page, /^Tax$/i, `${store.displayName}: opened Tax section`);
  if (await clickExactVisibleTextCandidate(page, REPORT_NAME, { logText: `${store.displayName}: clicked exact Amazon VAT Transactions Report` })) {
    await page.waitForLoadState('domcontentloaded', { timeout: 30000 }).catch(() => {});
    await page.waitForLoadState('networkidle', { timeout: 12000 }).catch(() => {});
    await sleep(2000);
    return;
  }
  await clickNavigationText(page, /Amazon VAT Transactions Report/i, `${store.displayName}: clicked Amazon VAT Transactions Report`);
}

async function enterVatTransactionsReport(page, store, options = {}) {
  const origin = options.origin || DEFAULT_SELLER_CENTRAL_ORIGIN;
  const marketplaceName = options.marketplaceName || store.defaultMarketplace || 'United Kingdom';

  await openAccountSwitcher(page, store, { origin });
  if (/account-switcher/.test((await currentPageSummary(page)).url)) {
    await selectStoreOnAccountSwitcher(page, store, { marketplaceName });
  }

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    for (const candidatePath of REPORT_PAGE_CANDIDATES) {
      const targetUrl = `${origin}${candidatePath}`;
      log(`${store.displayName}: trying Fulfilment Reports candidate ${targetUrl}`);
      await gotoDomContentLoaded(page, targetUrl).catch(() => {});
      await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {});
      await handleAmazonLoginIfNeeded(page, store);
      await closeReportsNoise(page);
      if (await pageHasVatReportControls(page)) {
        log(`${store.displayName}: VAT Transactions Report controls found at ${page.url()}`);
        return;
      }
      if (/account-switcher/.test((await currentPageSummary(page)).url)) {
        await selectStoreOnAccountSwitcher(page, store, { marketplaceName });
      }
    }

    await navigateViaSellerCentralUi(page, store);
    await closeReportsNoise(page);
    if (await pageHasVatReportControls(page)) {
      log(`${store.displayName}: VAT Transactions Report controls found after UI navigation`);
      return;
    }
    await dumpPageState(page, `${store.key}_vat_transactions_navigation_attempt_${attempt}`, { store: store.displayName, attempt });
  }

  throw new Error(`${store.displayName}: unable to enter Amazon VAT Transactions Report page`);
}

function monthNames(month) {
  const date = new Date(Date.UTC(2020, month - 1, 1));
  return [
    date.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' }),
    date.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' }),
  ];
}

function targetMonthLabels() {
  const [longMonth, shortMonth] = monthNames(REPORT_MONTH);
  const lastDay = new Date(Date.UTC(REPORT_YEAR, REPORT_MONTH, 0)).getUTCDate();
  const shortYear = String(REPORT_YEAR).slice(-2);
  return [
    `${longMonth} ${REPORT_YEAR}`,
    `${longMonth}, ${REPORT_YEAR}`,
    `${shortMonth} ${REPORT_YEAR}`,
    `${shortMonth}, ${REPORT_YEAR}`,
    `${REPORT_YEAR}-${REPORT_MONTH_PADDED}`,
    `${REPORT_MONTH_PADDED}/${REPORT_YEAR}`,
    `${REPORT_MONTH}/${REPORT_YEAR}`,
    `${REPORT_YEAR}/${REPORT_MONTH_PADDED}`,
    `${REPORT_YEAR}${REPORT_MONTH_PADDED}`,
    `01/${REPORT_MONTH_PADDED}/${REPORT_YEAR}`,
    `${REPORT_MONTH_PADDED}/01/${REPORT_YEAR}`,
    `${REPORT_YEAR}-${REPORT_MONTH_PADDED}-01`,
    `${lastDay}/${REPORT_MONTH_PADDED}/${REPORT_YEAR}`,
    `${pad2(lastDay)}/${REPORT_MONTH_PADDED}/${REPORT_YEAR}`,
    `${lastDay}/${REPORT_MONTH_PADDED}/${shortYear}`,
    `${pad2(lastDay)}/${REPORT_MONTH_PADDED}/${shortYear}`,
    `${REPORT_MONTH_PADDED}/${lastDay}/${REPORT_YEAR}`,
    `${REPORT_MONTH_PADDED}/${pad2(lastDay)}/${REPORT_YEAR}`,
    `${REPORT_MONTH_PADDED}/${lastDay}/${shortYear}`,
    `${REPORT_MONTH_PADDED}/${pad2(lastDay)}/${shortYear}`,
    `${REPORT_YEAR}-${REPORT_MONTH_PADDED}-${pad2(lastDay)}`,
  ];
}

function rowMatchesTargetMonth(text) {
  const normalized = normalizeText(text);
  return targetMonthLabels().some(label => normalized.includes(normalizeText(label)));
}

async function selectEventMonth(page, store) {
  const labels = targetMonthLabels();
  const selectedKat = await page.evaluate(labelsToTry => {
    const normalize = value => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
    const labels = labelsToTry.map(normalize);
    const dropdowns = [...document.querySelectorAll('kat-dropdown')];
    for (const dropdown of dropdowns) {
      const context = `${dropdown.getAttribute('label') || ''} ${dropdown.getAttribute('name') || ''} ${dropdown.getAttribute('aria-label') || ''}`;
      if (!/event month|month/i.test(context)) continue;
      let options = [];
      try {
        options = JSON.parse(dropdown.getAttribute('options') || '[]');
      } catch {
        options = [];
      }
      const option = options.find(item => labels.some(label => normalize(item.name).includes(label) || normalize(item.value).includes(label)));
      if (!option) continue;
      dropdown.value = option.value;
      dropdown.setAttribute('value', option.value);
      dropdown.dispatchEvent(new Event('input', { bubbles: true }));
      dropdown.dispatchEvent(new Event('change', { bubbles: true }));
      dropdown.dispatchEvent(new CustomEvent('change', { bubbles: true, detail: { value: option.value, name: option.name } }));
      return { text: option.name, value: option.value };
    }
    return null;
  }, labels).catch(() => null);

  if (selectedKat) {
    log(`${store.displayName}: selected Event Month ${selectedKat.text || selectedKat.value}`);
    await sleep(1200);
    return;
  }

  const selectedNative = await page.evaluate(labelsToTry => {
    const normalize = value => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
    const labels = labelsToTry.map(normalize);
    const selects = [...document.querySelectorAll('select')];
    for (const select of selects) {
      const context = `${select.getAttribute('aria-label') || ''} ${select.id || ''} ${select.name || ''} ${select.closest('form,section,div')?.innerText || ''}`;
      if (!/event month|month|date range/i.test(context)) continue;
      const option = [...select.options].find(item => labels.some(label => normalize(item.textContent).includes(label) || normalize(item.value).includes(label)));
      if (!option) continue;
      select.value = option.value;
      select.dispatchEvent(new Event('input', { bubbles: true }));
      select.dispatchEvent(new Event('change', { bubbles: true }));
      return { text: option.textContent, value: option.value };
    }
    for (const select of selects) {
      const option = [...select.options].find(item => labels.some(label => normalize(item.textContent).includes(label) || normalize(item.value).includes(label)));
      if (!option) continue;
      select.value = option.value;
      select.dispatchEvent(new Event('input', { bubbles: true }));
      select.dispatchEvent(new Event('change', { bubbles: true }));
      return { text: option.textContent, value: option.value };
    }
    return null;
  }, labels).catch(() => null);

  if (selectedNative) {
    log(`${store.displayName}: selected Event Month ${selectedNative.text || selectedNative.value}`);
    await sleep(1200);
    return;
  }

  const dropdownClicked = await clickVisibleTextCandidate(page, /Event Month|Select month|Month/i, {
    logText: `${store.displayName}: opened Event Month control`,
  }).catch(() => false);
  if (dropdownClicked) {
    await sleep(800);
    for (const label of labels) {
      if (await clickVisibleTextCandidate(page, new RegExp(escapeRegExp(label)), { logText: `${store.displayName}: selected Event Month` }).catch(() => false)) {
        await sleep(1200);
        return;
      }
    }
  }

  await dumpPageState(page, `${store.key}_event_month_not_selected`, { store: store.displayName, labels });
  throw new Error(`${store.displayName}: unable to select Event Month ${labels[0]}`);
}

async function getTopVatReportRow(page) {
  return await page.evaluate(selector => {
    const visible = el => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const clean = value => String(value || '').replace(/\s+/g, ' ').trim();
    const deepText = el => {
      if (!el) return '';
      const own = [
        el.innerText,
        el.textContent,
        el.getAttribute?.('label'),
        el.getAttribute?.('value'),
        el.getAttribute?.('aria-label'),
        el.getAttribute?.('title'),
      ].filter(Boolean).join(' ');
      const shadow = el.shadowRoot ? clean(el.shadowRoot.textContent || '') : '';
      return clean(`${own} ${shadow}`);
    };
    const rows = [...document.querySelectorAll(selector)];
    for (let domIndex = 0; domIndex < rows.length; domIndex += 1) {
      const row = rows[domIndex];
      if (!visible(row)) continue;
      const text = deepText(row);
      if (!/Amazon VAT Transactions Report/i.test(text)) continue;
      const actionText = [...row.querySelectorAll('button,a,[role="button"],input[type="button"],input[type="submit"],kat-button')]
        .filter(visible)
        .map(el => deepText(el))
        .join(' | ');
      return {
        domIndex,
        text,
        actionText,
        signature: `${text} ${actionText}`.slice(0, 1200),
        isInProgress: /In Progress/i.test(text),
        hasDownload: /Download/i.test(`${text} ${actionText}`),
      };
    }
    return null;
  }, ROW_SELECTOR).catch(() => null);
}

async function clickRequestButton(page, store, kind) {
  const katSelector = kind === 'csv'
    ? 'kat-button[label="Request .csv Download"], kat-button[value="CSV"]'
    : 'kat-button[label="Request .txt Download"], kat-button[value="TSV"]';
  if (await clickKatButtonBySelector(page, katSelector)) {
    log(`${store.displayName}: clicked Request .${kind} Download`);
    return;
  }

  const pattern = kind === 'csv'
    ? /Request\s*\.csv\s*Download/i
    : /Request\s*\.txt\s*Download/i;
  const locator = page.getByText(pattern).first();
  if (await locator.isVisible({ timeout: 5000 }).catch(() => false)) {
    await humanClick(page, locator, { minPause: 500, maxPause: 1800 });
    log(`${store.displayName}: clicked Request .${kind} Download`);
    return;
  }
  const clicked = await clickVisibleTextCandidate(page, pattern, { logText: `${store.displayName}: clicked request button` });
  if (!clicked) {
    await dumpPageState(page, `${store.key}_${kind}_request_button_missing`, { store: store.displayName, kind });
    throw new Error(`${store.displayName}: Request .${kind} Download button is not visible`);
  }
}

async function waitForFreshTopRow(page, store, kind, beforeRow) {
  const started = Date.now();
  while (Date.now() - started < 180000) {
    const top = await getTopVatReportRow(page);
    if (top && (!beforeRow || top.signature !== beforeRow.signature || top.isInProgress)) {
      if (!rowMatchesTargetMonth(top.text)) {
        await dumpPageState(page, `${store.key}_${kind}_fresh_row_month_mismatch`, { store: store.displayName, kind, top });
        throw new Error(`${store.displayName}: newest ${REPORT_NAME} row does not match target month ${REPORT_YEAR}-${REPORT_MONTH_PADDED}`);
      }
      log(`${store.displayName}: newest ${REPORT_NAME} row appeared for .${kind}; status=${top.isInProgress ? 'In Progress' : top.actionText || 'unknown'}`);
      return top;
    }
    await sleep(3000);
  }
  await dumpPageState(page, `${store.key}_${kind}_fresh_row_timeout`, { store: store.displayName, kind, beforeRow });
  throw new Error(`${store.displayName}: no fresh top ${REPORT_NAME} row appeared after requesting .${kind}`);
}

function backupExistingTarget(finalPath) {
  if (!fs.existsSync(finalPath)) return null;
  const backupDir = path.join(path.dirname(finalPath), 'backup', timestampForPath());
  fs.mkdirSync(backupDir, { recursive: true });
  const backupPath = path.join(backupDir, path.basename(finalPath));
  fs.renameSync(finalPath, backupPath);
  return backupPath;
}

async function saveDownloadToFinal(download, finalPath) {
  fs.mkdirSync(path.dirname(finalPath), { recursive: true });
  const tempName = sanitizeFilename(download.suggestedFilename() || `${path.basename(finalPath)}.download`);
  const tempPath = path.join(DOWNLOAD_DIR, `${Date.now()}_${tempName}`);
  await download.saveAs(tempPath);
  const backupPath = backupExistingTarget(finalPath);
  fs.renameSync(tempPath, finalPath);
  return { finalPath, backupPath };
}

async function waitForNewDownloadFile(beforeFiles, timeoutMs = 90000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const current = fs.existsSync(DOWNLOAD_DIR) ? fs.readdirSync(DOWNLOAD_DIR) : [];
    const newFile = current.find(name => !beforeFiles.has(name) && !/\.crdownload$|\.tmp$|\.download$/i.test(name));
    if (newFile) return path.join(DOWNLOAD_DIR, newFile);
    await sleep(1000);
  }
  return null;
}

async function clickDownloadForTopRow(page, store, kind, topRow, finalPath) {
  const row = page.locator(ROW_SELECTOR).nth(topRow.domIndex);
  const downloadControl = row.locator('a:has-text("Download"), button:has-text("Download"), [role="button"]:has-text("Download"), input[value*="Download"]').first();
  const katDownload = row.locator('kat-button[label="Download"]').first();
  const hasKatDownload = await page.evaluate(({ selector, domIndex }) => {
    const visible = el => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const rows = [...document.querySelectorAll(selector)];
    const target = rows[domIndex];
    return Boolean(target && [...target.querySelectorAll('kat-button[label="Download"]')].some(visible));
  }, { selector: ROW_SELECTOR, domIndex: topRow.domIndex }).catch(() => false);
  if (!await downloadControl.isVisible({ timeout: 10000 }).catch(() => false)) {
    if (!hasKatDownload) {
      await dumpPageState(page, `${store.key}_${kind}_download_button_missing`, { store: store.displayName, kind, topRow });
      throw new Error(`${store.displayName}: Download button is not visible on newest .${kind} row`);
    }
  }

  const beforeFiles = new Set(fs.existsSync(DOWNLOAD_DIR) ? fs.readdirSync(DOWNLOAD_DIR) : []);
  const downloadPromise = page.waitForEvent('download', { timeout: 90000 }).catch(() => null);
  if (hasKatDownload) {
    const clicked = await page.evaluate(({ selector, domIndex }) => {
      const visible = el => {
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
      };
      const rows = [...document.querySelectorAll(selector)];
      const target = rows[domIndex];
      if (!target) return false;
      const host = [...target.querySelectorAll('kat-button[label="Download"]')].find(visible);
      if (!host) return false;
      host.scrollIntoView({ block: 'center', inline: 'center' });
      const innerButton = host.shadowRoot?.querySelector('button:not([disabled]), [role="button"]:not([disabled])');
      if (innerButton) {
        innerButton.click();
        return true;
      }
      host.click();
      return true;
    }, { selector: ROW_SELECTOR, domIndex: topRow.domIndex }).catch(() => false);
    if (!clicked) await humanClick(page, katDownload, { minPause: 500, maxPause: 1800 });
  } else {
    await humanClick(page, downloadControl, { minPause: 500, maxPause: 1800 });
  }
  const download = await downloadPromise;
  if (download) return await saveDownloadToFinal(download, finalPath);

  const newFile = await waitForNewDownloadFile(beforeFiles, 90000);
  if (newFile) {
    const backupPath = backupExistingTarget(finalPath);
    fs.renameSync(newFile, finalPath);
    return { finalPath, backupPath };
  }

  await dumpPageState(page, `${store.key}_${kind}_download_missing`, { store: store.displayName, kind, topRow });
  throw new Error(`${store.displayName}: clicking Download did not produce a .${kind} file`);
}

async function waitUntilTopRowDownloadable(page, store, kind, originalTop) {
  const started = Date.now();
  let lastReloadAt = 0;
  while (Date.now() - started < REPORT_TIMEOUT_MS) {
    const top = await getTopVatReportRow(page);
    if (top) {
      if (!rowMatchesTargetMonth(top.text)) {
        await dumpPageState(page, `${store.key}_${kind}_poll_month_mismatch`, { store: store.displayName, kind, top });
        throw new Error(`${store.displayName}: top ${REPORT_NAME} row changed away from target month while waiting for .${kind}`);
      }
      if (top.hasDownload && !top.isInProgress) return top;
      log(`${store.displayName}: .${kind} row still waiting; action/status=${top.actionText || (top.isInProgress ? 'In Progress' : 'unknown')}`);
    }

    await sleep(20000);
    if (Date.now() - lastReloadAt > 60000) {
      lastReloadAt = Date.now();
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
      await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {});
      await closeReportsNoise(page);
      await handleAmazonLoginIfNeeded(page, store);
    }
  }

  await dumpPageState(page, `${store.key}_${kind}_in_progress_timeout`, { store: store.displayName, kind, originalTop });
  throw new Error(`${store.displayName}: .${kind} report did not become downloadable within ${Math.round(REPORT_TIMEOUT_MS / 60000)} minutes`);
}

async function requestAndDownloadReport(page, store, kind) {
  await selectEventMonth(page, store);
  const beforeRow = await getTopVatReportRow(page);
  appendCompletion(store, kind, 'REQUESTING', '', `before=${beforeRow ? beforeRow.signature.slice(0, 200) : 'none'}`);
  await clickRequestButton(page, store, kind);
  const freshTop = await waitForFreshTopRow(page, store, kind, beforeRow);
  const downloadableTop = freshTop.hasDownload && !freshTop.isInProgress
    ? freshTop
    : await waitUntilTopRowDownloadable(page, store, kind, freshTop);
  const finalPath = path.join(MONTH_DIR, `${store.outputBaseName}.${kind}`);
  const saved = await clickDownloadForTopRow(page, store, kind, downloadableTop, finalPath);
  const stat = fs.statSync(saved.finalPath);
  if (!stat.size) throw new Error(`${store.displayName}: downloaded .${kind} file is 0 bytes: ${saved.finalPath}`);
  appendCompletion(store, kind, 'DONE', saved.finalPath, saved.backupPath ? `backup=${saved.backupPath}` : '');
  log(`${store.displayName}: downloaded .${kind} VAT Transactions Report -> ${saved.finalPath}`);
  return saved.finalPath;
}

async function runStore(store) {
  ensureMonthDirs();
  ensureLogs();

  const { browser, session } = await connectBrowser();
  const fingerprint = sessionFingerprint(session);
  fs.writeFileSync(path.join(WORKDIR, 'work', `${store.key}_vat_transactions_session.json`), JSON.stringify({ ...session, fingerprint }, null, 2), 'utf8');
  log(`${store.displayName}: session fingerprint ${fingerprint}`);

  const context = browser.contexts()[0];
  const page = await pickAutomationPage(context, store);
  page.setDefaultTimeout(30000);
  page.on('dialog', async dialog => {
    const message = dialog.message();
    if (/账号保护|account protection|only supports/i.test(message)) lastAccountProtectionDialogAt = Date.now();
    log(`dismissed browser dialog: ${dialog.type()} ${message}`);
    await dialog.dismiss().catch(() => {});
  });

  await enterVatTransactionsReport(page, store);
  await selectEventMonth(page, store);

  if (DRY_RUN) {
    await dumpPageState(page, `${store.key}_vat_transactions_dry_run_ready`, { store: store.displayName });
    log(`${store.displayName}: dry run complete; controls were found and no report was requested`);
    await browser.close().catch(() => {});
    return;
  }

  const results = new Map();
  const failures = [];
  for (const kind of ['csv', 'txt']) {
    try {
      results.set(kind, await requestAndDownloadReport(page, store, kind));
    } catch (error) {
      failures.push({ kind, error });
      appendCompletion(store, kind, 'FAILED_FIRST_PASS', '', error.message || String(error));
      log(`${store.displayName}: first pass .${kind} failed: ${error.message || error}`);
    }
  }

  for (const failure of failures) {
    if (results.has(failure.kind)) continue;
    try {
      log(`${store.displayName}: retrying .${failure.kind} after first pass failure`);
      results.set(failure.kind, await requestAndDownloadReport(page, store, failure.kind));
    } catch (error) {
      appendCompletion(store, failure.kind, 'FAILED', '', error.message || String(error));
      await dumpPageState(page, `${store.key}_${failure.kind}_retry_failed`, { store: store.displayName, kind: failure.kind });
      log(`${store.displayName}: retry .${failure.kind} failed: ${error.message || error}`);
    }
  }

  await browser.close().catch(() => {});

  const missing = ['csv', 'txt'].filter(kind => !results.has(kind));
  if (missing.length) throw new Error(`${store.displayName}: missing VAT Transactions Report downloads: ${missing.join(', ')}`);
}

async function orchestrate() {
  const sessions = new Map();
  const storeOrder = ONLY_STORE ? STORE_ORDER.filter(key => key === ONLY_STORE) : STORE_ORDER;
  if (!storeOrder.length) throw new Error(`Unknown AMZ_VAT_ONLY_STORE: ${ONLY_STORE}`);
  for (const key of storeOrder) {
    const store = STORE_CONFIGS[key];
    const maxAttempts = Number(process.env.AMZ_VAT_STORE_RETRIES || 2);
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        log(`starting VAT Transactions Report store: ${store.displayName} (attempt ${attempt}/${maxAttempts})`);
        closeZiniaoProcesses();
        await sleep(2500);
        runCommand('python', [path.join(WORKDIR, 'work', 'ziniao_webdriver_probe.py')], { AMZ_VAT_STORE: key });
        const session = readSession();
        for (const [otherKey, otherSession] of sessions.entries()) {
          if (otherKey === key) continue;
          assertDifferentZiniaoDevice(key, session, otherKey, otherSession);
        }
        sessions.set(key, session);
        await runStore(store);
        closeZiniaoProcesses();
        log(`finished VAT Transactions Report store: ${store.displayName}`);
        break;
      } catch (error) {
        closeZiniaoProcesses();
        if (attempt >= maxAttempts) throw error;
        log(`${store.displayName}: attempt ${attempt} failed, retrying with a fresh Purple Bird session: ${error.message || error}`);
        await sleep(5000);
      }
    }
  }
  log('completed VAT Transactions Report for all stores');
}

orchestrate().catch(error => {
  log(`failed: ${error.stack || error.message || error}`);
  process.exitCode = 1;
});
