// Jason精选小店·舜泰零食分装 — 独立网站后端
// 零依赖 Node.js（内置 http + JSON 文件数据库，原子写入）。Node >= 18。
// 环境变量：PORT（默认3000）、ADMIN_PASSWORD（店主后台密码，务必修改）、
//           SESSION_SECRET（会话签名密钥，建议随机长字符串）、DATA_DIR（数据目录，默认 ./data）
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const seed = require('./seed');

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'changeme123';
const SESSION_SECRET = process.env.SESSION_SECRET || ADMIN_PASSWORD + '-session';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const PUBLIC_DIR = path.join(__dirname, 'public');

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// ---------- 数据库（JSON 文件，原子写入） ----------
let db;
function loadDb() {
  if (fs.existsSync(DB_FILE)) {
    db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    // 兼容旧数据：补齐后来新增的设置项
    db.settings = { ...seed.settings, ...db.settings };
    if (typeof db.settings.wechatQr !== 'string') db.settings.wechatQr = '';
    if (typeof db.settings.pickupLocation !== 'string' || !db.settings.pickupLocation) {
      db.settings.pickupLocation = seed.settings.pickupLocation;
    }
    if (!isValidWebhookUrl(db.settings.orderWebhookUrl)) db.settings.orderWebhookUrl = '';
    if (typeof db.settings.notice === 'string') {
      // 自提改为与配送同一门槛：旧公告里的“自提不限金额”迁移为起订文案
      db.settings.notice = db.settings.notice
        .replace(/自提免费不限金额/g, `自提¥${db.settings.minOrder}起订`)
        .replace(/自提不限金额/g, `自提¥${db.settings.minOrder}起订`)
        .replace(/自提（不限金额）/g, `自提（¥${db.settings.minOrder}起订）`);
      if (!db.settings.notice.includes('起订')) {
        db.settings.notice += `配送与自提均¥${db.settings.minOrder}起订。`;
      }
    }
    db.settings.unpaidCancelMinutes = normalizeUnpaidMinutes(db.settings.unpaidCancelMinutes);
    if (typeof db.settings.notice === 'string' && !db.settings.notice.includes('非质量问题不退不换')) {
      db.settings.notice += '小本生意，非质量问题不退不换。';
    }
    // 已知成本价迁移（只跑一次）：按 seed 里已确认的成本补齐现有商品规格，
    // 之后店主在后台改/清空成本不会被覆盖。鸭掌分装包数未定，seed 未填成本。
    if (!db.costSeededV1) {
      const known = new Map(seed.products.map((sp) => [sp.name,
        new Map(sp.specs.filter((x) => x.costPrice !== undefined).map((x) => [x.label, x.costPrice]))]));
      for (const prod of db.products || []) {
        const byLabel = known.get(prod.name);
        if (!byLabel) continue;
        for (const spec of prod.specs || []) {
          if (spec.costPrice === undefined && byLabel.has(spec.label)) spec.costPrice = byLabel.get(spec.label);
        }
      }
      db.costSeededV1 = true;
    }
    // 整箱/整包原装规格去掉具体数量（如“约78小包”），只保留“（未拆）”，价格/成本不变；只跑一次
    if (!db.wholePackCountRemovedV1) {
      for (const prod of db.products || []) {
        for (const spec of prod.specs || []) {
          if (typeof spec.label === 'string' && /原装/.test(spec.label)) {
            spec.label = spec.label.replace(/（约?\d+(?:小包|包|卷|根|粒|块|支|袋|瓶)·未拆）/g, '（未拆）');
          }
        }
      }
      db.wholePackCountRemovedV1 = true;
    }
    // 尝鲜套餐引流款限购迁移：现有线上商品补每单限购1套（后台可改/取消）
    for (const p of db.products || []) {
      if (p.name === '尝鲜套餐' && p.maxPerOrder === undefined) p.maxPerOrder = 1;
    }
    // 开卖前文案一致性迁移（只跑一次，之后店主后台修改不被覆盖）：
    // 1) 公告旧付款说法“微信确认后再付款”改为现行扫码付款流程
    // 2) 内部标签“利润款”改为顾客可见的“洗护优选”
    // 3) 空描述按 seed 补齐（黑金/组合装）；尝鲜套餐描述补每单限购
    // 4) 混搭分享装内容未定，先下架，店主写清内容后可在后台重新上架
    if (!db.launchCopyFixV1) {
      if (typeof db.settings.notice === 'string') {
        db.settings.notice = db.settings.notice.replace(
          /下单后店主微信确认，确认后再付款。?/g,
          '下单后请尽快扫码付款，备注订单号；超时未付款订单自动取消。');
      }
      const seedByName = new Map(seed.products.map((sp) => [sp.name, sp]));
      for (const p of db.products || []) {
        if (p.tag === '利润款') p.tag = '洗护优选';
        const sp = seedByName.get(p.name);
        if (sp && (!p.desc || !String(p.desc).trim()) && sp.desc) p.desc = sp.desc;
        if (p.name === '尝鲜套餐' && p.desc && !p.desc.includes('限购')) {
          p.desc = p.desc.replace(/。?$/, '。每单限购1套。');
        }
        if (p.name === '混搭分享装') p.onShelf = false;
      }
      db.launchCopyFixV1 = true;
    }
    // 兼容旧数据：单图 image 迁移为多图 images（第一张为封面）
    for (const p of db.products || []) {
      p.images = normalizeImages(p.images, p.image);
      p.image = p.images[0] || null;
    }
  } else {
    db = {
      settings: { ...seed.settings },
      products: seed.products.map((p, i) => ({ id: 'p' + (i + 1), ...p })),
      orders: [],
      nextOrderNo: 1001,
      costSeededV1: true, // seed 已带已知成本价
      wholePackCountRemovedV1: true, // seed 整箱规格已无具体数量
      launchCopyFixV1: true, // seed 文案已一致，混搭分享装默认下架
    };
    saveDb();
  }
}
function saveDb() {
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_FILE); // 原子替换，避免写一半损坏
}
loadDb();

