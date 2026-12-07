# Phasakura — Production Runbook

คู่มือนำระบบขึ้นใช้งานจริงและดูแลหลังเปิด (Phase 16) — ใช้คู่กับ `README.md` (ขั้นตอนตั้งค่า LINE / GA4 / Meta อย่างละเอียด)

**หลายเว็บ:** repo นี้คือโค้ดของทุกเว็บ (Phasakura, Chomkhao, Cherngdoi…) — คู่มือนี้เขียนด้วยค่าของ Phasakura;
เว็บอื่นใช้ขั้นตอนเดียวกันผ่าน `npm run site -- <slug> <คำสั่ง>` ดู `docs/SITES.md`

เครื่องมือในโปรเจกต์:

| คำสั่ง | ทำอะไร |
|---|---|
| `npm run preflight` | ตรวจไฟล์ตั้งค่าก่อน deploy (โดเมน, D1, cron, rate limit, migration, secret ใน Git) — อ่านไฟล์อย่างเดียว ไม่ต่อเน็ต |
| `npm run preflight -- --secrets secrets.json` | ตรวจด้วยว่า secret ไหนตั้งแล้ว (อ่านเฉพาะ **ชื่อ** จาก `npx wrangler secret list > secrets.json`, ลบไฟล์หลังใช้) |
| `npm run db:backup` | จด Time Travel bookmark + export D1 ไป `backups/` พร้อม SHA-256 |
| `npm run release` | preflight → backup → migrate (remote) → build → deploy |
| `npm run smoke -- https://www.โดเมน` | Smoke test หลัง deploy (อ่านอย่างเดียว) |
| Admin → **สถานะระบบ** | ความพร้อม 19 ข้อ, health, งานเบื้องหลัง (cron), งานค้าง, ข้อผิดพลาดล่าสุด (สิทธิ์ `system.view`: SUPER_ADMIN, MANAGER) |
| `GET /api/health` | สำหรับ Uptime monitor: 200 = ปกติ, 503 = ฐานข้อมูล / schema / cron มีปัญหา |

## สถานะ phasakura.com (อัปเดต 2026-10-07)

| รายการ | สถานะ |
|---|---|
| โดเมน `phasakura.com` | จดผ่าน Cloudflare Registrar, nameserver ของ Cloudflare — Custom Domain (apex + www) สร้าง DNS / ใบรับรองให้ตอน deploy ครั้งแรก |
| D1 `phasakura-db` | สร้างแล้ว (APAC) และ **migrate ครบ 0001–0026 แล้ว** (0026 = จองหลายที่พักในครั้งเดียว + ยกเลิกบางหลัง — เพิ่มคอลัมน์ `booking_items.pay_later_satang` / `cancelled_at` / `cancel_reason` และ `booking_food_items.booking_item_id`, เติม `pay_later_satang` ให้การจองมัดจำเดิม 1 รายการ, ลบแล้วสร้าง trigger 2 ตัวใหม่ (ล็อกยอดมัดจำ — ยกเว้นตอนยอดรวมเปลี่ยน, ห้ามเช็กอินถ้ายังค้างชำระ — นับยอดสุทธิหลังคืนเงินบางส่วน) ไม่ลบตาราง/แถวใด, apply 2026-10-14 09:55 น., จุดย้อนกลับ Time Travel ก่อน 2026-10-14T02:53Z, `d1_migrations` 26 แถว) (0025 = มัดจำ 50% — เพิ่มคอลัมน์ `payment_mode` ให้ที่พัก/ลานกางเต็นท์ (ค่าเริ่มต้น FULL), `bookings.deposit_satang` (NULL = จ่ายเต็ม) และ trigger 2 ตัว (ล็อกยอดมัดจำ, ห้ามเช็กอินถ้ายังค้างชำระ) — เพิ่มอย่างเดียว, apply 2026-10-14 01:00 น., จุดย้อนกลับ Time Travel ก่อน 2026-10-13T18:00Z, `d1_migrations` 25 แถว) (0024 = จัดการเมนูหลังบ้าน — เพิ่มตาราง `admin_menu_hidden` และสิทธิ์ `settings.admin_menu` ให้ SUPER_ADMIN, apply 2026-10-13 20:40 น., จุดย้อนกลับ Time Travel ก่อน 2026-10-13T13:39Z, `d1_migrations` 24 แถว) (0023 = ช่องทางชำระเงิน / Auto-Manual approve / PayPal / อีเมล — เพิ่มอย่างเดียว, apply 2026-10-09 09:47 น., จุดย้อนกลับ Time Travel ก่อน 2026-10-09T02:46Z — +20 objects: 5 ตาราง, 6 index, 4 trigger, `d1_migrations` 23 แถว) (0022 = สร้างตาราง bookings / home_slides / booking_cta_settings ใหม่ให้ D1 ตรวจ CHECK ได้ — apply 2026-10-09 08:48 น. ตอนตารางยังว่าง, จุดย้อนกลับ Time Travel ก่อน 2026-10-09T01:47Z) — 0001–0020 ตรวจด้วย fingerprint เทียบกับไฟล์ migration (schema 84,667 bytes / seed data 13,376 bytes ตรงกันทุกไบต์); 0021 (พื้นที่กางทาร์ป) apply 2026-10-09 00:40 น. (จุดย้อนกลับ Time Travel: ก่อน 2026-10-08T17:38Z) — 221 objects, 38 triggers ตรงกับฐานข้อมูลที่สร้างจากไฟล์, `d1_migrations` 21 แถว |
| R2 | `phasakura-media-public`, `phasakura-media-private` สร้างแล้ว (bucket `phasakura` ที่สร้างเองไม่ได้ใช้ — ลบได้) |
| `wrangler.jsonc` | `APP_BASE_URL=https://phasakura.com`, routes `phasakura.com` + `www.phasakura.com` (www → 301 ไป apex), `workers_dev: false` — `npm run preflight` 0 error |
| SUPER_ADMIN คนแรก | `suriya.rth@gmail.com` (รหัสผ่านชั่วคราว — ต้องเปลี่ยนตอนเข้าครั้งแรก) |
| โค้ด | GitHub `nujtee/Phasakura` (branch `main`) — CI บน GitHub ผ่านครบ: build, typecheck, ESLint, static checks, 554 tests, browser suites ทุกชุด |
| Deploy | **GitHub Actions → Release** (Center เฟส C1) — push `main` เป็นแค่ CI; ปล่อยจริงด้วย Release workflow ที่ migrate ก่อน deploy ทุกเว็บ (`docs/SITES.md`). Workers Builds ใช้จนถึง C1 แล้วต้อง **Disconnect** |
| ตรวจหลัง deploy | `/th/` 200 (canonical `https://phasakura.com/th/`, index), robots.txt โหมด production, sitemap 12 URL บนโดเมนนี้, cron ทำงานทุกนาที (heartbeat OK), ไม่มี server error |
| Workers Paid | ต้องตรวจ / อัปเกรดใน Dashboard → Workers & Pages → Plans |

