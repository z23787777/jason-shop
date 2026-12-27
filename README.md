# Jason精选小店 · 舜泰零食分装（独立网站）

张政自己的小店网站：顾客端下单 + 店主后台管理 + 订单系统，**数据实时同步**——顾客下单订单直接进后台，店主改价格/图片顾客端立即更新。

- 顾客端：浏览、搜索、分类、选规格、购物车、结算下单（19.9元起送、满39免配送费、不满5元、自提免费不限金额不填地址）
- 店主后台（`/admin`）：密码登录、订单管理（待确认/已确认/配送中/已完成/已取消）、采购清单汇总、商品增删改/上下架、上传实拍图、配送设置
- 技术：零依赖 Node.js（内置 http）+ JSON 文件数据库（原子写入），无构建步骤，Node ≥ 18 即可运行
- 付款：下单后店主微信确认再付款，无在线支付
- 商品图：默认是本地生成的插画占位图（无版权问题），店主在后台上传自己的实拍图替换

## 本地运行

```bash
cd jason-shop-own
ADMIN_PASSWORD=你的密码 node server.js
# 顾客端 http://localhost:3000
# 店主后台 http://localhost:3000/admin
```

不设置 `ADMIN_PASSWORD` 时默认密码是 `changeme123`，**上线前务必修改**。

## 环境变量

| 变量 | 说明 | 默认 |
|---|---|---|
| `ADMIN_PASSWORD` | 店主后台密码（务必改强密码） | `changeme123` |
| `SESSION_SECRET` | 登录会话签名密钥，建议随机长字符串 | 由后台密码派生 |
| `PORT` | 监听端口（云平台自动注入） | `3000` |
| `DATA_DIR` | 数据库与上传图片目录 | `./data` |

## 部署到自己的账号

### 方式一：Render（推荐，项目已带 render.yaml）

1. 把本项目上传到你自己的 GitHub 仓库。
2. 登录 [render.com](https://render.com) → New → Blueprint → 选择该仓库，Render 会按 `render.yaml` 自动创建服务和持久磁盘（数据存 `/data`，重启不丢）。
3. 在环境变量里填写 `ADMIN_PASSWORD`（你的强密码）。
4. 部署完成后得到 `https://jason-shop.onrender.com` 类似的网址，即可发给顾客、生成二维码地推。

> 注意：Render 免费版无持久磁盘，重启会丢订单数据；正式营业请用 Starter 付费版（带磁盘），或用下面的 VPS 方式。

### 方式二：Railway

1. 登录 [railway.app](https://railway.app) → New Project → Deploy from GitHub repo。
2. 添加 Volume，挂载路径填 `/data`，环境变量设置 `DATA_DIR=/data`、`ADMIN_PASSWORD`、`SESSION_SECRET`。
3. 在 Settings → Networking 里生成公开域名。

### 方式三：自己的 VPS（阿里云/腾讯云轻量服务器等）

```bash
# 服务器上安装 Node 18+ 后：
git clone <你的仓库> jason-shop && cd jason-shop
ADMIN_PASSWORD=你的强密码 SESSION_SECRET=随机长字符串 PORT=3000 node server.js
# 建议用 pm2 守护进程：npm i -g pm2 && pm2 start server.js --name jason-shop
```

前面再套一层 Nginx 反向代理到 3000 端口，并用 Let's Encrypt 申请免费 HTTPS 证书。

## 绑定自己的域名

1. 在域名服务商处把域名（如 `shop.example.com`）CNAME 解析到 Render/Railway 给的域名，或 A 记录指向 VPS 的 IP。
2. 在 Render/Railway 的 Custom Domain 设置里添加该域名，平台会自动签发 HTTPS 证书。
3. 域名确定后，用它重新生成地推二维码（二维码指向固定域名，以后换服务器也不用重印名片）。

## 数据备份

所有数据都在 `DATA_DIR` 目录：`db.json`（商品、订单、设置）+ `uploads/`（实拍图）。
定期把这个目录打包下载备份即可；迁移服务器时把目录拷过去，设置相同的 `DATA_DIR` 就能恢复。

## 安全须知

- **务必修改后台密码**，不要用默认值；密码只通过环境变量设置，不要写进代码或提交到 GitHub。
- 正式营业务必启用 **HTTPS**（Render/Railway 自动提供；VPS 用 Let's Encrypt）。
- 后台入口是 `/admin`，不要把后台链接发给顾客；顾客只需要小店首页链接/二维码。
- 订单含顾客姓名、电话、地址，注意保管，不要外泄。

## 合规提醒

- 本店为个人分装代购服务，非山姆官方店；只拆外包装，只卖独立密封小包，不要开封分装食品。
- 销售预包装食品通常需要食品经营许可或备案，单量做起来后请及时办理营业执照和食品经营相关资质；使用自己的域名在国内服务器上线还涉及 ICP 备案。
- 商品图片请用自己实拍的照片，不要直接使用山姆官方图片做商业宣传。

## 目录结构

```
jason-shop-own/
├── server.js      # 后端：API、订单、后台鉴权、图片上传、静态文件
├── seed.js        # 38 个商品种子数据与默认设置（首次运行写入数据库）
├── public/
│   └── index.html # 顾客端 + 店主后台前端（单页）
├── data/          # 运行时数据：db.json + uploads/（部署时挂持久磁盘）
├── render.yaml    # Render 一键部署配置
└── package.json
```
