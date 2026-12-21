#!/usr/bin/env python3
"""在庫・価格管理システム(動物病院向け)。Python 標準ライブラリだけで動くサーバー。"""
import argparse, csv, gzip, hashlib, hmac, io, json, math, os, re, secrets, sqlite3, sys, threading, time
from datetime import date, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, urlparse

BASE = Path(__file__).resolve().parent
STATIC = {"/": ("index.html", "text/html"), "/app.js": ("app.js", "text/javascript"),
          "/style.css": ("style.css", "text/css")}

SCHEMA = """
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS choices(kind TEXT, name TEXT, note TEXT NOT NULL DEFAULT '', PRIMARY KEY(kind,name));
CREATE TABLE IF NOT EXISTS products(
  id INTEGER PRIMARY KEY, code TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT '', spec TEXT NOT NULL DEFAULT '', supplier TEXT NOT NULL DEFAULT '',
  unit TEXT NOT NULL DEFAULT '', cost REAL, cost_date TEXT, price REAL, price_draft REAL,
  location TEXT NOT NULL DEFAULT '', stock REAL, reserved REAL NOT NULL DEFAULT 0,
  target REAL, reorder REAL, expiry TEXT, lot TEXT NOT NULL DEFAULT '', checked_at TEXT,
  weekly INTEGER NOT NULL DEFAULT 1, active INTEGER NOT NULL DEFAULT 1, note TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS moves(
  id INTEGER PRIMARY KEY, product_id INTEGER NOT NULL REFERENCES products(id), at TEXT NOT NULL,
  staff TEXT NOT NULL, kind TEXT NOT NULL, delta REAL, stock_after REAL, note TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS moves_product ON moves(product_id, id);
CREATE TABLE IF NOT EXISTS prices(
  id INTEGER PRIMARY KEY, product_id INTEGER NOT NULL REFERENCES products(id), at TEXT NOT NULL,
  staff TEXT NOT NULL, field TEXT NOT NULL, old REAL, new REAL);
CREATE TABLE IF NOT EXISTS orders(
  id INTEGER PRIMARY KEY, product_id INTEGER NOT NULL REFERENCES products(id),
  status TEXT NOT NULL CHECK(status IN ('box','ordered','received','cancelled')), qty REAL,
  added_at TEXT, added_by TEXT, ordered_at TEXT, ordered_by TEXT,
  received_at TEXT, received_by TEXT, received_qty REAL NOT NULL DEFAULT 0);
CREATE UNIQUE INDEX IF NOT EXISTS one_open_order ON orders(product_id) WHERE status IN ('box','ordered');
CREATE TABLE IF NOT EXISTS stocktakes(
  id INTEGER PRIMARY KEY, started_at TEXT NOT NULL, started_by TEXT NOT NULL, closed_at TEXT, closed_by TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS one_open_stocktake ON stocktakes((1)) WHERE closed_at IS NULL;
CREATE TABLE IF NOT EXISTS stocktake_lines(
  stocktake_id INTEGER NOT NULL REFERENCES stocktakes(id), product_id INTEGER NOT NULL REFERENCES products(id),
  theory REAL, actual REAL NOT NULL, cost REAL, at TEXT NOT NULL, staff TEXT NOT NULL,
  PRIMARY KEY(stocktake_id, product_id));
"""
DEFAULTS = {"clinic": "どうぶつ病院", "thin_margin": "10", "target_margin": "30", "expiry_days": "30",
            "cost_stale_days": "90", "delivery_days": "3"}
CHOICES = {"category": ["薬品", "フード", "療法食", "消耗品", "その他"],
           "location": ["薬品庫", "冷蔵庫", "受付棚", "倉庫", "その他"]}

TEXT = {"name", "category", "spec", "supplier", "unit", "location", "lot", "note"}
NUMS = {"cost", "price", "price_draft", "reserved", "target", "reorder"}
DATES = {"cost_date", "expiry"}
FLAGS = {"weekly", "active"}
LABELS = {"code": "商品コード", "name": "商品名", "category": "分類", "spec": "容量・規格", "supplier": "仕入先",
          "unit": "単位", "cost": "原価(最新)", "cost_date": "原価の更新日", "price": "販売価格",
          "location": "置き場所", "stock": "現在の在庫数", "reserved": "取り置き数", "target": "適正在庫数",
          "reorder": "発注の目安", "expiry": "使用期限", "lot": "ロット", "weekly": "週次チェック", "note": "備考"}