### Deploy และ migration (ตั้งแต่ Center เฟส C1)

GitHub → **Actions → Release → Run workflow** (`ref` = `main`, `sites` = `all` หรือ `phasakura`) — ต่อเว็บ: preflight →
Time Travel bookmark (จุดย้อนกลับใน summary) → migrate → deploy → smoke test; ไม่ต้อง migrate เองก่อน push อีกแล้ว
ตั้งค่าครั้งเดียว (Cloudflare API token, GitHub secrets, ปิด Workers Builds) อยู่ใน `docs/SITES.md` หัวข้อ Release

ประวัติ: 2026-10-07 – C1 deploy ผ่าน Workers Builds (`npx wrangler deploy` ทุก push `main`) ซึ่ง token ไม่มีสิทธิ์ D1
จึงต้อง `npm run db:backup && npm run db:migrate:remote` ก่อน push ทุกครั้ง

### Center access (migration 0030)

ตาราง `center_nonces` (ใหม่, ไม่แตะข้อมูลเดิม) ปล่อยผ่าน Release ตามปกติ; `CENTER_PUBLIC_KEYS` ว่าง = `/api/center/*` ตอบ 404 (`docs/SITES.md` หัวข้อสิทธิ์ CENTER)

### Center SSO และการพักเว็บ (migration 0031)

แก้ trigger "ต้องเหลือ SUPER_ADMIN อย่างน้อย 1" ให้นับเฉพาะบัญชีของเว็บ (ไม่นับ Center user), เพิ่มตาราง `center_sso_tickets` และ
`site_suspension` — ไม่แตะข้อมูลเดิม ปล่อยผ่าน Release ตามปกติ (`docs/SITES.md` หัวข้อคำสั่งแก้ข้อมูลและ SSO)

### Channex: รับการจองจาก OTA (migration 0036, เฟส O4)

ตาราง `ota_bookings` และคอลัมน์ผลการดึงใน `channex_settings` — ไม่แตะข้อมูลเดิม
- cron ทุกนาทีอ่าน Booking Revisions Feed ของ Channex แล้ว ack หลังบันทึกเสร็จ (ไม่ ack = Channex ส่งซ้ำ ไม่มีหาย)
- ใหม่ → การจองในเว็บ CONFIRMED (BK-…, ล็อกคืน, ราคาต่อคืนตาม OTA, admin_note = OTA + รหัส); OTA เก็บเงิน → PAID + payment OTHER;
  เก็บที่ที่พัก → UNPAID (รับเงินตอนเช็กอิน); ไม่มีค่าธรรมเนียม App; แจ้ง LINE พนักงาน (ไม่ส่ง Meta / e-mail ถึงลูกค้า OTA)
- แก้ไข → ยกเลิกการจองเดิม + สร้างใหม่ใน batch เดียว; ยกเลิก → ยกเลิก + คืนคืน
- คืนชนกับการจองในเว็บ / ห้องไม่ได้จับคู่ → CONFLICT / UNMAPPED แสดงในหน้าเชื่อมต่อ OTA + security event `OTA_BOOKING_CONFLICT`
- บัญชีจริง (production) เริ่มส่งห้องว่าง/ราคาได้แล้ว

### Channex: ส่งห้องว่างและราคา (migration 0035, เฟส O3)

คอลัมน์ใหม่ใน `channex_settings` (เริ่ม/หยุดส่ง, % บวกราคา OTA, ผลส่งล่าสุด) และตาราง `channex_ari_state` (สิ่งที่ Channex มีแล้ว) — ไม่แตะข้อมูลเดิม
- หลังบ้าน → ที่พัก → เชื่อมต่อ OTA → Channex → ข้อ 3 "เริ่มส่งข้อมูล" (SUPER_ADMIN / MANAGER): ส่งทุกคืนของทุกหลังที่จับคู่
  (ว่าง = 1, มีการจอง / ปิดวัน / ปิดจาก iCal / ที่พักไม่ ACTIVE = 0) และราคาต่อคืนตามราคาตามช่วงเวลา × (100 + %) / 100
- cron ทุกนาทีส่งเฉพาะคืนที่เปลี่ยน และส่งทั้งหมดซ้ำวันละครั้ง; Channex จำกัดจำนวนครั้ง → รอ 1 นาทีแล้วส่งใหม่

### Channex: เชื่อมบัญชีและจับคู่ห้อง (migration 0034, เฟส O2)

