const { chromium } = require('playwright');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { anonymizeProxy, closeAnonymizedProxy } = require('proxy-chain');

const EMAIL = process.env.ACL_EMAIL;
const PASSWORD = process.env.ACL_PASSWORD;
const TG_BOT_TOKEN = process.env.TG_BOT_TOKEN;
const TG_CHAT_ID = process.env.TG_CHAT_ID;
const PROXY_URL = process.env.PROXY_URL;
const HEADLESS = (process.env.HEADLESS || 'false').toLowerCase() === 'true';
const BASE_URL = 'https://dash.aclclouds.com';
// Cap 验证码默认接口，登录页会从站点配置里再读一次，读不到就用这个兜底
const DEFAULT_CAP_ENDPOINT = 'https://cap.aclclouds.com/235a82a3e3/';
const CAP_SOLVE_TIMEOUT_MS = 90000;
const LOGIN_TIMEOUT_MS = 120000;

function log(...args) {
  console.log(...args);
}

async function notify(message, photoPath) {
  if (!TG_BOT_TOKEN || !TG_CHAT_ID) return;
  if (photoPath && fs.existsSync(photoPath)) {
    const boundary = '----FB' + Math.random().toString(36).slice(2);
    const fileData = fs.readFileSync(photoPath);
    const body = `--${boundary}\r\nContent-Disposition: form-data; name="chat_id"\r\n\r\n${TG_CHAT_ID}\r\n--${boundary}\r\nContent-Disposition: form-data; name="caption"\r\n\r\n${message}\r\n--${boundary}\r\nContent-Disposition: form-data; name="photo"; filename="err.png"\r\nContent-Type: image/png\r\n\r\n` + fileData.toString('binary') + `\r\n--${boundary}--\r\n`;
    await new Promise((resolve) => {
      const req = https.request(`https://api.telegram.org/bot${TG_BOT_TOKEN}/sendPhoto`, { method: 'POST', headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` } }, (res) => { let d=''; res.on('data',c=>d+=c); res.on('end',()=>{console.log('[TG] Photo sent');resolve(d);}); });
      req.on('error', (e) => { console.log('[TG] photo error', e.message); resolve(); });
      req.write(body, 'binary'); req.end();
    });
  }
  const body = JSON.stringify({ chat_id: TG_CHAT_ID, text: message, parse_mode: 'HTML' });
  await new Promise((resolve) => {
    const req = https.request(`https://api.telegram.org/bot${TG_BOT_TOKEN}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' } }, (res) => { let d=''; res.on('data',c=>d+=c); res.on('end',()=>{console.log('[TG] Notification sent');resolve(d);}); });
    req.on('error', (e) => { console.log('[TG] notify error', e.message); resolve(); });
    req.write(body); req.end();
  });
}

// 根据出口 IP 推断时区（Cloudflare / 风控会比对 IP 地理和浏览器时区）
async function detectTimezone() {
  if (process.env.BROWSER_TIMEZONE) return process.env.BROWSER_TIMEZONE;
  const sources = [
    { url: 'https://ipwho.is/', pick: (j) => j && j.timezone && j.timezone.id },
    { url: 'https://ipapi.co/json/', pick: (j) => j && j.timezone },
  ];
  for (const src of sources) {
    try {
      const data = await new Promise((resolve, reject) => {
        const req = https.get(src.url, { timeout: 8000, headers: { 'User-Agent': 'curl/8.0' } }, (res) => {
          let d = ''; res.on('data', c => d += c); res.on('end', () => resolve(d));
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
      });
      const tz = src.pick(JSON.parse(data));
      if (tz) return tz;
    } catch (e) {
      log(`  [tz] ${src.url} failed: ${e.message}`);
    }
  }
  return undefined;
}

// 人类化鼠标轨迹：分步曲线移动 + 轻微抖动
async function humanMove(page, x, y) {
  const from = { x: 40 + Math.random() * 200, y: 40 + Math.random() * 200 };
  await page.mouse.move(from.x, from.y);
  const steps = 18 + Math.floor(Math.random() * 12);
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const ease = t * t * (3 - 2 * t);
    const cx = from.x + (x - from.x) * ease + Math.sin(t * Math.PI) * (Math.random() * 30 - 15);
    const cy = from.y + (y - from.y) * ease + Math.sin(t * Math.PI) * (Math.random() * 30 - 15);
    await page.mouse.move(cx, cy);
    await page.waitForTimeout(8 + Math.random() * 12);
  }
  await page.mouse.move(x, y);
  await page.waitForTimeout(150 + Math.random() * 250);
}

// 触发页面上的 mousemove/keydown 等“真人活动”事件（Cap invisible widget 依赖这些事件启动求解）
async function humanActivity(page) {
  const vp = page.viewportSize() || { width: 1366, height: 850 };
  for (let i = 0; i < 3; i++) {
    await humanMove(page, 80 + Math.random() * (vp.width - 160), 80 + Math.random() * (vp.height - 160));
  }
  await page.keyboard.press('Tab').catch(() => {});
  await page.keyboard.press('Shift').catch(() => {});
}

async function readCapEndpoint(page) {
  try {
    const ep = await page.evaluate(() => {
      try {
        const el = document.getElementById('client-bootstrap-data');
        if (el) {
          const j = JSON.parse(el.textContent);
          const ep = j?.siteConfiguration?.recaptcha?.apiEndpoint;
          if (ep) return ep;
        }
      } catch (e) {}
      const w = document.querySelector('cap-widget');
      return w ? w.getAttribute('data-cap-api-endpoint') || w.getAttribute('apiendpoint') : null;
    });
    if (ep) return ep;
  } catch (e) {}
  return DEFAULT_CAP_ENDPOINT;
}

async function waitForCapToken(page, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await page.evaluate(() => {
      const el = document.querySelector('input[name="cap-token"]');
      if (el && el.value && el.value.length > 10) return { token: el.value };
      const err = document.querySelector('.auth-captcha-error, .cap-invisible-error');
      return { token: '', error: err ? err.innerText.trim() : '' };
    });
    if (state.token) return state.token;
    if (state.error) {
      // 验证码组件报错时尝试重新加载页面重试
      throw new Error(`Captcha widget error: ${state.error}`);
    }
    await page.waitForTimeout(500);
  }
  throw new Error('Timeout waiting for captcha token (cap-token empty)');
}

// 通过页面内的 Cap 库直接求一个 token（用于续期接口要求 captcha_token 的场景）
async function solveCapToken(page, apiEndpoint) {
  const token = await page.evaluate(async (endpoint) => {
    try {
      if (!window.Cap) return { error: 'window.Cap not available' };
      const cap = new window.Cap({ apiEndpoint: endpoint });
      const res = await cap.solve();
      if (res && res.token) return { token: res.token };
      return { error: JSON.stringify(res) };
    } catch (e) {
      return { error: e.message || String(e) };
    }
  }, apiEndpoint);
  if (token.token) return token.token;
  throw new Error(`Cap solve failed: ${token.error}`);
}

async function apiFetch(page, url, options = {}) {
  return page.evaluate(async ({ url, method, body }) => {
    const csrfMeta = document.querySelector('meta[name="csrf-token"]');
    const metaToken = csrfMeta ? csrfMeta.getAttribute('content') : '';
    let xsrf = '';
    try {
      const m = document.cookie.match(/(?:^|;\s*)XSRF-TOKEN=([^;]+)/);
      if (m) xsrf = decodeURIComponent(m[1]);
    } catch (e) {}
    const headers = {
      'Accept': 'application/json',
      'X-Requested-With': 'XMLHttpRequest',
    };
    if (metaToken) headers['X-CSRF-TOKEN'] = metaToken;
    if (xsrf) headers['X-XSRF-TOKEN'] = xsrf;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const r = await fetch(url, {
      method: method || 'GET',
      headers,
      credentials: 'include',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let data;
    try { data = JSON.parse(text); } catch (e) { data = text; }
    return { status: r.status, data };
  }, { url, method: options.method, body: options.body });
}

async function renewServer(page, server, capEndpoint) {
  const id = server.identifier || server.uuid;
  const body = {
    idempotency_key: `${id}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
    balance_choice: true,
  };
  let resp = await apiFetch(page, `/api/client/servers/${encodeURIComponent(id)}/upgrade/renew`, { method: 'POST', body });
  // 需要验证码时求一个 Cap token 再重试
  if (resp.status === 403 && resp.data && resp.data.code === 'captcha_required') {
    log('  [renew] captcha required, solving Cap...');
    const token = await solveCapToken(page, capEndpoint);
    resp = await apiFetch(page, `/api/client/servers/${encodeURIComponent(id)}/upgrade/renew`, {
      method: 'POST', body: { ...body, captcha_token: token },
    });
  }
  return resp;
}

async function main() {
  log('=== ACLClouds Auto-Renew ===');
  log(`Time: ${new Date().toISOString()}`);

  if (!EMAIL || !PASSWORD) {
    log('Missing ACL_EMAIL / ACL_PASSWORD');
    process.exit(1);
  }

  let localProxyUrl = null;
  if (PROXY_URL) {
    log('[0] Starting proxy tunnel...');
    localProxyUrl = await anonymizeProxy(PROXY_URL);
    log(`  Proxy: ${localProxyUrl}`);
  }

  const timezone = await detectTimezone();
  log(`[0] Timezone: ${timezone || '(browser default)'}`);

  const launchOptions = {
    // 默认有头模式：Cloudflare/风控对 headless 更敏感（见 bot-hosting 修复经验）
    headless: HEADLESS,
    args: ['--disable-blink-features=AutomationControlled', '--no-sandbox'],
  };
  if (localProxyUrl) launchOptions.proxy = { server: localProxyUrl };

  const browser = await chromium.launch(launchOptions);
  const context = await browser.newContext({
    locale: 'en-US',
    viewport: { width: 1366, height: 850 },
    ...(timezone ? { timezoneId: timezone } : {}),
  });
  // 去掉 webdriver 标记（轻微降特征）
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  });
  const page = await context.newPage();

  let capEndpoint = DEFAULT_CAP_ENDPOINT;
  let loginResponse = null;

  page.on('response', async (response) => {
    const url = response.url();
    if (url.includes('/auth/login') && response.request().method() === 'POST') {
      loginResponse = response;
      try {
        const body = await response.json();
        log(`  [API] POST /auth/login => ${response.status()}: ${JSON.stringify(body).slice(0, 500)}`);
      } catch (e) {
        log(`  [API] POST /auth/login => ${response.status()} (non-JSON)`);
      }
    }
  });

  try {
    log('[1] Loading login page...');
    await page.goto(`${BASE_URL}/auth/login`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#username', { timeout: 45000 });
    await page.waitForTimeout(1000);
    capEndpoint = await readCapEndpoint(page);
    log(`  Cap endpoint: ${capEndpoint}`);

    log('[2] Filling credentials...');
    await page.fill('#username', EMAIL);
    await page.fill('#password', PASSWORD);

    log('[3] Triggering captcha (invisible Cap PoW)...');
    await humanActivity(page);
    try {
      const token = await waitForCapToken(page, CAP_SOLVE_TIMEOUT_MS);
      log(`  Captcha token ready (len=${token.length})`);
    } catch (e) {
      log(`  [3b] Captcha first attempt failed: ${e.message} - reloading and retrying`);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#username', { timeout: 45000 });
      await page.fill('#username', EMAIL);
      await page.fill('#password', PASSWORD);
      await humanActivity(page);
      const token = await waitForCapToken(page, CAP_SOLVE_TIMEOUT_MS);
      log(`  Captcha token ready on retry (len=${token.length})`);
    }

    log('[4] Signing in...');
    const submit = page.locator('button.auth-submit-btn, button[type="submit"]').first();
    loginResponse = null;
    await humanMove(page, ...(await (async () => {
      const b = await submit.boundingBox();
      return b ? [b.x + b.width / 2, b.y + b.height / 2] : [683, 500];
    })()));
    await submit.click();
    // 等待登录请求响应
    const t0 = Date.now();
    while (!loginResponse && Date.now() - t0 < 20000) {
      await page.waitForTimeout(300);
    }
    if (!loginResponse) {
      log('  No POST /auth/login response captured');
    } else {
      log(`  Login response: ${loginResponse.status()}`);
    }

    await page.waitForTimeout(2500);
    let currentUrl = page.url();
    log(`  Current URL: ${currentUrl}`);

    const onLogin = currentUrl.includes('/auth/login');
    if (onLogin) {
      const screenshotPath = path.join(os.tmpdir(), 'acl_login_error.png');
      await page.screenshot({ path: screenshotPath, fullPage: true });
      const bodyText = await page.evaluate(() => document.body.innerText);
      log(`  Page text: ${bodyText.substring(0, 500)}`);
      throw new Error(`Login failed - still on login page: ${bodyText.substring(0, 200).replace(/\s+/g, ' ')}`);
    }
    if (currentUrl.includes('/auth/login/checkpoint') || currentUrl.includes('two-factor') || currentUrl.includes('2fa')) {
      await notify(`⚠️ ACLClouds 需要 2FA/邮箱验证，脚本无法自动完成\nURL: ${currentUrl}`);
      throw new Error('2FA / checkpoint required');
    }

    log('[OK] Logged in!');
    await page.waitForTimeout(1500);

    // 登录后再读一次 Cap endpoint（登录后页面也可能有站点配置）
    capEndpoint = (await readCapEndpoint(page)) || capEndpoint;

    log('[5] Fetching servers...');
    const serversResp = await apiFetch(page, '/api/client');
    if (serversResp.status !== 200 || (serversResp.data && serversResp.data.errors)) {
      await notify(`❌ ACLClouds API Error: ${JSON.stringify(serversResp.data).slice(0, 300)}`);
      process.exit(1);
    }
    const raw = serversResp.data;
    log(`  /api/client raw: ${JSON.stringify(raw).slice(0, 600)}`);
    const servers = Array.isArray(raw?.data) ? raw.data.map((s) => s.attributes || s) : [];
    log(`[5] Found ${servers.length} server(s)`);

    const results = [];
    for (const server of servers) {
      const identifier = server.identifier || server.uuid;
      const name = server.name || identifier;
      const can_renew = server.can_renew;
      const expires_at = server.expires_at;
      log(`\n--- ${name} (${identifier}) ---`);
      log(`  Expires: ${expires_at} | Can renew: ${can_renew}`);

      if (!can_renew) {
        log('  ⏳ Not available yet');
        results.push(`⏳ ${name}: Not available yet (expires: ${expires_at})`);
        continue;
      }

      log('  [RENEWING]...');
      let resp;
      try {
        resp = await renewServer(page, server, capEndpoint);
      } catch (e) {
        log(`  Error: ${e.message}`);
        results.push(`⚠️ ${name}: ${e.message}`);
        continue;
      }
      const status = resp.status;
      const data = resp.data || {};
      log(`  Response (${status}): ${JSON.stringify(data).slice(0, 400)}`);

      if (status >= 200 && status < 300) {
        if (data.requires_payment && data.checkout_url) results.push(`💰 ${name}: Requires payment`);
        else results.push(`✅ ${name}: Renewed!`);
      } else if (data.error === 'renewal_not_available') {
        const wait = data.hours_remaining ? `${data.hours_remaining}h` : data.days_remaining ? `${data.days_remaining}d` : '';
        results.push(`⏳ ${name}: Not available yet${wait ? ' (' + wait + ')' : ''}`);
      } else if (data.requires_payment) {
        results.push(`💰 ${name}: Requires payment`);
      } else {
        results.push(`⚠️ ${name}: ${data.error || data.detail || data.message || 'HTTP ' + status}`);
      }
    }

    // 新版 hosting apps（免费 bot 托管项目）续期：订阅里 kind=hosting 且可续期的项目
    try {
      const subsResp = await apiFetch(page, '/api/client/credits/subscriptions');
      log(`  /credits/subscriptions status: ${subsResp.status}`);
      const subs = subsResp.status === 200
        ? (Array.isArray(subsResp.data?.subscriptions) ? subsResp.data.subscriptions
          : Array.isArray(subsResp.data?.data) ? subsResp.data.data
          : Array.isArray(subsResp.data) ? subsResp.data : [])
        : [];
      log(`[6] Found ${subs.length} subscription(s)`);
      if (!subs.length) log(`  subscriptions raw: ${JSON.stringify(subsResp.data).slice(0, 800)}`);
      for (const sub of subs) {
        log(`  - ${sub.name || sub.id || '?'} | kind=${sub.kind} category=${sub.category} model=${sub.model} can_renew=${sub.can_renew} renew_opens_at=${sub.renew_opens_at} expires_at=${sub.expires_at} service_id=${sub.service_id} has_subscription=${sub.has_subscription} suspended=${sub.suspended}`);
      }
      const renewables = subs.filter((s) => s && s.can_renew === true && s.service_id);
      for (const app of renewables) {
        const id = app.service_id;
        log(`\n--- [hosting] ${app.name || id} ---`);
        const r = await apiFetch(page, `/api/client/hosting/apps/${encodeURIComponent(id)}/renew`, { method: 'POST', body: {} });
        log(`  Response (${r.status}): ${JSON.stringify(r.data).slice(0, 300)}`);
        if (r.status >= 200 && r.status < 300) results.push(`✅ ${app.name || id}: Renewed!`);
        else if (r.data && r.data.error === 'renewal_not_available') results.push(`⏳ ${app.name || id}: Not available yet`);
        else results.push(`⚠️ ${app.name || id}: ${r.data?.error || r.data?.detail || r.data?.message || 'HTTP ' + r.status}`);
      }
      const notYet = subs.filter((s) => s && s.can_renew !== true && s.renew_opens_at && s.service_id);
      for (const app of notYet) {
        results.push(`⏳ ${app.name || app.service_id}: Not available yet (opens: ${app.renew_opens_at})`);
      }
      // 额外诊断：hosting 概览接口（帮助确认字段结构）
      try {
        const h = await apiFetch(page, '/api/client/hosting');
        log(`  /api/client/hosting status=${h.status} body=${JSON.stringify(h.data).slice(0, 500)}`);
      } catch (e) {}
    } catch (e) {
      log(`[6] hosting apps check skipped: ${e.message}`);
    }

    const now = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
    await notify(`☁️ <b>ACLClouds Auto-Renew</b>\n⏰ ${now}\n\n${results.join('\n') || '无服务器'}`);
    log('\n=== Summary ===');
    results.forEach(r => log(r));
    log('\n=== Done ===');

  } catch (err) {
    console.error('Error:', err.message);
    try {
      const p = path.join(os.tmpdir(), 'acl_error.png');
      await page.screenshot({ path: p, fullPage: true });
      await notify(`❌ ACLClouds Error: ${err.message}`, p);
    } catch (e) {}
    process.exitCode = 1;
  } finally {
    await browser.close().catch(() => {});
    if (localProxyUrl) await closeAnonymizedProxy(localProxyUrl).catch(() => {});
  }
}

main();