class Bad(Exception):
    def __init__(self, msg, status=400):
        super().__init__(msg)
        self.status = status


def now():
    return datetime.now().isoformat(timespec="seconds")


def number(v, label="数値", blank=True):
    if v is None or (isinstance(v, str) and not v.strip()):
        if blank:
            return None
        raise Bad(f"{label}を入力してください")
    try:
        if isinstance(v, bool):
            raise ValueError
        n = float(re.sub(r"[,\u5186\u00a5\uffe5\s]", "", v) if isinstance(v, str) else v)
        if not math.isfinite(n) or n < 0 or n > 1e9:
            raise ValueError
        return round(n, 3)
    except (ValueError, TypeError):
        raise Bad(f"{label}は0以上の数字で入力してください") from None


def isodate(v, label="日付"):
    if v is None or not str(v).strip():
        return None
    m = re.match(r"^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?:[ T].*)?$", str(v).strip())
    try:
        return date(*map(int, m.groups())).isoformat()
    except (AttributeError, ValueError):
        raise Bad(f"{label}は 2027/3/31 の形で入力してください") from None


def fmt(n):
    return "" if n is None else f"{n:g}" if abs(n) < 1e6 else str(int(n) if n == int(n) else n)


class App:
    def __init__(self, data_dir):
        self.dir = Path(data_dir)
        self.dir.mkdir(parents=True, exist_ok=True)
        self.lock = threading.RLock()
        self.db = sqlite3.connect(self.dir / "zaiko.db", check_same_thread=False, isolation_level=None)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA foreign_keys=ON")
        fresh = not self.db.execute("SELECT 1 FROM sqlite_master WHERE name='settings'").fetchone()
        self.db.executescript(SCHEMA)
        for k, v in DEFAULTS.items():
            self.db.execute("INSERT OR IGNORE INTO settings VALUES(?,?)", (k, v))
        if fresh:
            for kind, names in CHOICES.items():
                self.db.executemany("INSERT INTO choices(kind,name) VALUES(?,?)", [(kind, n) for n in names])
        self.boot, self.n = secrets.token_hex(4), 0
        self.tokens, self.fails = {}, []

    # ---- 共通 ----
    def q(self, sql, *a):
        return [dict(r) for r in self.db.execute(sql, a)]

    def one(self, sql, *a):
        r = self.db.execute(sql, a).fetchone()
        return dict(r) if r else None

    def settings(self):
        return {r["key"]: r["value"] for r in self.q("SELECT * FROM settings")}

    def rev(self):
        return f"{self.boot}-{self.n}"

    def product(self, pid):
        p = self.one("SELECT * FROM products WHERE id=?", pid)
        if not p:
            raise Bad("商品が見つかりません", 404)
        return p

    def update(self, pid, **f):
        self.db.execute(f"UPDATE products SET {','.join(k + '=?' for k in f)} WHERE id=?", (*f.values(), pid))

    def move(self, p, staff, kind, after, note="", delta=None):
        """在庫数を変えて履歴を残す。在庫数の変更は必ずここを通す。"""
        after = None if after is None else round(after, 3)
        if delta is None:
            delta = None if after is None or p["stock"] is None else round(after - p["stock"], 3)
        self.update(p["id"], stock=after)
        self.db.execute("INSERT INTO moves(product_id,at,staff,kind,delta,stock_after,note) VALUES(?,?,?,?,?,?,?)",
                        (p["id"], now(), staff, kind, delta, after, note))
        p["stock"] = after

    def log_price(self, p, staff, field, new):
        if p[field] != new:
            self.db.execute("INSERT INTO prices(product_id,at,staff,field,old,new) VALUES(?,?,?,?,?,?)",
                            (p["id"], now(), staff, field, p[field], new))

    def next_code(self):
        nums = [int(m[1]) for r in self.db.execute("SELECT code FROM products")
                if (m := re.fullmatch(r"No\.(\d+)", r[0]))]
        return f"No.{max(nums, default=0) + 1:03d}"

    def clean(self, d):
        out = {}
        for k, v in d.items():
            if k in TEXT:
                out[k] = str(v or "").strip()[:300]
            elif k in NUMS:
                out[k] = number(v, LABELS.get(k, "価格案"))
            elif k in DATES:
                out[k] = isodate(v, LABELS[k])
            elif k in FLAGS:
                out[k] = 1 if v else 0
        if "reserved" in out:
            out["reserved"] = out["reserved"] or 0
        if "name" in out and not out["name"]:
            raise Bad("商品名を入力してください")
        return out

    def open_orders(self):
        return self.q("SELECT * FROM orders WHERE status IN ('box','ordered') ORDER BY id")

    def current_stocktake(self):
        s = self.one("SELECT * FROM stocktakes WHERE closed_at IS NULL")
        if s:
            s["lines"] = self.q("SELECT * FROM stocktake_lines WHERE stocktake_id=?", s["id"])
        return s

    def state(self):
        s = self.settings()
        pin = bool(s.pop("pin", None))
        return {"rev": self.rev(), "today": date.today().isoformat(), "settings": s, "pin_set": pin,
                "choices": self.q("SELECT * FROM choices ORDER BY kind, rowid"),
                "products": self.q("SELECT * FROM products ORDER BY id"),
                "orders": self.open_orders(), "stocktake": self.current_stocktake(),
                "moves": self.q("SELECT m.*, p.name, p.spec FROM moves m JOIN products p ON p.id=m.product_id "
                                "ORDER BY m.id DESC LIMIT 8")}

    # ---- 院長PIN ----
    @staticmethod
    def pin_hash(pin, salt):
        return salt + ":" + hashlib.pbkdf2_hmac("sha256", pin.encode(), bytes.fromhex(salt), 200_000).hex()

    def is_admin(self, token):
        return self.tokens.get(token or "", 0) > time.time()

    def need_admin(self, token):
        if not self.is_admin(token):
            raise Bad("この操作には院長PINが必要です", 403)

    def grant(self):
        t = secrets.token_urlsafe(24)
        self.tokens[t] = time.time() + 4 * 3600
        return {"token": t}

    # ---- 操作 ----
    def dispatch(self, path, d, token):
        """POST /api/... を1つのトランザクションで処理する。"""
        fn = getattr(self, "do_" + path.replace("/", "_"), None)
        if not fn:
            raise Bad("見つかりません", 404)
        if not isinstance(d, dict):
            raise Bad("送信内容が正しくありません")
        staff = str(d.get("staff") or "").strip()[:40]
        if not staff and not path.startswith("admin"):
            raise Bad("記入者を選んでください")
        with self.lock:
            self.db.execute("BEGIN IMMEDIATE")
            try:
                out = fn(d, staff, token) or {}
                self.db.execute("COMMIT")
            except BaseException:
                self.db.execute("ROLLBACK")
                raise
            if out.pop("quiet", False):
                return out
            prev = self.rev()
            self.n += 1
            return {"prev": prev, "rev": self.rev(), "orders": self.open_orders(), **out}

    def do_admin_login(self, d, staff, token):
        saved, pin = self.settings().get("pin"), str(d.get("pin") or "")
        self.fails = [t for t in self.fails if t > time.time() - 300]
        if len(self.fails) >= 5:
            raise Bad("PINの間違いが続いたため、5分ほど待ってからやり直してください", 429)
        if not saved:
            if not re.fullmatch(r"\d{4,12}", pin):
                raise Bad("PINは4〜12桁の数字で決めてください")
            self.db.execute("INSERT INTO settings VALUES('pin',?)", (self.pin_hash(pin, secrets.token_hex(16)),))
            return self.grant()
        if not hmac.compare_digest(saved, self.pin_hash(pin, saved.split(":")[0])):
            self.fails.append(time.time())
            raise Bad("PINが違います", 403)
        return {**self.grant(), "quiet": True}

    def do_product_save(self, d, staff, token):
        f = self.clean(d.get("fields") or {})
        pid = d.get("id")
        if pid:
            p = self.product(pid)
        else:
            if not f.get("name"):
                raise Bad("商品名を入力してください")
            dup = self.one("SELECT code FROM products WHERE active=1 AND name=? AND spec=?", f["name"], f.get("spec", ""))
            if dup:
                raise Bad(f"同じ商品名・規格が {dup['code']} に登録されています")
            cur = self.db.execute("INSERT INTO products(code,name) VALUES(?,?)", (self.next_code(), f["name"]))
            p = self.product(cur.lastrowid)
        # 登録済みの販売価格を変えられるのは院長だけ。未設定の価格の登録は誰でもできる。
        if "price" in f and p["price"] is not None and f["price"] != p["price"]:
            self.need_admin(token)
        if "active" in f and not f["active"] and p["active"]:
            if self.one("SELECT 1 FROM orders WHERE product_id=? AND status IN ('box','ordered')", p["id"]):
                raise Bad("発注中の商品です。先に納品か取り消しをしてください")
        if "cost" in f and f["cost"] != p["cost"] and ("cost_date" not in f or f["cost_date"] == p["cost_date"]):
            f["cost_date"] = date.today().isoformat() if f["cost"] is not None else None
        for k in ("cost", "price"):
            if k in f:
                self.log_price(p, staff, k, f[k])
        if "price" in f and f["price"] != p["price"]:
            f["price_draft"] = None
        if f:
            self.update(p["id"], **f)
        stock = number((d.get("fields") or {}).get("stock"), "在庫数") if not pid else None
        if stock is not None:
            self.move(self.product(p["id"]), staff, "登録", stock)
        return {"products": [self.product(p["id"])]}

    def do_stock_check(self, d, staff, token):
        p = self.product(d.get("id"))
        n = number(d.get("stock"), "在庫数", blank=False)
        f = self.clean({k: d[k] for k in ("expiry", "lot") if k in d})
        self.move(p, staff, "チェック", n)
        self.update(p["id"], checked_at=now(), **f)
        return {"products": [self.product(p["id"])]}

    def do_stock_move(self, d, staff, token):
        p, kind = self.product(d.get("id")), d.get("kind")
        if kind not in ("入庫", "出庫", "廃棄"):
            raise Bad("種類が正しくありません")
        n = number(d.get("qty"), "数量", blank=False)
        if not n:
            raise Bad("数量を入力してください")
        if p["stock"] is None:
            raise Bad("先に在庫チェックで現在の在庫数を入れてください")
        after = p["stock"] + (n if kind == "入庫" else -n)
        if after < 0:
            raise Bad(f"在庫は {fmt(p['stock'])} です。数が合わないときは在庫チェックで実数を入れてください")
        self.move(p, staff, kind, after, str(d.get("note") or "")[:300])
        return {"products": [self.product(p["id"])]}

    def do_order_add(self, d, staff, token):
        p = self.product(d.get("id"))
        o = self.one("SELECT * FROM orders WHERE product_id=? AND status IN ('box','ordered')", p["id"])
        if o:
            raise Bad(f"{o['ordered_at'][:10]} に発注済みです(納品待ち)" if o["status"] == "ordered"
                      else "すでに発注箱に入っています", 409)
        self.db.execute("INSERT INTO orders(product_id,status,added_at,added_by) VALUES(?,'box',?,?)",
                        (p["id"], now(), staff))

    def do_order_place(self, d, staff, token):
        items = d.get("items") or []
        if not items:
            raise Bad("発注する商品を選んでください")
        for it in items:
            p = self.product(it.get("id"))
            n = number(it.get("qty"), f"{p['name']} の発注数", blank=False)
            if not n:
                raise Bad(f"{p['name']} の発注数を入力してください")
            o = self.one("SELECT * FROM orders WHERE product_id=? AND status IN ('box','ordered')", p["id"])
            if o and o["status"] == "ordered":
                raise Bad(f"{p['name']} は {o['ordered_by']} さんが発注済みです。画面を確認してください", 409)
            if o:
                self.db.execute("UPDATE orders SET status='ordered',qty=?,ordered_at=?,ordered_by=? WHERE id=?",
                                (n, now(), staff, o["id"]))
            else:
                self.db.execute("INSERT INTO orders(product_id,status,qty,added_at,added_by,ordered_at,ordered_by) "
                                "VALUES(?,'ordered',?,?,?,?,?)", (p["id"], n, now(), staff, now(), staff))

    def do_order_cancel(self, d, staff, token):
        c = self.db.execute("UPDATE orders SET status='cancelled' WHERE id=? AND status IN ('box','ordered')", (d.get("id"),))
        if not c.rowcount:
            raise Bad("この発注はすでに処理されています", 409)

    def do_order_receive(self, d, staff, token):
        o = self.one("SELECT * FROM orders WHERE id=? AND status='ordered'", d.get("id"))
        if not o:
            raise Bad("この発注はすでに処理されています", 409)
        n = number(d.get("qty"), "届いた数", blank=False)
        if not n:
            raise Bad("届いた数を入力してください")
        p = self.product(o["product_id"])
        f = self.clean({k: d[k] for k in ("cost", "expiry", "lot") if d.get(k) not in (None, "")})
        if "cost" in f:
            self.log_price(p, staff, "cost", f["cost"])
            f["cost_date"] = date.today().isoformat()
        # 期限は「いちばん近いロット」を持つ。古い在庫が残っている間は近い方を残す。
        if f.get("expiry") and p["stock"] and p["expiry"] and p["expiry"] <= f["expiry"]:
            f.pop("expiry"), f.pop("lot", None)
        if f:
            self.update(p["id"], **f)
        # 在庫数が未入力の商品は、納品分だけを在庫とみなさず未入力のままにする。
        self.move(p, staff, "納品", None if p["stock"] is None else p["stock"] + n, delta=n)
        left = round((o["qty"] or 0) - n, 3)
        if d.get("wait_rest") and left > 0:
            self.db.execute("UPDATE orders SET qty=?,received_qty=received_qty+? WHERE id=?", (left, n, o["id"]))
        else:
            self.db.execute("UPDATE orders SET status='received',received_qty=received_qty+?,received_at=?,received_by=? "
                            "WHERE id=?", (n, now(), staff, o["id"]))
        return {"products": [self.product(p["id"])]}

    def do_price_confirm(self, d, staff, token):
        self.need_admin(token)
        p = self.product(d.get("id"))
        n = number(d.get("price"), "販売価格", blank=False)
        self.log_price(p, staff, "price", n)
        self.update(p["id"], price=n, price_draft=None)
        return {"products": [self.product(p["id"])]}

    def do_stocktake_start(self, d, staff, token):
        if self.current_stocktake():
            raise Bad("棚卸はすでに始まっています", 409)
        self.db.execute("INSERT INTO stocktakes(started_at,started_by) VALUES(?,?)", (now(), staff))
        return {"stocktake": self.current_stocktake()}

    def do_stocktake_count(self, d, staff, token):
        s = self.current_stocktake()
        if not s:
            raise Bad("棚卸は終了しています", 409)
        p = self.product(d.get("id"))
        n = number(d.get("actual"), "実際の在庫数")
        old = next((x for x in s["lines"] if x["product_id"] == p["id"]), None)
        if n is None:
            if old:  # 数え直しのための取り消し。最初の理論在庫との差だけ戻す。
                back = None if old["theory"] is None or p["stock"] is None else p["stock"] - old["actual"] + old["theory"]
                self.move(p, staff, "棚卸取消", back)
                self.db.execute("DELETE FROM stocktake_lines WHERE stocktake_id=? AND product_id=?", (s["id"], p["id"]))
        else:
            theory = old["theory"] if old else p["stock"]
            after = max(0, (p["stock"] or 0) + n - old["actual"]) if old else n
            self.move(p, staff, "棚卸", after)
            self.db.execute("INSERT OR REPLACE INTO stocktake_lines VALUES(?,?,?,?,?,?,?)",
                            (s["id"], p["id"], theory, n, p["cost"], now(), staff))
        return {"products": [self.product(p["id"])],
                "line": {"product_id": p["id"], "row": self.one(
                    "SELECT * FROM stocktake_lines WHERE stocktake_id=? AND product_id=?", s["id"], p["id"])}}

    def do_stocktake_close(self, d, staff, token):
        c = self.db.execute("UPDATE stocktakes SET closed_at=?,closed_by=? WHERE closed_at IS NULL", (now(), staff))
        if not c.rowcount:
            raise Bad("棚卸は終了しています", 409)
        return {"stocktake": None}

    def do_settings_save(self, d, staff, token):
        self.need_admin(token)
        for k, v in (d.get("settings") or {}).items():
            if k not in DEFAULTS:
                continue
            if k != "clinic":
                n = number(v, "設定値", blank=False)
                if k.endswith("margin") and n >= 100:
                    raise Bad("粗利率は100%未満で入力してください")
                v = fmt(n)
            elif not str(v).strip():
                raise Bad("病院名を入力してください")
            self.db.execute("UPDATE settings SET value=? WHERE key=?", (str(v).strip()[:80], k))
        return {"reload": True}

    def do_choice_save(self, d, staff, token):
        kind, name = d.get("kind"), str(d.get("name") or "").strip()[:60]
        if kind not in ("category", "location", "supplier", "staff") or not name:
            raise Bad("名前を入力してください")
        self.db.execute("INSERT INTO choices(kind,name,note) VALUES(?,?,?) ON CONFLICT(kind,name) DO UPDATE SET note=excluded.note",
                        (kind, name, str(d.get("note") or "").strip()[:200]))
        return {"reload": True}

    def do_choice_delete(self, d, staff, token):
        self.db.execute("DELETE FROM choices WHERE kind=? AND name=?", (d.get("kind"), d.get("name")))
        return {"reload": True}

    # ---- CSV ----
    def do_import(self, d, staff, token):
        self.need_admin(token)
        rows = list(csv.reader(io.StringIO(str(d.get("csv") or ""), newline="")))
        norm = lambda s: s.strip().translate({0xFF08: "(", 0xFF09: ")", 10: None})
        names = {v: k for k, v in LABELS.items()}
        names["原価"] = "cost"
        head = next((i for i, r in enumerate(rows[:10]) if "商品名" in map(norm, r)), None)
        if head is None:
            raise Bad("「商品名」の見出しが見つかりません。商品マスタか在庫管理のシートをCSVで保存してください")
        cols = [names.get(norm(c)) for c in rows[head]]
        added = updated = 0
        errors = []
        by_code = {p["code"]: p for p in self.q("SELECT * FROM products")}
        by_name = {}
        for p in by_code.values():
            by_name.setdefault(p["name"], []).append(p)
        for i, r in enumerate(rows[head + 1:], head + 2):
            v = {}
            for c, x in zip(cols, r):
                x = x.strip()
                if c and x:
                    v[c] = x[1:] if len(x) > 1 and x[0] == "'" and x[1] in "=+-@" else x
            if not v.get("name"):
                continue
            try:
                code, stock = v.pop("code", None), number(v.pop("stock", None), "現在の在庫数")
                if "weekly" in v:
                    v["weekly"] = v["weekly"] not in ("0", "×", "対象外", "いいえ")
                f = self.clean(v)
                p = by_code.get(code)
                if p and p["name"] != f["name"]:
                    raise Bad(f"{code} は「{p['name']}」として登録済みです")
                if not p:
                    same = [x for x in by_name.get(f["name"], []) if "spec" not in f or x["spec"] == f["spec"]]
                    if len(same) > 1:
                        raise Bad("同じ商品名が複数あります。商品コードか容量・規格を入れてください")
                    p = same[0] if same else None
                if p:
                    updated += 1
                else:
                    cur = self.db.execute("INSERT INTO products(code,name) VALUES(?,?)", (code or self.next_code(), f["name"]))
                    p = self.product(cur.lastrowid)
                    by_code[p["code"]] = p
                    by_name.setdefault(p["name"], []).append(p)
                    added += 1
                if "cost" in f and "cost_date" not in f and f["cost"] != p["cost"]:
                    f["cost_date"] = date.today().isoformat()
                for k in ("cost", "price"):
                    if k in f:
                        self.log_price(p, staff, k, f[k])
                self.update(p["id"], **f)
                p.update(f)
                if stock is not None and stock != p["stock"]:
                    self.move(p, staff, "取込", stock)
                for kind in ("category", "location", "supplier"):
                    if f.get(kind):
                        self.db.execute("INSERT OR IGNORE INTO choices(kind,name) VALUES(?,?)", (kind, f[kind]))
            except Bad as e:
                errors.append(f"{i}行目 {v.get('name', '')}: {e}")
        result = {"added": added, "updated": updated, "errors": errors[:50], "error_count": len(errors)}
        if errors or d.get("dry"):  # 1行でもエラーがあれば全体を取り込まない
            raise Preview(result)
        return {**result, "reload": True}

    def export(self, kind, sid=None):
        ps = self.q("SELECT * FROM products WHERE active=1 ORDER BY id")
        if kind == "stocktake":
            head = ["商品コード", "商品名", "容量・規格", "置き場所", "理論在庫数", "実際の在庫数", "差異", "原価", "差異金額", "在庫金額", "記入者", "記入日時"]
            body = []
            for r in self.q("SELECT l.*,p.code,p.name,p.spec,p.location FROM stocktake_lines l JOIN products p "
                            "ON p.id=l.product_id WHERE stocktake_id=? ORDER BY p.id", sid):
                diff = None if r["theory"] is None else round(r["actual"] - r["theory"], 3)
                amt = lambda n: None if n is None or r["cost"] is None else round(n * r["cost"], 2)
                body.append([r["code"], r["name"], r["spec"], r["location"], r["theory"], r["actual"], diff, r["cost"],
                             amt(diff), amt(r["actual"]), r["staff"], r["at"]])
        elif kind == "products":
            head, keys = list(LABELS.values()), list(LABELS)
            body = [[p[k] for k in keys] for p in ps]
        else:
            raise Bad("見つかりません", 404)
        def safe(x):
            if isinstance(x, (int, float)):
                return int(x) if x == int(x) else x
            return "" if x is None else "'" + x if x[:1] in ("=", "+", "-", "@") else x
        out = io.StringIO()
        w = csv.writer(out)
        w.writerow(head)
        w.writerows([safe(x) for x in r] for r in body)
        return ("\ufeff" + out.getvalue()).encode()

    def history(self, pid):
        self.product(pid)
        return {"moves": self.q("SELECT * FROM moves WHERE product_id=? ORDER BY id DESC LIMIT 50", pid),
                "prices": self.q("SELECT * FROM prices WHERE product_id=? ORDER BY id DESC LIMIT 30", pid),
                "orders": self.q("SELECT * FROM orders WHERE product_id=? AND ordered_at IS NOT NULL ORDER BY id DESC LIMIT 20", pid)}

    def past_stocktakes(self):
        return self.q("SELECT s.*, COUNT(l.product_id) AS n, SUM((l.actual-l.theory)*l.cost) AS diff, "
                      "SUM(l.actual*l.cost) AS value FROM stocktakes s LEFT JOIN stocktake_lines l "
                      "ON l.stocktake_id=s.id WHERE closed_at IS NOT NULL GROUP BY s.id ORDER BY s.id DESC")

    def backup(self):
        """1日1回、data/backups に控えを作る(30日分)。"""
        d = self.dir / "backups"
        d.mkdir(exist_ok=True)
        f = d / f"zaiko-{date.today():%Y%m%d}.db"
        if f.exists():
            return
        tmp = f.with_suffix(".tmp")
        with self.lock:
            dst = sqlite3.connect(tmp)
            try:
                self.db.backup(dst)
            finally:
                dst.close()
        os.replace(tmp, f)
        for old in sorted(d.glob("zaiko-*.db"))[:-30]:
            old.unlink()