ตาราง `channex_settings` (ที่พักใน Channex ของเว็บนี้) และ `channex_unit_map` (บ้าน / เต็นท์ VIP ↔ ประเภทห้อง + แผนราคา) — ไม่แตะข้อมูลเดิม
- Secret ของ Worker แต่ละเว็บ (Cloudflare → Workers → <เว็บ> → Settings → Variables and Secrets): `CHANNEX_API_KEY` (key จาก Channex →
  โปรไฟล์ผู้ใช้ → API keys) และ `CHANNEX_ENV` = `production` เมื่อใช้บัญชีจริง (ไม่ตั้ง = staging.channex.io ซึ่งเป็นบัญชีทดลองแยกกัน)
- ไม่มี key = เปิด Channex ไม่ได้ (`CHANNEX_NOT_CONFIGURED`); key ไม่เคยถูกเก็บในฐานข้อมูลหรือ Audit logs
- หลังบ้าน → ที่พัก → เชื่อมต่อ OTA → เปิด Channex → ทดสอบการเชื่อมต่อ → เลือกที่พัก (SUPER_ADMIN / MANAGER) → สร้างห้องใน Channex ให้อัตโนมัติ
  (1 ประเภทห้องต่อหลัง จำนวน 1 ห้อง + แผนราคา "Standard" ตามราคาปกติ) หรือจับคู่เองกับห้องที่มีอยู่
- เฟสนี้ยังไม่ส่งห้องว่าง / ราคา (O3) และยังไม่รับการจอง (O4) จึงยังไม่มีผลกับ OTA

### เชื่อมต่อ OTA: iCal กับ Booking.com / Agoda / Airbnb / Vrbo / OTA อื่น (migration 0033, เฟส O1)

ตาราง `channel_settings`, `ical_feeds`, `ical_conflicts`, คอลัมน์ `booking_unit_nights.ical_feed_id` และสิทธิ์ `channels.view` /
`channels.edit` / `channels.toggle` (เฉพาะ SUPER_ADMIN) — ไม่แตะข้อมูลเดิม ปล่อยผ่าน Release ตามปกติ ฟีเจอร์ **ปิด** อยู่จนกว่า
SUPER_ADMIN (หลังบ้าน → ที่พัก → เชื่อมต่อ OTA) หรือ Center (หน้าเว็บ → การ์ด "เชื่อมต่อ OTA", PLATFORM_OWNER / OPERATOR) จะเปิด
- ส่งออก: `/api/public/ical/<ลิงก์ลับ>.ics` ต่อห้อง ต่อ OTA — วันที่ไม่ว่างทั้งหมด (ไม่รวมวันที่นำเข้าจาก OTA เดียวกัน) ไม่มีข้อมูลลูกค้า
- นำเข้า: cron อ่านลิงก์ปฏิทินของ OTA ทุก 5 นาที → block "iCal · Booking.com" (ปลดในปฏิทินไม่ได้); คืนที่ชนกับการจองบนเว็บ =
  จองซ้ำ แสดงบนหน้าเชื่อมต่อ OTA + security event `ICAL_DOUBLE_BOOKING` (CRITICAL) และหายเองเมื่อคืนนั้นว่างฝั่งใดฝั่งหนึ่ง
- ปิด iCal: ลิงก์ส่งออกตอบ 404 และหยุดอ่าน แต่วันที่นำเข้าแล้วยังปิดอยู่ (ลบได้ด้วย "เลิกเชื่อม" ทีละลิงก์)

### ล็อก / ปลดล็อกวันจากปฏิทิน (migration 0032)

เพิ่มคอลัมน์ `camping_night_inventory.closed` และ trigger `trg_camping_night_closed` (คืนที่ล็อกไม่รับเต็นท์เพิ่ม
แต่เต็นท์ที่จองแล้วยังอยู่) — ไม่แตะข้อมูลเดิม ปล่อยผ่าน Release ตามปกติ; โค้ดใหม่ทำงานได้ก่อน apply (ทุกคืนถือว่าเปิด)
หลังบ้าน → การจอง → ปฏิทิน → **ล็อก / ปลดล็อกวัน**: คลิกช่อง, Shift+คลิกช่วงในแถว, คลิกหัววันที่ = ทั้งวัน,
คลิกชื่อที่พัก = ทั้งแถว → ใส่เหตุผล → ล็อก / ปลดล็อก (`POST /api/admin/calendar/locks`, สิทธิ์ `accommodation.block`
สำหรับบ้าน/VIP, `camping.edit` สำหรับลานกางเต็นท์; คืนที่มีคนจองแล้วเลือกไม่ได้)
ลานกางเต็นท์: เลือกคืนแล้วใส่ "เต็นท์ต่อคืน" (เช่น 30 → 23) → ตั้งจำนวน, หรือ "กลับเป็นค่าปกติ"; ต่ำกว่าเต็นท์ที่จองแล้วไม่ได้
(`BELOW_TENTS_SOLD`), คืนที่ปรับเองมีเครื่องหมาย ✎ และไม่เปลี่ยนตามค่าปกติในตั้งค่าลานกางเต็นท์

### แผนผังที่พัก (Landscape, migration 0039, เฟส L1–L5)

คู่มือเต็ม เช็กลิสต์ติดตั้ง และตารางทดสอบรับงาน: [docs/LANDSCAPE.md](LANDSCAPE.md)