// ---------- 工具 ----------
const sendJson = (res, code, obj) => {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
};
// 是否 HTTPS（Railway 等反向代理通过 x-forwarded-proto 告知）
const isHttps = (req) => req.socket.encrypted ||
  String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
// 客户端 IP：取 x-forwarded-for 最后一项（可信代理追加的真实 IP，防伪造绕过限流）
function clientIp(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  return xff.length ? xff[xff.length - 1] : (req.socket.remoteAddress || 'unknown');
}
// 长度安全的恒定时间比较（先哈希再比，不泄漏长度、不会因长度不同抛错）
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}
// 通用限流：同一 IP 在窗口内最多 limit 次
function makeRateLimiter(limit, windowMs) {
  const hits = new Map();
  return (req) => {
    const ip = clientIp(req);
    const now = Date.now();
    if (hits.size > 5000) { // 防内存无限增长：清掉过期记录
      for (const [k, v] of hits) if (!v.length || now - v[v.length - 1] > windowMs) hits.delete(k);
    }
    const list = (hits.get(ip) || []).filter((t) => now - t < windowMs);
    list.push(now);
    hits.set(ip, list);
    return list.length > limit;
  };
}
// 安全响应头（CSP 兼容现有内联脚本/样式的单页应用；无任何外部资源）
function setSecurityHeaders(req, res) {
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data: blob:; connect-src 'self'; font-src 'self' data:; " +
    "object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (isHttps(req)) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
}
const readBody = (req) => new Promise((resolve, reject) => {
  let size = 0; const chunks = [];
  req.on('data', (c) => { size += c.length; if (size > 6 * 1024 * 1024) reject(new Error('请求体过大')); else chunks.push(c); });
  req.on('end', () => {
    try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}); }
    catch { reject(new Error('JSON 格式错误')); }
  });
  req.on('error', reject);
});
const round2 = (n) => Math.round(n * 100) / 100;
// 待付款自动取消时长（分钟）：默认 30，后台可改（1-1440）；函数声明会被提升，loadDb 可直接调用
function normalizeUnpaidMinutes(v) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= 1 && n <= 1440 ? n : 30;
}
// 新订单 webhook（企业微信/钉钉机器人）：只允许 https，空字符串表示不推送
function isValidWebhookUrl(v) {
  if (typeof v !== 'string') return false;
  if (!v) return true;
  if (v.length > 500) return false;
  try { const u = new URL(v); return u.protocol === 'https:' && !!u.hostname; }
  catch { return false; }
}
// 新订单待付款时推送到店主机器人；异步发送不阻塞下单，失败只记日志
function notifyNewOrder(order) {
  const url = db.settings.orderWebhookUrl;
  if (!url || !isValidWebhookUrl(url)) return;
  const content = `【Jason精选小店】新订单待付款 #${order.orderNo}\n` +
    `金额：¥${order.total.toFixed(2)}（${order.fulfillment === 'pickup' ? '自提' : '配送'}）\n` +
    `顾客：${order.name} ${order.phone}\n` +
    `商品：${order.items.map((i) => `${i.name}（${i.spec}）×${i.qty}`).join('、')}\n` +
    '请核对微信到账后在后台确认采购；超时未付款订单自动取消。';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ msgtype: 'text', text: { content } }), signal: ctrl.signal,
  }).then((r) => { if (!r.ok) console.error('新订单 webhook 推送失败，HTTP', r.status); })
    .catch((e) => console.error('新订单 webhook 推送失败：', e.message))
    .finally(() => clearTimeout(timer));
}
const unpaidDeadline = (o) => new Date(o.createdAt).getTime() +
  normalizeUnpaidMinutes(db.settings.unpaidCancelMinutes) * 60 * 1000;
// 懒检查：每次 API 请求时顺手把超时未付款订单自动取消（无需定时任务）
function expireUnpaidOrders() {
  const now = Date.now();
  let changed = false;
  for (const o of db.orders || []) {
    if (o.status === 'unpaid' && now >= unpaidDeadline(o)) {
      o.status = 'cancelled';
      o.cancelledAt = new Date(now).toISOString();
      o.cancelReason = '超时未付款，系统自动取消';
      changed = true;
    }
  }
  if (changed) saveDb();
}
// 上海时区日期（YYYY-MM-DD），用于“今日订单”统计
const shanghaiDate = (d) => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(d);
// 订单查询限流：同一 IP 每分钟最多 20 次，防枚举订单号
const lookupThrottled = makeRateLimiter(20, 60 * 1000);
// 下单限流：同一 IP 10 分钟最多 10 单，防刷单/灌垃圾订单
const orderThrottled = makeRateLimiter(10, 10 * 60 * 1000);
// 后台登录防爆破：同一 IP 15 分钟内失败 5 次锁定 15 分钟
const loginFails = new Map();
function loginLocked(req) {
  const rec = loginFails.get(clientIp(req));
  return !!(rec && rec.lockUntil > Date.now());
}
function recordLoginFail(req) {
  const ip = clientIp(req);
  const now = Date.now();
  if (loginFails.size > 5000) {
    for (const [k, v] of loginFails) if (v.lockUntil < now && now - v.firstAt > 15 * 60 * 1000) loginFails.delete(k);
  }
  let rec = loginFails.get(ip);
  if (!rec || now - rec.firstAt > 15 * 60 * 1000) rec = { fails: 0, firstAt: now, lockUntil: 0 };
  rec.fails += 1;
  if (rec.fails >= 5) rec.lockUntil = now + 15 * 60 * 1000;
  loginFails.set(ip, rec);
}
const clearLoginFails = (req) => loginFails.delete(clientIp(req));