class Preview(Exception):
    """取り込みの確認結果。例外として投げることで、確認中の変更をすべて取り消す。"""
    def __init__(self, result):
        self.result = result


class Handler(BaseHTTPRequestHandler):
    app = None
    server_version = "zaiko"

    def log_message(self, *a):
        pass

    def reply(self, body, ctype="application/json", status=200, filename=None):
        if not isinstance(body, bytes):
            body = json.dumps(body, ensure_ascii=False).encode()
        self.send_response(status)
        if len(body) > 2000 and "gzip" in self.headers.get("Accept-Encoding", ""):
            body = gzip.compress(body, 5)
            self.send_header("Content-Encoding", "gzip")
        self.send_header("Content-Type", ctype + "; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'")
        if filename:
            self.send_header("Content-Disposition", "attachment; filename*=UTF-8''" + quote(filename))
        self.end_headers()
        self.wfile.write(body)

    def handle_safely(self, fn):
        try:
            fn()
        except Preview as e:
            self.reply({"preview": True, **e.result})
        except Bad as e:
            self.reply({"error": str(e)}, status=e.status)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as e:
            print("エラー:", repr(e), file=sys.stderr)
            self.reply({"error": "サーバーでエラーが起きました"}, status=500)

    def do_GET(self):
        self.handle_safely(self.get)

    def do_POST(self):
        self.handle_safely(self.post)

    def get(self):
        u = urlparse(self.path)
        if u.path in STATIC:
            name, ctype = STATIC[u.path]
            return self.reply((BASE / "static" / name).read_bytes(), ctype)
        qs = parse_qs(u.query)
        try:
            pid = int(qs.get("id", ["0"])[0])
        except ValueError:
            raise Bad("番号が正しくありません") from None
        with self.app.lock:
            if u.path == "/api/state":
                out = self.app.state()
            elif u.path == "/api/rev":
                out = {"rev": self.app.rev(), "today": date.today().isoformat()}
            elif u.path == "/api/history":
                out = self.app.history(pid)
            elif u.path == "/api/stocktakes":
                out = self.app.past_stocktakes()
            elif u.path in ("/api/export/products", "/api/export/stocktake"):
                kind = u.path.rsplit("/", 1)[1]
                name = {"products": "商品リスト", "stocktake": "棚卸"}[kind]
                return self.reply(self.app.export(kind, pid), "text/csv", filename=f"{name}_{date.today():%Y%m%d}.csv")
            else:
                raise Bad("見つかりません", 404)
        self.reply(out)

    def post(self):
        # 独自ヘッダーを必須にして、他サイトからの不正な送信を防ぐ
        if self.headers.get("X-Zaiko") != "1" or not self.path.startswith("/api/"):
            raise Bad("この操作は受け付けられません", 403)
        try:
            size = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            raise Bad("送信内容が正しくありません") from None
        if not 0 <= size <= 10_000_000:
            self.close_connection = True
            raise Bad("ファイルが大きすぎます(10MBまで)", 413)
        try:
            d = json.loads(self.rfile.read(size) or b"{}")
        except ValueError:
            raise Bad("送信内容が正しくありません") from None
        self.reply(self.app.dispatch(self.path[5:], d, self.headers.get("X-Admin")))


def serve(app, host, port):
    handler = type("H", (Handler,), {"app": app})
    return ThreadingHTTPServer((host, port), handler)


def main():
    ap = argparse.ArgumentParser(description="在庫・価格管理システム")
    ap.add_argument("--host", default="127.0.0.1", help="院内の他の端末から使うときは 0.0.0.0")
    ap.add_argument("--port", type=int, default=8000)
    ap.add_argument("--data", default=str(BASE / "data"), help="データの保存先")
    ap.add_argument("--reset-pin", action="store_true", help="院長PINを消して決め直せるようにする")
    a = ap.parse_args()
    app = App(a.data)
    if a.reset_pin:
        app.db.execute("DELETE FROM settings WHERE key='pin'")
        return print("院長PINを消しました。次に価格を確定するときに新しいPINを決めてください。")

    def daily():
        while True:
            try:
                app.backup()
            except Exception as e:
                print("バックアップに失敗しました:", e, file=sys.stderr)
            time.sleep(3600)
    threading.Thread(target=daily, daemon=True).start()
    srv = serve(app, a.host, a.port)
    print(f"起動しました: http://{'localhost' if a.host in ('127.0.0.1', '0.0.0.0') else a.host}:{a.port}  (終了は Ctrl+C)")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