- เปิด / ปิดโดย Super Admin (หลังบ้าน → ที่พัก → แผนผังที่พัก หรือที่ Center → เว็บ → ฟังก์ชันที่ Super Admin เปิด / ปิด)
- พื้นหลัง 3 แบบ: ผืนผ้าว่าง (เมตร), รูปถ่าย / ภาพมุมสูง, ภาพดาวเทียม (MapTiler)
- **ภาพดาวเทียม** ต้องตั้ง Secret `MAPTILER_API_KEY` ของ Worker เว็บนั้น (ไม่ตั้ง = สร้างแผนผังดาวเทียมไม่ได้ แบบอื่นใช้ได้ปกติ)
  - สร้างคีย์ที่ cloud.maptiler.com → API keys (แพ็กเกจฟรีมีโควตาต่อเดือน — ดูการใช้ใน MapTiler)
  - Worker เป็นคนดึงภาพ (`/sat-tiles/…`) คีย์จึงไม่ถึงเบราว์เซอร์ **อย่าเปิดจำกัด HTTP Origin ของคีย์** (คำขอมาจาก Cloudflare ไม่ใช่เว็บ)
  - ดึงเฉพาะภาพรอบแผนผังดาวเทียมของเว็บนั้น ไม่ใช่ proxy เปิด · cache ที่ Cloudflare ตามเวลาที่ MapTiler กำหนด (ไม่เกิน 7 วัน)
  - ไม่บังคับ: ตัวแปร `MAPTILER_TILESET` (ค่าเริ่มต้น `satellite-v2`) ถ้า MapTiler เปลี่ยนชื่อชุดภาพ
  - แสดงเครดิต © MapTiler © OpenStreetMap contributors บนแผนที่ทุกครั้ง (เงื่อนไขของ MapTiler)
- **จุดอ้างอิงพิกัด** (แผนผังรูปถ่าย): ปักจุดบนรูปที่รู้พิกัดจริง ≥ 2 จุด → วัดระยะจริง และ "สร้างแผนผังดาวเทียมจากรูปนี้" ได้

### ระบบเครดิตการใช้ App (migration 0027)

- **0027 เป็น DESTRUCTIVE rebuild ของตาราง `bookings`** (เพิ่มคอลัมน์ค่าธรรมเนียม) — `npm run db:backup` ก่อนเสมอ
  ย้อนกลับได้ด้วยไฟล์ backup นั้น โค้ดใหม่ทำงานได้ทั้งก่อนและหลัง apply (ก่อน apply ระบบเครดิตจะปิดอยู่)
- หลัง apply ระบบยัง **ปิด** อยู่ — การจองเหมือนเดิมทุกอย่าง จนกว่า Super Admin จะเปิด
- ขั้นตอนเปิดใช้ (Super Admin): หลังบ้าน → การเงิน → **จัดการเติมเครดิต** → ตั้งค่า: บัญชีรับเงิน / พร้อมเพย์ / QR,
  อีเมลรับแจ้ง, ค่าธรรมเนียมต่อหลัง (ค่าเริ่มต้น 20), ยอดขั้นต่ำ Standard / Premium, โหมดอนุมัติ (เอง / EasySlip —
  ต้องตั้ง `SLIP_VERIFY_PROVIDER` + `SLIP_VERIFICATION_API_KEY` ก่อน) → เพิ่มเครดิตตั้งต้นในแท็บยอดคงเหลือ → เปิดระบบ
- Migration 0028 (เพิ่มคอลัมน์เดียว ไม่ทำลายข้อมูล): "เลขพร้อมเพย์ของ QR" — ถ้า QR รับเงินผูกกับ e-Wallet ID (เช่น K PLUS)
  ให้กด "อ่านจาก QR" ในหน้าตั้งค่า ไม่อย่างนั้น EasySlip จะตอบว่า "บัญชีปลายทางไม่ตรง"
- ผู้ใช้หลังบ้านแต่ละคนผูก LINE ของตัวเองได้ที่ **บัญชีของฉัน** (มุมขวาบน) เพื่อรับแจ้งเตือนเครดิตทาง LINE
- ระบบนี้มาจาก Chomkhao (migration 0027–0029) — apply ลง `phasakura-db` ก่อน push โค้ดนี้ขึ้น `main`

---

## 1. สิ่งที่ต้องมีก่อน

1. **Cloudflare Workers Paid plan** (จำเป็น) — แผนฟรีให้ CPU 10 ms ต่อ request และต่อรอบ cron ซึ่งไม่พอสำหรับ
   การเข้ารหัสรหัสผ่าน (PBKDF2 100,000 รอบ), รายงาน Excel และงาน cron ทุกนาที; แผน Paid ได้ 30 วินาที,
   D1 Time Travel 30 วัน (ฟรี 7 วัน) และ Workers Logs 7 วัน (ฟรี 3 วัน)
2. โดเมนอยู่บน Cloudflare (เปลี่ยน nameserver แล้ว, zone สถานะ Active) และ **ยังไม่มี CNAME** ของ hostname ที่จะใช้
3. เปิด 2FA ให้บัญชี Cloudflare, LINE Developers, Google และ Meta ที่ใช้กับเว็บ
4. ที่เก็บรหัสลับ (password manager) — secret ที่ใส่ใน Cloudflare แล้ว **อ่านกลับไม่ได้** ต้องเก็บต้นฉบับเอง

## 2. ติดตั้งครั้งแรก

```bash
npm ci
npx wrangler login

# D1 (ใกล้ผู้ใช้ในไทย: apac) → คัด database_id ไปใส่ wrangler.jsonc
npx wrangler d1 create phasakura-db --location=apac

# R2: สอง bucket — ห้ามเปิด Public access / r2.dev ของ bucket private (สลิปโอนเงิน)
npx wrangler r2 bucket create phasakura-media-public
npx wrangler r2 bucket create phasakura-media-private
```

แก้ `wrangler.jsonc`:

- `d1_databases[0].database_id` ← id จริง
- `vars.APP_BASE_URL` ← โดเมนหลักแบบ `https://www.your-domain.com` (ไม่มี `/` ท้าย) — ใช้กับ canonical, sitemap,
  ลิงก์ตั้งรหัสผ่าน, ข้อความ LINE; โดเมนอื่นที่เข้ามาถึง Worker (เช่น apex) จะถูก **301** ไปที่นี่อัตโนมัติ