// 店主登录令牌（HMAC 签名，12 小时有效）
function makeToken() {
  const exp = Date.now() + 12 * 3600 * 1000;
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(String(exp)).digest('hex');
  return exp + '.' + sig;
}
function isAdmin(req) {
  const cookie = req.headers.cookie || '';
  const m = cookie.match(/admin_token=([^;]+)/);
  if (!m) return false;
  let exp, sig;
  try { [exp, sig] = decodeURIComponent(m[1]).split('.'); } catch { return false; }
  if (!exp || !sig || !/^\d+$/.test(exp) || Number(exp) < Date.now()) return false;
  const expect = crypto.createHmac('sha256', SESSION_SECRET).update(exp).digest('hex');
  return safeEqual(sig, expect);
}

// 商品占位插画图（本地生成 SVG，无版权图片；店主上传实拍图后自动替换）
const escapeXml = (s) => String(s).replace(/[<>&"']/g, (c) =>
  ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
function placeholderSvg(p) {
  const initial = escapeXml((p.name || '店').slice(0, 2));
  const safeName = escapeXml(p.name || '');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600" viewBox="0 0 600 600">
<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
<stop offset="0" stop-color="${p.color || '#0f766e'}"/><stop offset="1" stop-color="#0b3d39"/></linearGradient></defs>
<rect width="600" height="450" fill="url(#g)"/>
<circle cx="500" cy="100" r="120" fill="#ffffff" opacity="0.12"/>
<circle cx="70" cy="510" r="90" fill="#ffffff" opacity="0.10"/>
<rect x="170" y="150" width="260" height="230" rx="22" fill="#ffffff" opacity="0.92"/>
<text x="300" y="268" font-size="72" font-weight="bold" fill="${p.color || '#0f766e'}" text-anchor="middle" font-family="sans-serif">${initial}</text>
<text x="300" y="330" font-size="26" fill="#555" text-anchor="middle" font-family="sans-serif">独立密封小包</text>
<text x="300" y="460" font-size="30" font-weight="bold" fill="#ffffff" text-anchor="middle" font-family="sans-serif">${safeName}</text>
</svg>`;
  return svg;
}
// 商品多图：images 数组（最多 6 张，第一张为封面），兼容旧单图 image 字段
const isUploadPath = (v) => typeof v === 'string' && /^\/uploads\/[\w.-]+$/.test(v);
// 注意：loadDb() 在文件靠前处调用，本函数须不依赖后面才初始化的 const
function normalizeImages(images, image) {
  const ok = (v) => typeof v === 'string' && /^\/uploads\/[\w.-]+$/.test(v);
  const list = Array.isArray(images) ? images.filter(ok) : [];
  if (!list.length && ok(image)) list.push(image);
  return [...new Set(list)].slice(0, 6);
}
const productImageUrls = (p) => {
  const imgs = normalizeImages(p.images, p.image);
  return imgs.length ? imgs : ['/img/' + p.id + '.svg'];
};
const productImageUrl = (p) => productImageUrls(p)[0];
const withImages = (p) => ({ ...p, images: normalizeImages(p.images, p.image),
  image: normalizeImages(p.images, p.image)[0] || null,
  imageUrl: productImageUrl(p), imageUrls: productImageUrls(p) });
// 顾客端商品：剔除成本价，成本只在店主后台可见
const publicProduct = (p) => ({ ...withImages(p),
  specs: (p.specs || []).map(({ costPrice, ...rest }) => rest) });
// 顾客端订单：剔除每件商品的成本快照，成本只在店主后台可见
const publicOrderItems = (items) => (items || []).map(({ costPrice, ...rest }) => rest);
const publicOrder = (o) => ({ ...o, items: publicOrderItems(o.items) });

// ---------- API ----------
async function handleApi(req, res, url) {
  const { pathname } = url;
  const method = req.method;
  expireUnpaidOrders(); // 懒检查：超时未付款自动取消

  // 顾客端：商品与设置
  if (pathname === '/api/shop' && method === 'GET') {
    const { orderWebhookUrl, ...publicSettings } = db.settings; // webhook 地址含密钥，不下发顾客端
    return sendJson(res, 200, {
      settings: publicSettings,
      products: db.products.filter((p) => p.onShelf).map(publicProduct),
    });
  }

  // 顾客端：下单（服务端按商品规格重新算价，防篡改）
  if (pathname === '/api/orders' && method === 'POST') {
    if (orderThrottled(req)) return sendJson(res, 429, { error: '下单太频繁，请稍后再试' });
    const body = await readBody(req);
    const { fulfillment, items } = body;
    // 输入校验：强制字符串并限长，防异常数据入库/撑爆存储
    const name = String(body.name || '').trim().slice(0, 30);
    const phone = String(body.phone || '').trim().slice(0, 20);
    const address = String(body.address || '').trim().slice(0, 200);
    const note = String(body.note || '').trim().slice(0, 200);
    if (!name || !phone) return sendJson(res, 400, { error: '请填写姓名和手机号' });
    if (!/^[\d+\-\s]{5,20}$/.test(phone)) return sendJson(res, 400, { error: '手机号格式不正确' });
    if (!Array.isArray(items) || !items.length || items.length > 50) return sendJson(res, 400, { error: '购物车是空的' });
    const isPickup = fulfillment === 'pickup';
    if (!isPickup && address.length < 5) return sendJson(res, 400, { error: '请填写详细配送地址' });

    const orderItems = [];
    const productQty = new Map(); // 同一商品跨规格/拆行累计数量，用于每单限购校验
    let subtotal = 0;
    for (const it of items) {
      const p = db.products.find((x) => x.id === it.productId && x.onShelf);
      if (!p) return sendJson(res, 400, { error: '有商品已下架，请刷新页面' });
      if (!Number.isInteger(it.specIndex) || !p.specs[it.specIndex]) {
        return sendJson(res, 400, { error: '商品规格不存在' });
      }
      const spec = p.specs[it.specIndex];
      // 数量必须是 1-99 整数；负数/小数/超量直接拒绝，不做静默修正
      if (!Number.isInteger(it.qty) || it.qty < 1 || it.qty > 99) {
        return sendJson(res, 400, { error: '商品数量不正确' });
      }
      // 每单限购（如尝鲜套餐限购1套）：同一商品所有规格/拆行累计，超过直接拒绝
      const limit = Number.isInteger(p.maxPerOrder) && p.maxPerOrder > 0 ? p.maxPerOrder : 0;
      const totalQty = (productQty.get(p.id) || 0) + it.qty;
      if (limit && totalQty > limit) {
        return sendJson(res, 400, { error: `${p.name}每单限购${limit}套` });
      }
      productQty.set(p.id, totalQty);
      // 同一商品同一规格的重复行合并，合并后仍不得超过 99，防拆行绕过上限刷量
      const dup = orderItems.find((x) => x.productId === p.id && x.spec === spec.label);
      if (dup) {
        dup.qty += it.qty;
        if (dup.qty > 99) return sendJson(res, 400, { error: '单件商品数量不能超过99' });
      } else {
        orderItems.push({ productId: p.id, name: p.name, spec: spec.label, price: spec.price, qty: it.qty,
          ...(spec.costPrice !== undefined ? { costPrice: spec.costPrice } : {}) }); // 成本快照，供利润估算
      }
      subtotal += spec.price * it.qty;
    }
    subtotal = round2(subtotal);
    const s = db.settings;
    if (subtotal < s.minOrder) {
      return sendJson(res, 400, { error: isPickup
        ? `自提¥${s.minOrder}起订，还差¥${round2(s.minOrder - subtotal)}`
        : `配送¥${s.minOrder}起送，还差¥${round2(s.minOrder - subtotal)}` });
    }
    const deliveryFee = isPickup || subtotal >= s.freeDeliveryOver ? 0 : s.deliveryFee;
    // 防重复下单（双击/网络重试）：前端带 clientOrderId 时按手机号+该ID幂等；
    // 无ID时，30秒内同手机号+同商品+同金额的待确认订单视为重复提交，返回原订单
    const clientOrderId = typeof body.clientOrderId === 'string'
      ? body.clientOrderId.slice(0, 64) : '';
    const total = round2(subtotal + deliveryFee);
    const itemsKey = JSON.stringify(orderItems.map((x) => [x.productId, x.spec, x.qty]).sort());
    const existing = db.orders.find((o) => o.phone === phone && ['unpaid', 'pending'].includes(o.status) && (
      (clientOrderId && o.clientOrderId === clientOrderId) ||
      (!clientOrderId && Date.now() - new Date(o.createdAt).getTime() < 30 * 1000 &&
        o.total === total && o.fulfillment === (isPickup ? 'pickup' : 'delivery') &&
        JSON.stringify(o.items.map((x) => [x.productId, x.spec, x.qty]).sort()) === itemsKey)
    ));
    if (existing) return sendJson(res, 200, { order: publicOrder(existing), duplicate: true });
    const order = {
      id: 'o' + Date.now().toString(36),
      orderNo: db.nextOrderNo++,
      createdAt: new Date().toISOString(),
      name, phone, address: isPickup ? '' : address, fulfillment: isPickup ? 'pickup' : 'delivery',
      note, items: orderItems, subtotal, deliveryFee, clientOrderId,
      total, status: 'unpaid', // unpaid待付款/pending待确认(旧)/confirmed采购中/delivering配送中/done已完成/cancelled已取消
      paymentDeadlineAt: new Date(Date.now() +
        normalizeUnpaidMinutes(s.unpaidCancelMinutes) * 60 * 1000).toISOString(),
    };
    db.orders.unshift(order);
    saveDb();
    notifyNewOrder(order);
    return sendJson(res, 201, { order: publicOrder(order) });
  }

  // 顾客端：订单进度查询（手机号 + 订单号双验证，只返回进度必需信息，不返回姓名/地址）
  if (pathname === '/api/orders/lookup' && method === 'POST') {
    if (lookupThrottled(req)) return sendJson(res, 429, { error: '查询太频繁，请稍后再试' });
    const body = await readBody(req);
    const phone = String(body.phone || '').trim();
    const orderNo = parseInt(String(body.orderNo || '').replace(/^#/, '').trim(), 10);
    if (!phone || !orderNo) return sendJson(res, 400, { error: '请填写下单手机号和订单号' });
    const o = db.orders.find((x) => x.orderNo === orderNo && String(x.phone).trim() === phone);
    if (!o) return sendJson(res, 404, { error: '没查到这笔订单，请核对手机号和订单号' });
    return sendJson(res, 200, { order: {
      orderNo: o.orderNo, status: o.status, createdAt: o.createdAt,
      fulfillment: o.fulfillment, note: o.note || '',
      items: publicOrderItems(o.items), subtotal: o.subtotal, deliveryFee: o.deliveryFee, total: o.total,
      // 待付款时给顾客看付款截止/倒计时；cancelReason 说明是否超时自动取消
      paymentDeadlineAt: o.status === 'unpaid' ? new Date(unpaidDeadline(o)).toISOString() : (o.paymentDeadlineAt || null),
      unpaidCancelMinutes: normalizeUnpaidMinutes(db.settings.unpaidCancelMinutes),
      cancelReason: o.cancelReason || '',
      serverNow: new Date().toISOString(),
    } });
  }

  // 店主登录
  if (pathname === '/api/admin/login' && method === 'POST') {
    if (loginLocked(req)) return sendJson(res, 429, { error: '尝试次数过多，请 15 分钟后再试' });
    const { password } = await readBody(req);
    const ok = typeof password === 'string' && password.length <= 200 && safeEqual(password, ADMIN_PASSWORD);
    if (!ok) {
      recordLoginFail(req);
      await new Promise((r) => setTimeout(r, 300)); // 失败延迟，进一步拖慢爆破
      return sendJson(res, 401, { error: '密码不正确' });
    }
    clearLoginFails(req);
    const secure = isHttps(req) ? '; Secure' : '';
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
      'Set-Cookie': `admin_token=${encodeURIComponent(makeToken())}; HttpOnly; Path=/; Max-Age=${12 * 3600}; SameSite=Lax${secure}`,
    });
    return res.end(JSON.stringify({ ok: true }));
  }
  if (pathname === '/api/admin/logout' && method === 'POST') {
    const secure = isHttps(req) ? '; Secure' : '';
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store',
      'Set-Cookie': `admin_token=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax${secure}` });
    return res.end(JSON.stringify({ ok: true }));
  }

  // 以下均为店主专属
  if (pathname.startsWith('/api/admin/')) {
    if (!isAdmin(req)) return sendJson(res, 401, { error: '请先登录店主后台' });

    if (pathname === '/api/admin/data' && method === 'GET') {
      return sendJson(res, 200, {
        settings: db.settings,
        products: db.products.map(withImages),
        orders: db.orders,
      });
    }
    // 数据备份导出：下载商品/订单/设置 JSON。递归剔除密钥类字段
    // （webhook 地址、密码、会话/令牌/secret 等），备份文件可安全另存；
    // 但仍含顾客姓名/电话/地址，店主需妥善保管、勿外传。
    if (pathname === '/api/admin/backup' && method === 'GET') {
      const SECRET_KEY = /webhook|password|passwd|session|secret|token|credential|api[_-]?key/i;
      const stripSecrets = (v) => {
        if (Array.isArray(v)) return v.map(stripSecrets);
        if (v && typeof v === 'object') {
          const out = {};
          for (const [k, val] of Object.entries(v)) {
            if (SECRET_KEY.test(k)) continue;
            out[k] = stripSecrets(val);
          }
          return out;
        }
        return v;
      };
      const backup = stripSecrets({
        exportedAt: new Date().toISOString(),
        settings: db.settings,
        products: db.products,
        orders: db.orders,
        nextOrderNo: db.nextOrderNo,
      });
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
      const body = JSON.stringify(backup, null, 2);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="jason-shop-backup-${stamp}.json"`,
        'Cache-Control': 'no-store',
      });
      return res.end(body);
    }
    // 数据看板：今日订单/营业额/客单价 + 爆款排行（待付款/已取消不计入营业额与排行）
    // 可选 ?date=YYYY-MM-DD 查看最近30天内某一天（上海时区），默认今天
    if (pathname === '/api/admin/stats' && method === 'GET') {
      const today = shanghaiDate(new Date());
      const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
      const [ty, tm, td] = today.split('-').map(Number);
      const dateAtOffset = (offset) => {
        const dt = new Date(Date.UTC(ty, tm - 1, td - offset));
        return { date: dt.toISOString().slice(0, 10), weekday: WEEK[dt.getUTCDay()] };
      };
      const availableDates = Array.from({ length: 30 }, (_, i) => dateAtOffset(i));
      const selectedDate = url.searchParams.get('date') || today;
      const selMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(selectedDate);
      const selDt = selMatch && new Date(Date.UTC(+selMatch[1], +selMatch[2] - 1, +selMatch[3]));
      const selValid = selDt && selDt.toISOString().slice(0, 10) === selectedDate;
      const selOffset = selValid
        ? Math.round((Date.UTC(ty, tm - 1, td) - selDt.getTime()) / 86400000) : -1;
      if (!selValid || selOffset < 0 || selOffset > 29) {
        return sendJson(res, 400, { error: '日期不合法，请选择最近30天内的日期' });
      }
      const valid = db.orders.filter((o) => !['unpaid', 'cancelled'].includes(o.status));
      // 预估毛利：只算填了成本价的商品（订单成本快照优先，旧单按当前商品规格成本匹配）；
      // coverage 为有成本数据的商品销售额占全部商品销售额比例。配送费收入、配送人工、包装费不计。
      const costLookup = new Map();
      for (const prod of db.products) for (const sp of prod.specs || []) {
        if (sp.costPrice !== undefined) {
          costLookup.set(prod.id + '|' + sp.label, sp.costPrice);
          costLookup.set(prod.name + '|' + sp.label, sp.costPrice);
        }
      }
      const profitOf = (list) => {
        let itemRevenue = 0, knownRevenue = 0, cost = 0;
        for (const o of list) for (const it of o.items) {
          const rev = it.price * it.qty;
          itemRevenue += rev;
          const c = it.costPrice !== undefined ? it.costPrice
            : (costLookup.get(it.productId + '|' + it.spec) ?? costLookup.get(it.name + '|' + it.spec));
          if (c !== undefined && Number.isFinite(Number(c))) { knownRevenue += rev; cost += Number(c) * it.qty; }
        }
        return {
          grossProfit: round2(knownRevenue - cost),
          knownRevenue: round2(knownRevenue),
          itemRevenue: round2(itemRevenue),
          cost: round2(cost),
          coverage: itemRevenue ? round2(knownRevenue / itemRevenue * 100) : 0,
          margin: knownRevenue ? round2((knownRevenue - cost) / knownRevenue * 100) : 0,
        };
      };
      const todayOrders = valid.filter((o) => shanghaiDate(new Date(o.createdAt)) === today);
      const sum = (list) => round2(list.reduce((n, o) => n + o.total, 0));
      const rank = (list) => {
        const map = new Map();
        for (const o of list) for (const it of o.items) {
          const cur = map.get(it.name) || { name: it.name, qty: 0, revenue: 0, orders: 0 };
          cur.qty += it.qty; cur.revenue = round2(cur.revenue + it.price * it.qty); cur.orders += 1;
          map.set(it.name, cur);
        }
        return [...map.values()].sort((a, b) => b.qty - a.qty || b.revenue - a.revenue).slice(0, 10);
      };
      const statusCounts = {};
      for (const o of db.orders) statusCounts[o.status] = (statusCounts[o.status] || 0) + 1;
      // 近14天每日明细（上海时区，含今天；待付款/已取消不计）
      const byDate = new Map();
      for (const o of valid) {
        const d = shanghaiDate(new Date(o.createdAt));
        const cur = byDate.get(d) || { orders: 0, revenue: 0, list: [] };
        cur.orders += 1; cur.revenue = round2(cur.revenue + o.total); cur.list.push(o);
        byDate.set(d, cur);
      }
      const daily = [];
      for (let i = 13; i >= 0; i--) {
        const dt = new Date(Date.UTC(ty, tm - 1, td - i));
        const date = dt.toISOString().slice(0, 10);
        const cur = byDate.get(date) || { orders: 0, revenue: 0, list: [] };
        daily.push({
          date, weekday: WEEK[dt.getUTCDay()], orders: cur.orders, revenue: cur.revenue,
          aov: cur.orders ? round2(cur.revenue / cur.orders) : 0,
          profit: profitOf(cur.list),
        });
      }
      const agg = (list) => {
        const orders = list.reduce((n, d) => n + d.orders, 0);
        const revenue = round2(list.reduce((n, d) => n + d.revenue, 0));
        const knownRevenue = round2(list.reduce((n, d) => n + d.profit.knownRevenue, 0));
        const itemRevenue = round2(list.reduce((n, d) => n + d.profit.itemRevenue, 0));
        const grossProfit = round2(list.reduce((n, d) => n + d.profit.grossProfit, 0));
        return { orders, revenue, aov: orders ? round2(revenue / orders) : 0,
          profit: { grossProfit, knownRevenue, itemRevenue,
            cost: round2(knownRevenue - grossProfit),
            coverage: itemRevenue ? round2(knownRevenue / itemRevenue * 100) : 0,
            margin: knownRevenue ? round2(grossProfit / knownRevenue * 100) : 0 } };
      };
      const yesterday = daily[daily.length - 2];
      const last7 = agg(daily.slice(-7));
      const prev7 = agg(daily.slice(0, 7));
      const cmp = (cur, prev) => ({
        ordersDiff: cur.orders - prev.orders,
        revenueDiff: round2(cur.revenue - prev.revenue),
        revenuePct: prev.revenue ? round2((cur.revenue - prev.revenue) / prev.revenue * 100) : null,
      });
      // 选中日期明细：订单数/营业额/客单价/爆款只算有效单（不含待付款/已取消），
      // 订单清单列出当天全部订单并标状态，方便店主核对未付款/已取消单
      const dayAgg = (date) => {
        const list = valid.filter((o) => shanghaiDate(new Date(o.createdAt)) === date);
        const revenue = sum(list);
        return { orders: list.length, revenue, aov: list.length ? round2(revenue / list.length) : 0, list };
      };
      const sel = dayAgg(selectedDate);
      const selPrev = dayAgg(dateAtOffset(selOffset + 1).date);
      const selAll = db.orders
        .filter((o) => shanghaiDate(new Date(o.createdAt)) === selectedDate)
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
      const selStatusCounts = {};
      for (const o of selAll) selStatusCounts[o.status] = (selStatusCounts[o.status] || 0) + 1;
      const selected = {
        date: selectedDate,
        weekday: availableDates[selOffset].weekday,
        orders: sel.orders, revenue: sel.revenue, aov: sel.aov, profit: profitOf(sel.list),
        allOrders: selAll.length,
        prevDay: { date: dateAtOffset(selOffset + 1).date, orders: selPrev.orders, revenue: selPrev.revenue, aov: selPrev.aov },
        vsPrevDay: cmp(sel, selPrev),
        statusCounts: selStatusCounts,
        bestsellers: rank(sel.list),
        orderList: selAll.slice(0, 200).map((o) => ({
          id: o.id, orderNo: o.orderNo, createdAt: o.createdAt,
          name: o.name, phone: o.phone, fulfillment: o.fulfillment,
          status: o.status, total: o.total, deliveryFee: o.deliveryFee,
          items: o.items.map((i) => ({ name: i.name, spec: i.spec, qty: i.qty, price: i.price })),
        })),
      };
      return sendJson(res, 200, {
        date: today,
        availableDates,
        selected,
        today: daily[daily.length - 1],
        yesterday,
        todayVsYesterday: cmp(daily[daily.length - 1], yesterday),
        daily,
        last7, prev7,
        last7VsPrev7: cmp(last7, prev7),
        todayProfit: profitOf(todayOrders),
        total: {
          orders: valid.length, revenue: sum(valid),
          aov: valid.length ? round2(sum(valid) / valid.length) : 0,
          profit: profitOf(valid),
        },
        statusCounts,
        bestsellers: rank(valid),
        todayBestsellers: rank(todayOrders),
      });
    }
    // 采购清单：只汇总已核对到账、采购中的订单（待付款/待确认未付款不采购）
    if (pathname === '/api/admin/purchase-list' && method === 'GET') {
      const map = new Map();
      for (const o of db.orders.filter((x) => x.status === 'confirmed')) {
        for (const it of o.items) {
          const k = it.name + '|' + it.spec;
          map.set(k, (map.get(k) || 0) + it.qty);
        }
      }
      return sendJson(res, 200, { list: [...map.entries()].map(([k, qty]) => { const [name, spec] = k.split('|'); return { name, spec, qty }; }) });
    }
    // 更新订单状态
    const orderMatch = pathname.match(/^\/api\/admin\/orders\/([\w-]+)$/);
    if (orderMatch && method === 'PATCH') {
      const { status } = await readBody(req);
      if (!['unpaid', 'pending', 'confirmed', 'delivering', 'done', 'cancelled'].includes(status)) {
        return sendJson(res, 400, { error: '状态不合法' });
      }
      const o = db.orders.find((x) => x.id === orderMatch[1]);
      if (!o) return sendJson(res, 404, { error: '订单不存在' });
      // 未付款（待付款/旧待确认）不能直接配送/完成：必须先核对到账转采购中，或取消
      if (['unpaid', 'pending'].includes(o.status) && !['confirmed', 'cancelled', o.status].includes(status)) {
        return sendJson(res, 400, { error: '未付款订单请先核对到账确认采购，或取消订单' });
      }
      if (status === 'confirmed' && ['unpaid', 'pending'].includes(o.status)) {
        o.paidAt = new Date().toISOString(); // 店主核对到账时间
      }
      if (status === 'cancelled' && o.status !== 'cancelled') {
        o.cancelledAt = new Date().toISOString();
        if (!o.cancelReason) o.cancelReason = '店主取消';
      }
      o.status = status; saveDb();
      return sendJson(res, 200, { order: o });
    }
    // 新增/编辑商品
    if (pathname === '/api/admin/products' && method === 'POST') {
      const body = await readBody(req);
      const p = sanitizeProduct(body);
      p.id = 'p' + Date.now().toString(36);
      db.products.push(p); saveDb();
      return sendJson(res, 201, { product: withImages(p) });
    }
    const prodMatch = pathname.match(/^\/api\/admin\/products\/([\w-]+)$/);
    if (prodMatch && method === 'PUT') {
      const idx = db.products.findIndex((x) => x.id === prodMatch[1]);
      if (idx < 0) return sendJson(res, 404, { error: '商品不存在' });
      const p = sanitizeProduct(await readBody(req));
      p.id = db.products[idx].id;
      db.products[idx] = p; saveDb();
      return sendJson(res, 200, { product: withImages(p) });
    }
    if (prodMatch && method === 'DELETE') {
      db.products = db.products.filter((x) => x.id !== prodMatch[1]);
      saveDb();
      return sendJson(res, 200, { ok: true });
    }
    // 上传商品实拍图（base64 data URL，限 3MB，jpg/png/webp）
    if (pathname === '/api/admin/upload' && method === 'POST') {
      const { dataUrl } = await readBody(req);
      const m = /^data:image\/(jpeg|png|webp);base64,(.+)$/.exec(dataUrl || '');
      if (!m) return sendJson(res, 400, { error: '只支持 jpg/png/webp 图片' });
      const buf = Buffer.from(m[2], 'base64');
      if (buf.length > 3 * 1024 * 1024) return sendJson(res, 400, { error: '图片不能超过 3MB' });
      // 魔数校验：按文件头判断真实类型，不信任声明的 MIME，防伪装文件上传
      const detected =
        buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff ? 'jpeg' :
        buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ? 'png' :
        buf.length > 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
          buf.subarray(8, 12).toString('ascii') === 'WEBP' ? 'webp' : null;
      if (!detected || detected !== m[1]) return sendJson(res, 400, { error: '图片文件不合法，只支持 jpg/png/webp' });
      const ext = detected === 'jpeg' ? 'jpg' : detected;
      const filename = Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex') + '.' + ext;
      fs.writeFileSync(path.join(UPLOAD_DIR, filename), buf);
      return sendJson(res, 201, { url: '/uploads/' + filename });
    }
    // 配送/店铺设置
    if (pathname === '/api/admin/settings' && method === 'PUT') {
      const body = await readBody(req);
      for (const k of ['shopName', 'area', 'notice']) {
        if (typeof body[k] === 'string') db.settings[k] = body[k].slice(0, k === 'notice' ? 500 : 60);
      }
      if (typeof body.pickupLocation === 'string') {
        db.settings.pickupLocation = body.pickupLocation.trim().slice(0, 120);
      }
      if (body.orderWebhookUrl !== undefined) {
        const hook = typeof body.orderWebhookUrl === 'string' ? body.orderWebhookUrl.trim() : null;
        if (hook === null || !isValidWebhookUrl(hook)) {
          return sendJson(res, 400, { error: '新订单提醒 webhook 必须是 https 地址（企业微信/钉钉机器人），或留空不推送' });
        }
        db.settings.orderWebhookUrl = hook;
      }
      // 店主微信二维码：只接受后台上传的图片路径或空（清除），空时顾客端不显示
      if (body.wechatQr === '' || (typeof body.wechatQr === 'string' && /^\/uploads\/[\w.-]+$/.test(body.wechatQr))) {
        db.settings.wechatQr = body.wechatQr;
      }
      for (const k of ['minOrder', 'freeDeliveryOver', 'deliveryFee']) {
        if (body[k] !== undefined && Number(body[k]) >= 0 && Number(body[k]) <= 100000) {
          db.settings[k] = Number(body[k]);
        }
      }
      if (body.unpaidCancelMinutes !== undefined) {
        const n = Math.round(Number(body.unpaidCancelMinutes));
        if (Number.isFinite(n) && n >= 1 && n <= 1440) db.settings.unpaidCancelMinutes = n;
      }
      saveDb();
      return sendJson(res, 200, { settings: db.settings });
    }
  }
  return sendJson(res, 404, { error: '接口不存在' });
}

