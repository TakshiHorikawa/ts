import json, sys, tempfile, threading, unittest, urllib.error, urllib.request
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from server import App, Bad, Preview, serve  # noqa: E402

SAMPLE = (ROOT / "samples/products.csv").read_text(encoding="utf-8-sig")


class Case(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.app = App(self.tmp.name)
        self.addCleanup(self.app.db.close)
        self.admin = self.app.dispatch("admin/login", {"pin": "1234"}, None)["token"]
        self.do("import", csv=SAMPLE)

    def do(self, path, token="admin", **d):
        return self.app.dispatch(path, {"staff": "田中", **d}, self.admin if token == "admin" else token)

    def p(self, i):
        return self.app.product(i)

    def test_import_roundtrip_and_preview(self):
        self.assertEqual(len(self.app.state()["products"]), 8)
        self.assertEqual((self.p(2)["cost"], self.p(2)["expiry"]), (3200, "2027-03-31"))
        with self.assertRaises(Preview) as c:
            self.do("import", csv=self.app.export("products").decode("utf-8-sig"), dry=True)
        self.assertEqual((c.exception.result["added"], c.exception.result["updated"]), (0, 8))

    def test_import_error_changes_nothing(self):
        with self.assertRaises(Preview) as c:
            self.do("import", csv="商品名,原価（最新）\n新商品,100\n別商品,#VALUE!\n")
        self.assertEqual(c.exception.result["error_count"], 1)
        self.assertEqual(len(self.app.state()["products"]), 8)

    def test_import_blank_cells_keep_values_and_formula_text_is_safe(self):
        self.do("import", csv="商品コード,商品名,原価（最新）,販売価格\nNo.001,○○フード,\"¥1,900\",\n")
        self.assertEqual((self.p(1)["cost"], self.p(1)["price"]), (1900, 2600))
        self.do("product/save", fields={"name": "=1+1"})
        self.assertIn("'=1+1", self.app.export("products").decode())

    def test_price_needs_admin_but_first_price_does_not(self):
        with self.assertRaises(Bad):
            self.do("product/save", token=None, id=1, fields={"price": 9999})
        with self.assertRaises(Bad):
            self.do("price/confirm", token=None, id=1, price=9999)
        self.do("product/save", token=None, id=1, fields={"price_draft": 2800, "cost": 1950})
        self.assertEqual((self.p(1)["price"], self.p(1)["price_draft"]), (2600, 2800))
        self.assertEqual(self.p(1)["cost_date"], date.today().isoformat())
        self.do("price/confirm", id=1, price=2800)
        self.assertEqual((self.p(1)["price"], self.p(1)["price_draft"]), (2800, None))
        self.do("product/save", token=None, fields={"name": "新商品", "price": 500})
        self.assertEqual(self.p(9)["price"], 500)
        self.assertEqual(self.p(9)["code"], "No.009")

    def test_pin_lockout(self):
        for _ in range(5):
            with self.assertRaises(Bad):
                self.app.dispatch("admin/login", {"pin": "0000"}, None)
        with self.assertRaises(Bad) as c:
            self.app.dispatch("admin/login", {"pin": "1234"}, None)
        self.assertEqual(c.exception.status, 429)

    def test_order_flow_prevents_duplicates(self):
        self.do("order/add", id=2)
        with self.assertRaises(Bad):
            self.do("order/add", id=2)
        self.do("order/place", items=[{"id": 2, "qty": 3}])
        with self.assertRaises(Bad):
            self.do("order/place", items=[{"id": 6, "qty": 3}, {"id": 2, "qty": 3}])
        orders = self.app.open_orders()
        self.assertEqual(len(orders), 1)  # 途中で失敗したら全体を取り消す
        oid = orders[0]["id"]
        self.do("order/receive", id=oid, qty=2, wait_rest=True, cost=3300, expiry="2028-01-31", lot="X")
        self.assertEqual((self.p(2)["stock"], self.p(2)["cost"]), (4, 3300))
        self.assertEqual((self.p(2)["expiry"], self.p(2)["lot"]), ("2027-03-31", "B1042"))
        self.do("order/receive", id=oid, qty=1)
        self.assertEqual((self.p(2)["stock"], self.app.open_orders()), (5, []))
        with self.assertRaises(Bad):
            self.do("order/receive", id=oid, qty=1)

    def test_moves(self):
        self.do("stock/move", id=1, kind="出庫", qty=2)
        self.assertEqual(self.p(1)["stock"], 4)
        with self.assertRaises(Bad):
            self.do("stock/move", id=1, kind="出庫", qty=5)
        self.do("stock/check", id=1, stock="0", expiry="")
        self.assertEqual((self.p(1)["stock"], self.p(1)["expiry"]), (0, None))
        for bad in ("-1", "abc", "nan", None):
            with self.assertRaises(Bad):
                self.do("stock/check", id=1, stock=bad)

    def test_stocktake_diff_survives_sales_and_recount(self):
        self.do("stocktake/start")
        self.do("stocktake/count", id=3, actual=10)   # 理論12 → 差異-2
        self.do("stock/move", id=3, kind="出庫", qty=1)
        self.assertEqual(self.p(3)["stock"], 9)
        r = self.do("stocktake/count", id=3, actual=11)  # 数え直し
        self.assertEqual((r["line"]["row"]["theory"], self.p(3)["stock"]), (12, 10))
        self.do("stocktake/count", id=3, actual=None)
        self.assertEqual(self.p(3)["stock"], 11)
        self.do("stocktake/count", id=3, actual=10)
        self.do("stocktake/close")
        self.assertEqual(self.app.past_stocktakes()[0]["diff"], -980)
        with self.assertRaises(Bad):
            self.do("stocktake/count", id=3, actual=1)

    def test_backup(self):
        self.app.backup()
        self.assertEqual(len(list(Path(self.tmp.name, "backups").glob("*.db"))), 1)

    def test_http(self):
        srv = serve(self.app, "127.0.0.1", 0)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        url = f"http://127.0.0.1:{srv.server_port}"
        op = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        state = json.load(op.open(url + "/api/state"))
        self.assertNotIn("pin", state["settings"])
        with self.assertRaises(urllib.error.HTTPError) as c:
            op.open(url + "/api/stock/move", data=b"{}")
        self.assertEqual(c.exception.code, 403)
        c.exception.close()
        with self.assertRaises(urllib.error.HTTPError) as c:
            op.open(url + "/../server.py")
        c.exception.close()


if __name__ == "__main__":
    unittest.main()