- เปิดบล็อก `routes` (ใส่ทั้ง `www` และ apex แบบ `custom_domain: true`) และ `"workers_dev": false`
- `preview_urls` คง `false` ไว้ (ไม่งั้น version ใหม่จะมี URL สาธารณะที่ใช้ D1 / R2 จริง)
- ถ้าบัญชีมี Worker อื่นใช้ rate-limit `namespace_id` 1001–1004 อยู่แล้ว ให้เปลี่ยนเป็นเลขอื่นที่ไม่ซ้ำ

ตั้ง secret เฉพาะที่ใช้ (ดูตารางข้อ 4) แล้ว:

```bash
npm run preflight                       # ต้อง 0 error
npm run db:migrate:remote               # สร้างตารางทั้งหมด (0001–0020)
npm run admin:bootstrap -- --email owner@your-domain.com --name "Owner" --out bootstrap.sql
npx wrangler d1 execute phasakura-db --remote --file bootstrap.sql
rm bootstrap.sql                        # มี hash รหัสผ่าน — ห้าม commit (อยู่ใน .gitignore แล้ว)
npm run deploy                          # preflight + build + wrangler deploy
npm run smoke -- https://www.your-domain.com
```

จากนั้นเข้า `/th/admin` → เปลี่ยนรหัสผ่านชั่วคราว → ตั้งค่าตามลำดับ: Settings → Website (ชื่อเว็บ, ภาษา),
Branding, Theme, บัญชีรับเงิน (ตั้ง **บัญชีหลัก** — ไม่มีแล้วจองไม่ได้), ที่พัก/ราคา, อาหาร, Privacy (ก่อนเปิด GA4 / Pixel),
แล้ว **สร้าง SUPER_ADMIN คนที่สอง** (ระบบไม่มีรีเซ็ตทางอีเมล) — สุดท้ายเปิด Admin → สถานะระบบ ให้ไม่มีรายการ "ต้องแก้"

## 3. โดเมนและ SSL

| ที่ | ตั้งค่า |
|---|---|
| `wrangler.jsonc` → `routes` | `{ "pattern": "www.your-domain.com", "custom_domain": true }` และ apex — Cloudflare สร้าง DNS record และใบรับรอง TLS ให้เอง |
| SSL/TLS → Edge Certificates | **Always Use HTTPS: On** (smoke test ตรวจ http→https), **Minimum TLS Version: 1.2** |
| HSTS | แอปส่ง `Strict-Transport-Security: max-age=31536000; includeSubDomains` เองแล้ว — `includeSubDomains` หมายถึง **ทุก subdomain ต้องใช้ https ได้**; ไม่ต้องเปิด preload |
| SSL/TLS mode | ไม่มีผลกับ Worker (Cloudflare เป็นปลายทางเอง); ถ้า zone มี origin อื่นให้ใช้ Full (strict) |
| `workers_dev` / `preview_urls` | `false` ทั้งคู่เมื่อโดเมนใช้งานได้ |

## 4. Secrets (Cloudflare Secrets เท่านั้น — ห้ามอยู่ใน Git, D1, frontend, log)

```bash
npx wrangler secret put <NAME>      # ตั้ง / หมุนค่าใหม่ (มีผลทันที ไม่ต้อง deploy)
npx wrangler secret delete <NAME>
npx wrangler secret list            # ดูได้แค่ชื่อ
```

| Secret | ต้องมีเมื่อ |
|---|---|
| `SLIP_VERIFICATION_API_KEY` | ตั้ง `SLIP_VERIFY_PROVIDER` (เช่น `easyslip`) — ไม่ตั้ง = พนักงานตรวจสลิปเองทุกใบ (ระบบไม่ใช้ OCR อย่างเดียว) |
| `LINE_CHANNEL_ACCESS_TOKEN`, `LINE_CHANNEL_SECRET` | เปิด LINE (Admin → Settings → LINE) |
| `META_CAPI_ACCESS_TOKEN` | เปิด Conversions API |
| `META_PIXEL_ID` | ไม่บังคับ (ทับ Pixel ID ใน Admin สำหรับ CAPI) |
| `META_TEST_EVENT_CODE` | ช่วงทดสอบเท่านั้น — **ลบหลังทดสอบ** (สถานะระบบเตือนถ้ายังอยู่ใน production) |
| `GA4_SERVICE_ACCOUNT_KEY` | ตัวเลข GA4 บน Dashboard (ใส่ property ID ใน Admin → Marketing → GA4) |
| `ZOHO_CLIENT_ID`, `ZOHO_CLIENT_SECRET`, `ZOHO_REFRESH_TOKEN` | อีเมลแจ้งเตือนจากกล่อง Zoho Mail ของร้าน (Admin → ตั้งค่า → อีเมลแจ้งเตือน) — วิธีสร้างดูหัวข้อ "อีเมลผ่าน Zoho Mail" ด้านล่าง |
| `ZOHO_REGION` | ไม่บังคับ: data center ของ Zoho ถ้าไม่ใช่ US (`eu`, `in`, `com.au`, `jp`, `ca`, `sa`) — ดูจากโดเมนตอน login Zoho Mail |
| `RESEND_API_KEY` | ส่งผ่าน Resend — ต้องยืนยันโดเมนผู้ส่งใน Resend · ตั้งไว้คู่กับ Zoho ได้ แล้วเลือกใน Admin → ตั้งค่า → อีเมลแจ้งเตือน → การเชื่อมต่อ (อัตโนมัติ = Zoho ก่อน ถ้ามี) |
| `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET` | PayPal Checkout (Admin → การเงิน → ตั้งค่าการชำระเงิน) — PayPal Developer → Apps & Credentials → สร้าง REST app (Live) |
| `PAYPAL_ENV` | ไม่บังคับ: `sandbox` เฉพาะตอนทดสอบด้วย credentials ของ sandbox (ไม่ตั้ง = PayPal จริง) |
| `MAPTILER_API_KEY` | แผนผังที่พักแบบภาพดาวเทียม (หลังบ้าน → ที่พัก → แผนผังที่พัก) — cloud.maptiler.com → API keys |