function sanitizeProduct(b) {
  const specs = (Array.isArray(b.specs) ? b.specs : [])
    // 价格必须为正数，防后台误填 0/负价被薅羊毛
    .filter((s) => s && s.label && Number(s.price) > 0 && Number(s.price) <= 100000)
    .map((s) => {
      const spec = { label: String(s.label).slice(0, 30), price: round2(Number(s.price)) };
      // 成本价可选：填了且合法（>=0）才保存，留空表示未知、不参与利润估算
      const cost = Number(s.costPrice);
      if (s.costPrice !== undefined && s.costPrice !== null && s.costPrice !== '' &&
          Number.isFinite(cost) && cost >= 0 && cost <= 100000) {
        spec.costPrice = Math.round(cost * 10000) / 10000;
      }
      return spec;
    });
  if (!b.name || !specs.length) { const e = new Error('商品名和至少一个规格必填'); e.status = 400; throw e; }
  const maxPerOrder = Math.round(Number(b.maxPerOrder));
  return {
    // 每单限购数量（可选，1-99；留空/0 表示不限购）
    ...(Number.isFinite(maxPerOrder) && maxPerOrder >= 1 && maxPerOrder <= 99 ? { maxPerOrder } : {}),
    name: String(b.name).slice(0, 60),
    category: String(b.category || '其他').slice(0, 20),
    tag: String(b.tag || '').slice(0, 20),
    desc: String(b.desc || '').slice(0, 200),
    color: /^#[0-9a-fA-F]{6}$/.test(b.color || '') ? b.color : '#0f766e',
    specs,
    onShelf: b.onShelf !== false,
    // 多图：只接受后台上传路径，去重、最多 6 张，第一张为封面；兼容旧单图 image
    images: normalizeImages(b.images, b.image),
    image: normalizeImages(b.images, b.image)[0] || null,
  };
}

