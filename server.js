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
  } else {
    db = {
      settings: { ...seed.settings },
      products: seed.products.map((p, i) => ({ id: 'p' + (i + 1), ...p })),
      orders: [],
      nextOrderNo: 1001,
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
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
};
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
// 上海时区日期（YYYY-MM-DD），用于“今日订单”统计
const shanghaiDate = (d) => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(d);
// 订单查询限流：同一 IP 每分钟最多 20 次，防枚举订单号
const lookupHits = new Map();
function lookupThrottled(req) {
  const ip = req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const hits = (lookupHits.get(ip) || []).filter((t) => now - t < 60 * 1000);
  hits.push(now);
  lookupHits.set(ip, hits);
  return hits.length > 20;
}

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
  const [exp, sig] = decodeURIComponent(m[1]).split('.');
  if (!exp || Number(exp) < Date.now()) return false;
  const expect = crypto.createHmac('sha256', SESSION_SECRET).update(exp).digest('hex');
  return crypto.timingSafeEqual(Buffer.from(sig || ''), Buffer.from(expect));
}

// 商品占位插画图（本地生成 SVG，无版权图片；店主上传实拍图后自动替换）
function placeholderSvg(p) {
  const initial = (p.name || '店').slice(0, 2);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="450" viewBox="0 0 600 450">
<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
<stop offset="0" stop-color="${p.color || '#0f766e'}"/><stop offset="1" stop-color="#0b3d39"/></linearGradient></defs>
<rect width="600" height="450" fill="url(#g)"/>
<circle cx="500" cy="70" r="120" fill="#ffffff" opacity="0.12"/>
<circle cx="70" cy="400" r="90" fill="#ffffff" opacity="0.10"/>
<rect x="170" y="95" width="260" height="210" rx="22" fill="#ffffff" opacity="0.92"/>
<text x="300" y="205" font-size="72" font-weight="bold" fill="${p.color || '#0f766e'}" text-anchor="middle" font-family="sans-serif">${initial}</text>
<text x="300" y="262" font-size="26" fill="#555" text-anchor="middle" font-family="sans-serif">独立密封小包</text>
<text x="300" y="375" font-size="30" font-weight="bold" fill="#ffffff" text-anchor="middle" font-family="sans-serif">${p.name}</text>
</svg>`;
  return svg;
}
const productImageUrl = (p) => p.image || ('/img/' + p.id + '.svg');

// ---------- API ----------
async function handleApi(req, res, url) {
  const { pathname } = url;
  const method = req.method;

  // 顾客端：商品与设置
  if (pathname === '/api/shop' && method === 'GET') {
    return sendJson(res, 200, {
      settings: db.settings,
      products: db.products.filter((p) => p.onShelf).map((p) => ({ ...p, imageUrl: productImageUrl(p) })),
    });
  }

  // 顾客端：下单（服务端按商品规格重新算价，防篡改）
  if (pathname === '/api/orders' && method === 'POST') {
    const body = await readBody(req);
    const { name, phone, address, fulfillment, note, items } = body;
    if (!name || !phone) return sendJson(res, 400, { error: '请填写姓名和手机号' });
    if (!Array.isArray(items) || !items.length) return sendJson(res, 400, { error: '购物车是空的' });
    const isPickup = fulfillment === 'pickup';
    if (!isPickup && (!address || address.trim().length < 5)) return sendJson(res, 400, { error: '请填写详细配送地址' });

    const orderItems = [];
    let subtotal = 0;
    for (const it of items) {
      const p = db.products.find((x) => x.id === it.productId && x.onShelf);
      if (!p) return sendJson(res, 400, { error: '有商品已下架，请刷新页面' });
      const spec = p.specs[it.specIndex];
      if (!spec) return sendJson(res, 400, { error: '商品规格不存在' });
      const qty = Math.max(1, Math.min(999, parseInt(it.qty) || 1));
      orderItems.push({ productId: p.id, name: p.name, spec: spec.label, price: spec.price, qty });
      subtotal += spec.price * qty;
    }
    subtotal = round2(subtotal);
    const s = db.settings;
    if (!isPickup && subtotal < s.minOrder) {
      return sendJson(res, 400, { error: `配送¥${s.minOrder}起送，还差¥${round2(s.minOrder - subtotal)}` });
    }
    const deliveryFee = isPickup || subtotal >= s.freeDeliveryOver ? 0 : s.deliveryFee;
    const order = {
      id: 'o' + Date.now().toString(36),
      orderNo: db.nextOrderNo++,
      createdAt: new Date().toISOString(),
      name, phone, address: isPickup ? '' : address, fulfillment: isPickup ? 'pickup' : 'delivery',
      note: note || '', items: orderItems, subtotal, deliveryFee,
      total: round2(subtotal + deliveryFee), status: 'pending', // pending/confirmed/delivering/done/cancelled
    };
    db.orders.unshift(order);
    saveDb();
    return sendJson(res, 201, { order });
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
      items: o.items, subtotal: o.subtotal, deliveryFee: o.deliveryFee, total: o.total,
    } });
  }

  // 店主登录
  if (pathname === '/api/admin/login' && method === 'POST') {
    const { password } = await readBody(req);
    const ok = typeof password === 'string' && password.length === ADMIN_PASSWORD.length &&
      crypto.timingSafeEqual(Buffer.from(password), Buffer.from(ADMIN_PASSWORD));
    if (!ok) return sendJson(res, 401, { error: '密码不正确' });
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Set-Cookie': `admin_token=${encodeURIComponent(makeToken())}; HttpOnly; Path=/; Max-Age=${12 * 3600}; SameSite=Lax`,
    });
    return res.end(JSON.stringify({ ok: true }));
  }
  if (pathname === '/api/admin/logout' && method === 'POST') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'admin_token=; HttpOnly; Path=/; Max-Age=0' });
    return res.end(JSON.stringify({ ok: true }));
  }

  // 以下均为店主专属
  if (pathname.startsWith('/api/admin/')) {
    if (!isAdmin(req)) return sendJson(res, 401, { error: '请先登录店主后台' });

    if (pathname === '/api/admin/data' && method === 'GET') {
      return sendJson(res, 200, {
        settings: db.settings,
        products: db.products.map((p) => ({ ...p, imageUrl: productImageUrl(p) })),
        orders: db.orders,
      });
    }
    // 数据看板：今日订单/营业额/客单价 + 爆款排行（已取消订单不计入营业额与排行）
    if (pathname === '/api/admin/stats' && method === 'GET') {
      const today = shanghaiDate(new Date());
      const valid = db.orders.filter((o) => o.status !== 'cancelled');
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
      return sendJson(res, 200, {
        date: today,
        today: {
          orders: todayOrders.length, revenue: sum(todayOrders),
          aov: todayOrders.length ? round2(sum(todayOrders) / todayOrders.length) : 0,
        },
        total: {
          orders: valid.length, revenue: sum(valid),
          aov: valid.length ? round2(sum(valid) / valid.length) : 0,
        },
        statusCounts,
        bestsellers: rank(valid),
        todayBestsellers: rank(todayOrders),
      });
    }
    // 采购清单：汇总待处理订单（pending+confirmed）要采购的商品
    if (pathname === '/api/admin/purchase-list' && method === 'GET') {
      const map = new Map();
      for (const o of db.orders.filter((x) => ['pending', 'confirmed'].includes(x.status))) {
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
      if (!['pending', 'confirmed', 'delivering', 'done', 'cancelled'].includes(status)) {
        return sendJson(res, 400, { error: '状态不合法' });
      }
      const o = db.orders.find((x) => x.id === orderMatch[1]);
      if (!o) return sendJson(res, 404, { error: '订单不存在' });
      o.status = status; saveDb();
      return sendJson(res, 200, { order: o });
    }
    // 新增/编辑商品
    if (pathname === '/api/admin/products' && method === 'POST') {
      const body = await readBody(req);
      const p = sanitizeProduct(body);
      p.id = 'p' + Date.now().toString(36);
      db.products.push(p); saveDb();
      return sendJson(res, 201, { product: { ...p, imageUrl: productImageUrl(p) } });
    }
    const prodMatch = pathname.match(/^\/api\/admin\/products\/([\w-]+)$/);
    if (prodMatch && method === 'PUT') {
      const idx = db.products.findIndex((x) => x.id === prodMatch[1]);
      if (idx < 0) return sendJson(res, 404, { error: '商品不存在' });
      const p = sanitizeProduct(await readBody(req));
      p.id = db.products[idx].id;
      db.products[idx] = p; saveDb();
      return sendJson(res, 200, { product: { ...p, imageUrl: productImageUrl(p) } });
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
      const ext = m[1] === 'jpeg' ? 'jpg' : m[1];
      const filename = Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex') + '.' + ext;
      fs.writeFileSync(path.join(UPLOAD_DIR, filename), buf);
      return sendJson(res, 201, { url: '/uploads/' + filename });
    }
    // 配送/店铺设置
    if (pathname === '/api/admin/settings' && method === 'PUT') {
      const body = await readBody(req);
      for (const k of ['shopName', 'area', 'notice']) if (typeof body[k] === 'string') db.settings[k] = body[k];
      // 店主微信二维码：只接受后台上传的图片路径或空（清除），空时顾客端不显示
      if (body.wechatQr === '' || (typeof body.wechatQr === 'string' && body.wechatQr.startsWith('/uploads/'))) {
        db.settings.wechatQr = body.wechatQr;
      }
      for (const k of ['minOrder', 'freeDeliveryOver', 'deliveryFee']) {
        if (body[k] !== undefined && !isNaN(Number(body[k]))) db.settings[k] = Number(body[k]);
      }
      saveDb();
      return sendJson(res, 200, { settings: db.settings });
    }
  }
  return sendJson(res, 404, { error: '接口不存在' });
}

function sanitizeProduct(b) {
  const specs = (Array.isArray(b.specs) ? b.specs : [])
    .filter((s) => s && s.label && !isNaN(Number(s.price)))
    .map((s) => ({ label: String(s.label).slice(0, 30), price: round2(Number(s.price)) }));
  if (!b.name || !specs.length) throw new Error('商品名和至少一个规格必填');
  return {
    name: String(b.name).slice(0, 60),
    category: String(b.category || '其他').slice(0, 20),
    tag: String(b.tag || '').slice(0, 20),
    desc: String(b.desc || '').slice(0, 200),
    color: /^#[0-9a-fA-F]{6}$/.test(b.color || '') ? b.color : '#0f766e',
    specs,
    onShelf: b.onShelf !== false,
    image: typeof b.image === 'string' && b.image.startsWith('/uploads/') ? b.image : null,
  };
}

// ---------- 静态文件 ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon' };
function serveStatic(res, filePath) {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('404 未找到');
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const { pathname } = url;
    if (pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (pathname.startsWith('/img/')) {
      const id = pathname.slice(5).replace(/\.svg$/, '');
      const p = db.products.find((x) => x.id === id);
      if (!p) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'public, max-age=86400' });
      return res.end(placeholderSvg(p));
    }
    if (pathname.startsWith('/uploads/')) {
      const name = path.basename(pathname);
      return serveStatic(res, path.join(UPLOAD_DIR, name));
    }
    // 前端单页应用：/ 与 /admin 都返回 index.html
    if (pathname === '/' || pathname === '/admin') return serveStatic(res, path.join(PUBLIC_DIR, 'index.html'));
    const safe = path.normalize(path.join(PUBLIC_DIR, pathname));
    if (safe.startsWith(PUBLIC_DIR)) return serveStatic(res, safe);
    res.writeHead(403); res.end();
  } catch (e) {
    sendJson(res, 500, { error: e.message || '服务器错误' });
  }
});

server.listen(PORT, () => {
  console.log(`Jason精选小店已启动: http://localhost:${PORT}  店主后台: http://localhost:${PORT}/admin`);
  if (ADMIN_PASSWORD === 'changeme123') console.log('警告：正在使用默认后台密码 changeme123，上线前务必通过环境变量 ADMIN_PASSWORD 修改！');
});