`SLIP_VERIFICATION_API_KEY` อย่างเดียว (ไม่ตั้ง `SLIP_VERIFY_PROVIDER`) = ใช้ EasySlip — **อย่าเปิด IP whitelist ใน EasySlip**
(Cloudflare Workers ไม่มี IP ขาออกคงที่) โหมด Auto / Manual approve เลือกใน Admin → การเงิน → ตั้งค่าการชำระเงิน

### เลือกบริการส่งอีเมล (migration 0067)

Admin → ตั้งค่า → อีเมลแจ้งเตือน → **การเชื่อมต่อ**: อัตโนมัติ (ค่าเริ่มต้น — Zoho Mail ถ้าตั้ง Secrets ไว้ ไม่งั้น Resend) /
Zoho Mail / Resend · เลือกได้เฉพาะบริการที่ตั้ง Secrets แล้ว · ถ้าเลือกไว้แล้ว Secrets ของบริการนั้นถูกลบ ระบบ **ไม่** สลับไปส่งอีกบริการเอง
(อีเมลผู้ส่งอาจอยู่คนละโดเมน) — การส่งจะค้างแจ้ง "ยังไม่ได้ตั้งค่าผู้ให้บริการอีเมล" จนกว่าจะเลือกใหม่หรือใส่ Secrets คืน ·
เปลี่ยนบริการแล้วตรวจ "อีเมลผู้ส่ง" ให้ตรงกับบริการนั้น แล้วกด "ส่งทดสอบ"

### อีเมลผ่าน Resend

1. resend.com → Domains → Add Domain (โดเมนของเว็บ) → เพิ่ม DNS ที่ Resend ให้ใน Cloudflare (ปิด proxy) → Verify
2. API Keys → Create API Key (Permission: Sending access, Domain: โดเมนนั้น) → คัดค่า (แสดงครั้งเดียว)
3. Cloudflare → Worker ของเว็บ → Settings → Variables and Secrets → Add → Type **Secret** → `RESEND_API_KEY` → Deploy
4. Admin → ตั้งค่า → อีเมลแจ้งเตือน → เลือก **Resend** → อีเมลผู้ส่ง = อีเมลบนโดเมนที่ยืนยันแล้ว (ตั้งชื่อผู้ส่ง / ตอบกลับไปที่ ได้) → บันทึก → "ส่งทดสอบ"

### อีเมลผ่าน Zoho Mail

ส่งจากกล่อง Zoho Mail ของโดเมน (เช่น booking@phasakura.com) ผ่าน Zoho Mail API — SPF / DKIM ของ Zoho ที่ตั้งไว้แล้ว
ครอบคลุมอยู่ ไม่ต้องเพิ่ม DNS

1. login https://api-console.zoho.com ด้วยบัญชีของกล่องที่จะใช้ส่ง → **Self Client** → CREATE → คัด Client ID / Client Secret
2. แท็บ **Generate Code**: Scope `ZohoMail.messages.CREATE,ZohoMail.accounts.READ`, Time Duration 10 minutes → CREATE → คัด code
3. แลก code เป็น refresh token ภายในเวลาที่เลือก (data center อื่นเปลี่ยน `accounts.zoho.com` ตามโดเมนของ Zoho):
   ```bash
   curl -s -X POST https://accounts.zoho.com/oauth/v2/token \
     -d grant_type=authorization_code -d client_id=CLIENT_ID -d client_secret=CLIENT_SECRET -d code=CODE
   ```
   คำตอบมี `"refresh_token"` (ไม่หมดอายุ) — ถ้าได้ `"error":"invalid_code"` แปลว่า code หมดเวลา/ใช้ไปแล้ว ให้สร้างใหม่
4. `wrangler secret put ZOHO_CLIENT_ID`, `ZOHO_CLIENT_SECRET`, `ZOHO_REFRESH_TOKEN` (และ `ZOHO_REGION` ถ้าไม่ใช่ US)
5. Admin → ตั้งค่า → อีเมลแจ้งเตือน: ต้องขึ้น "✓ Zoho Mail" → อีเมลผู้ส่ง = อีเมลของกล่องนั้น (หรือ alias) → เพิ่มอีเมลเจ้าหน้าที่ → "ส่งทดสอบ"

ข้อจำกัด: Zoho จำกัดการส่งออกนอกโดเมน 50–500 ฉบับ/ชั่วโมง (ปรับตามชื่อเสียงผู้ส่ง) และ API 30 ครั้ง/นาที — เกินแล้ว
ระบบรอและส่งใหม่เอง; ชื่อผู้ส่งใช้ display name ของกล่อง Zoho; ไม่มี Reply-To (ลูกค้าตอบกลับมาที่อีเมลผู้ส่ง);
ฉบับที่ส่งจะอยู่ในโฟลเดอร์ Sent ของกล่องนั้น ถ้าต้องการยกเลิกสิทธิ์: api-console.zoho.com → ลบ Self Client
แล้ว `wrangler secret delete` ทั้งสามค่า

ถ้าสงสัยว่า secret รั่ว: สร้างค่าใหม่ที่ผู้ให้บริการ (LINE: reissue channel secret / token, Meta: generate token ใหม่,
Google: สร้าง key ใหม่แล้วลบ key เก่า) → `wrangler secret put` → ตรวจด้วย "Check connection" / "Send test event"

## 5. LINE, GA4, Meta, Search Console

รายละเอียดอยู่ใน `README.md` (หัวข้อ LINE notifications และ Cookie consent, GA4, Meta Pixel…) สรุปสิ่งที่ต้องทำใน production:

- **LINE**: Webhook URL = `https://www.your-domain.com/api/line/webhook` (คัดจาก Admin → LINE), เปิด "Use webhook",
  กด Check connection, ผูกแชตพนักงานด้วยรหัส; ถ้าเปิด Bot Fight Mode ของ Cloudflare ให้กด Check connection อีกครั้ง
  (webhook เป็น server-to-server)
- **GA4**: Measurement ID ใน Admin; ปิด "Page changes based on browser history events" ใน Enhanced measurement
- **Meta Pixel**: ปิด "Automatic advanced matching"; ทดสอบ CAPI ด้วย Test events แล้วลบ `META_TEST_EVENT_CODE`
- **Search Console**: Domain property ยืนยันด้วย DNS TXT (แนะนำ) แล้ว Submit `https://www.your-domain.com/sitemap.xml`;
  ตรวจ URL Inspection หน้าแรกทั้ง 3 ภาษา
- เขียน **นโยบายความเป็นส่วนตัว** (Settings → Privacy) ก่อนเปิด GA4 / Pixel — banner คุกกี้ขึ้นเองเมื่อเปิด tracker
- **แผนที่ย่อท้ายเว็บ**: ใส่ ละติจูด / ลองจิจูด ใน Settings → Website (ลิงก์แผนที่ = ปลายทางเมื่อคลิก) แผนที่เป็นภาพ
  OpenStreetMap ที่ Worker ดึงผ่าน `/map-tiles/…` (เบราว์เซอร์ผู้เข้าชมไม่ติดต่อบุคคลที่สาม, cache ที่ edge 7 วัน,
  ให้เฉพาะ tile รอบพิกัดของที่พัก) — ถ้าดึงไม่ได้ ภาพจะซ่อนเอง เหลือคำว่า "แผนที่" ที่คลิกได้

## 6. Backup & restore

**อะไรถูกเก็บที่ไหน**

| ข้อมูล | Backup |
|---|---|
| D1 (การจอง, การชำระเงิน, ผู้ใช้, เนื้อหา, ตั้งค่า) | **Time Travel อัตโนมัติ** ย้อนได้ทุกนาที 30 วัน (Paid) + `npm run db:backup` (export SQL) |
| R2 private (สลิปโอนเงิน = หลักฐานการชำระ) | ไม่มี Time Travel — สำรองด้วย rclone (ด้านล่าง) |
| R2 public (รูปภาพ) | สำรองด้วย rclone (อัปโหลดใหม่ได้แต่เสียเวลา) |
| Secrets | ต้นฉบับใน password manager |
| โค้ด / migration | Git |

**ทำเมื่อไร**: ก่อนทุก migration / deploy (`npm run release` ทำให้แล้ว), สัปดาห์ละครั้ง (`npm run db:backup`),
และ **ซ้อมกู้คืนเดือนละครั้ง** ลงฐานข้อมูลทดลอง

- Export ระหว่างทำงานจะ **บล็อก query อื่นของฐานข้อมูล** — ทำช่วงคนใช้น้อย
- ไฟล์ export มีข้อมูลส่วนบุคคลของแขกและ hash รหัสผ่าน: เก็บแบบเข้ารหัส, ห้าม commit (`backups/` อยู่ใน .gitignore)

**กู้คืน D1**

```bash
# A) ย้อนเวลา (ภายใน 30 วัน) — ทับฐานข้อมูลเดิม, query ที่กำลังทำงานถูกยกเลิก, ข้อมูลหลังเวลานั้นหาย
npx wrangler d1 time-travel info phasakura-db --timestamp="2027-01-10T03:00:00+07:00"   # ดู bookmark ของเวลานั้น
npm run db:backup                                                                      # เก็บสถานะปัจจุบันไว้ก่อนเสมอ
npx wrangler d1 time-travel restore phasakura-db --bookmark=<bookmark>
# คำสั่ง restore คืน bookmark ก่อนกู้ — ใช้ย้อนกลับได้ถ้ากู้ผิดจุด

# B) จากไฟล์ export (ฐานข้อมูลใหม่แล้วสลับ)
npx wrangler d1 create phasakura-restore --location=apac
npx wrangler d1 execute phasakura-restore --remote --file backups/phasakura-db-YYYYMMDDTHHMMSSZ.sql
npx wrangler d1 migrations list phasakura-restore --remote     # ต้องไม่มี migration ค้าง
# ตรวจข้อมูล → ใส่ database_id ใหม่ใน wrangler.jsonc → npm run deploy
```

หลังกู้: การจองที่เกิดหลังจุดกู้คืนต้องตรวจกับสลิป / LINE log / อีเมลด้วยมือ แล้วบันทึกใหม่

**R2 ด้วย rclone**: R2 → Manage R2 API Tokens → สร้าง token แบบ *Object Read only* เฉพาะ 2 bucket →
ตั้ง remote ชนิด S3 provider Cloudflare ใน rclone → `rclone sync r2:phasakura-media-private <ที่เก็บเข้ารหัส>/slips`
และ `rclone sync r2:phasakura-media-public <ที่เก็บ>/media` (สัปดาห์ละครั้ง)

## 7. Monitoring

| สัญญาณ | ดูที่ไหน | ทำอะไร |
|---|---|---|
| เว็บล่ม / ฐานข้อมูล / schema / cron | Uptime monitor (บริการใดก็ได้) เรียก `https://www.your-domain.com/api/health` ทุก 1–5 นาที แจ้งเตือนเมื่อไม่ใช่ 200 | ดูตารางเหตุขัดข้องข้อ 9 |
| ความพร้อม, งานค้าง, cron, error 24 ชม. | Admin → สถานะระบบ (ดูทุกเช้า) | ทำตามข้อความ "วิธีแก้" ของแต่ละรายการ |
| ข้อผิดพลาดของเซิร์ฟเวอร์ | Admin → สถานะระบบ → ข้อผิดพลาดล่าสุด (เก็บ 30 วัน) และ Cloudflare → Workers & Pages → phasakura → Observability / Logs (7 วัน, ค้นด้วย Request ID) | Request ID เดียวกันอยู่ใน header `X-Request-Id` ของทุก API response |
| ส่ง LINE / CAPI ไม่สำเร็จ | Settings → LINE → Delivery log, Marketing → CAPI | ตรวจ secret / token หมดอายุ แล้ว Retry |
| การเข้าสู่ระบบผิดปกติ, rate limit | Administration → Security events | ระงับผู้ใช้ / บังคับออกจากระบบ |
| ใครแก้อะไร | Administration → Audit logs | — |
| การใช้งาน / โควตา | Cloudflare → Workers & Pages / D1 → Metrics | ขนาด D1, จำนวน request |