// ---------- 静态文件 ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon' };
function serveStatic(res, filePath, extraHeaders) {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('404 未找到');
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream', ...extraHeaders });
  fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  setSecurityHeaders(req, res);
  try {
    const url = new URL(req.url, 'http://localhost');
    const { pathname } = url;
    if (pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (pathname.startsWith('/img/')) {
      const id = pathname.slice(5).replace(/\.svg$/, '');
      const p = db.products.find((x) => x.id === id);
      if (!p) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'public, max-age=86400',
        'Content-Security-Policy': "sandbox" });
      return res.end(placeholderSvg(p));
    }
    if (pathname.startsWith('/uploads/')) {
      const name = path.basename(pathname);
      // 上传文件沙箱化：即使图片里藏脚本，直接打开也无法执行
      return serveStatic(res, path.join(UPLOAD_DIR, name), { 'Content-Security-Policy': 'sandbox' });
    }
    // 前端单页应用：/ 与 /admin 都返回 index.html
    if (pathname === '/' || pathname === '/admin') return serveStatic(res, path.join(PUBLIC_DIR, 'index.html'));
    const safe = path.normalize(path.join(PUBLIC_DIR, pathname));
    if (safe === PUBLIC_DIR || safe.startsWith(PUBLIC_DIR + path.sep)) return serveStatic(res, safe);
    res.writeHead(403); res.end();
  } catch (e) {
    if (!e.status) console.error(e);
    sendJson(res, e.status || 500, { error: e.status ? e.message : '服务器错误' });
  }
});

server.listen(PORT, () => {
  console.log(`Jason精选小店已启动: http://localhost:${PORT}  店主后台: http://localhost:${PORT}/admin`);
  if (ADMIN_PASSWORD === 'changeme123') console.log('警告：正在使用默认后台密码 changeme123，上线前务必通过环境变量 ADMIN_PASSWORD 修改！');
  else if (ADMIN_PASSWORD.length < 12) console.log('警告：后台密码不足 12 位，建议改成 12 位以上大小写+数字+符号的随机密码。');
  if (!process.env.SESSION_SECRET) console.log('警告：未设置 SESSION_SECRET，建议在环境变量里设一个 32 位以上随机字符串。');
});
