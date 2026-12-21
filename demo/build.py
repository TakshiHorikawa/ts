"""体験版(サーバー不要の1ファイル)を demo/dist/index.html に作る。"""
from pathlib import Path
R = Path(__file__).resolve().parent.parent
t = lambda p: (R / p).read_text(encoding="utf-8")
h = t("static/index.html")
def put(a, b):
    global h
    assert h.count(a) == 1, a
    h = h.replace(a, b)
put("<title>在庫・価格管理</title>", '<title>在庫管理 体験版</title><meta name="claude:search" content="動物病院向けの在庫・価格管理アプリの体験版です。サンプル商品で、在庫チェック、発注、納品、棚卸、原価と販売価格の見直しをスマホで試せます。入力した内容はこの端末のブラウザにだけ残ります。紺色の見出しと白い表の業務アプリです。">')
put('<link rel="stylesheet" href="/style.css">', "<style>" + t("static/style.css") + "</style>")
put("<header>", '<div class="demo"><span>体験版です。商品はサンプルで、入力した内容はこの端末にだけ残ります。</span><button id="demo-reset">最初に戻す</button></div>\n<header>')
put('<script src="/app.js"></script>', "<script>" + t("demo/backend.js") + "</script>\n<script>" + t("static/app.js").replace("'use strict';", "'use strict';\nwindow.onDemoReset = () => open();", 1) + "</script>")
out = R / "demo/dist/index.html"
out.parent.mkdir(exist_ok=True)
out.write_text(h, encoding="utf-8")
print(out, len(h))