`/api/health` ตอบ `{"status","database","schema","cron","time"}` เท่านั้น (ไม่มีข้อมูลตั้งค่า):
`schema: outdated` = ยังไม่ได้ migrate, `cron: stale` = cron ไม่ทำงานเกิน 5 นาที (การจองค้างจะไม่หมดเวลา,
LINE / CAPI ไม่ถูกส่ง), `cron: unknown` = ยังไม่เคยทำงาน (ปกติในนาทีแรกหลัง deploy ครั้งแรก)

## 8. Error logging — อะไรถูกบันทึก

- **Workers Logs**: ทุก `console` ของ Worker เป็น JSON (`level`, `message`, `requestId`) — ไม่มีรหัสผ่าน, token, secret
- **error_events (D1)**: เฉพาะ error ที่ไม่คาดคิด (HTTP 500, หน้าเว็บที่ต้องแสดงแบบลดรูป, งาน cron ล้ม) — เก็บ method + path
  (ไม่มี query string), ชื่อ error และข้อความที่ลบอีเมล / เบอร์โทร / token ออกแล้ว, สูงสุด 20 รายการ/นาที/instance, ลบอัตโนมัติหลัง 30 วัน
- **system_heartbeats**: cron ทุกนาทีบันทึกเวลา, ระยะเวลา, งานที่ล้ม
- **security_events / audit_logs**: ตามเดิม (Phase 3, 14)

## 9. เหตุขัดข้องและการแก้

| อาการ | ทำ |
|---|---|
| Deploy ใหม่แล้วพัง | `npx wrangler rollback` (กลับไป version ก่อนหน้า) — migration ที่ apply แล้วไม่ถูกย้อน แต่ทุก migration เป็นแบบเพิ่ม โค้ดเก่าทำงานต่อได้ |
| `/api/health` 503, `schema: outdated` | `npm run db:backup` แล้ว `npm run db:migrate:remote` |
| `cron: stale` | Cloudflare → Worker → Settings → Triggers: ต้องมี `* * * * *`; ดู Logs ของ cron; ดู "งานเบื้องหลัง" ในสถานะระบบว่างานไหนล้ม |
| `database: unavailable` | ดู https://www.cloudflarestatus.com และ Logs |
| แผนที่ย่อท้ายเว็บไม่ขึ้น | ตรวจว่ามี ละติจูด / ลองจิจูด ใน Settings → Website; Logs ค้น `map_tile_unavailable` (เหตุจาก tile.openstreetmap.org) |
| ข้อมูลผิด / ถูกลบ | หยุดแก้ไขเพิ่ม → `npm run db:backup` → Time Travel ไปก่อนเกิดเหตุ (ข้อ 6) |
| Secret รั่ว | หมุนค่าใหม่ทันที (ข้อ 4), ดู Audit / Security events |
| บัญชีแอดมินถูกใช้ผิด | SUPER_ADMIN อีกคนระงับบัญชีนั้น (ระงับ = ตัดทุก session) แล้วตรวจ Audit logs |
| SUPER_ADMIN ลืมรหัสทุกคน | `npm run admin:bootstrap` ใช้ไม่ได้ถ้ายังมี SUPER_ADMIN ที่ ACTIVE — ให้ SUPER_ADMIN อีกคนรีเซ็ต (จึงต้องมี ≥ 2 คน) |

## 10. ทุกครั้งที่อัปเดต (release)

```bash
git pull && npm ci
npm run check                           # typecheck, lint, static checks, unit tests
npm run test:e2e                        # (แนะนำ) browser suites
npm run release                         # preflight → backup → migrate → build → deploy
npm run smoke -- https://www.your-domain.com
```

แล้วเปิด Admin → สถานะระบบ ดูว่า "Database up to date" และ cron ปกติ

## 11. Final smoke test (ครั้งแรกก่อนประกาศเปิด)

1. `SMOKE_ADMIN_IDENTIFIER=… SMOKE_ADMIN_PASSWORD=… npm run smoke -- https://www.your-domain.com` → 0 error
   (ตั้งตัวแปรใน environment เท่านั้น ห้ามพิมพ์รหัสผ่านใน command line)
2. เปิดเว็บบนมือถือและคอมพิวเตอร์ ทั้ง TH / EN / 中文 — เมนู, รูป, ฟอนต์, ปุ่มจอง, banner คุกกี้
3. จองจริง 1 รายการ (ราคาต่ำสุด) → ดู QR / บัญชีรับเงิน → อัปโหลดสลิป → ตรวจใน Admin → ยืนยัน
   → LINE แจ้งพนักงาน → GA4 Realtime / Meta Test events เห็น Purchase ครั้งเดียว → ยกเลิกการจองทดสอบ
4. ค้นหาการจองด้วย Booking ID + เบอร์โทร
5. Search Console: URL Inspection หน้าแรก → "URL is available to Google"
6. Uptime monitor แจ้งเตือนได้จริง (ลองหยุดชั่วคราวหรือใช้ปุ่ม test ของบริการ)
7. ทำ `npm run db:backup` ครั้งแรก และซ้อมกู้คืนลงฐานข้อมูลทดลอง
