import json
from pathlib import Path

from fastapi.testclient import TestClient
import httpx
import respx

from viewkey_batch.web import app, downloaded_keys, pagination_info
import viewkey_batch.web as web
from viewkey_batch.models import VideoItem


client = TestClient(app)


def test_web_index_loads():
    response = client.get("/")
    assert response.status_code == 200
    assert "91Fetch" in response.text
    assert "下载所选" in response.text
    assert "no-store" in response.headers["cache-control"]
    assert "app.js?v=28" in response.text
    assert "searchResolveButton" in response.text
    assert "sliderCaptchaWrap" in response.text
    assert "sliderKnob" in response.text
    assert "emailVerifyBox" in response.text
    assert "accountVerifyEmail" in response.text
    assert "verifyEmailButton" in response.text
    assert "账号安全" not in response.text
    assert "定时下载" not in response.text


def test_ui_controls_bind_before_initial_network_load():
    script = (web.STATIC_DIR / "app.js").read_text(encoding="utf-8")
    select_all_binding = script.index('$("#selectAll").addEventListener')
    initial_loader = script.index("void (async () =>", select_all_binding)
    first_initial_request = script.index('await api("/api/config")', initial_loader)

    assert select_all_binding < initial_loader < first_initial_request


def test_web_config_exposes_categories(tmp_path, monkeypatch):
    # 不依赖当前目录是否恰好存在 site.json，直接用仓库自带的示例配置
    config_file = tmp_path / "site.json"
    example = Path(__file__).resolve().parent.parent / "site.example.json"
    config_file.write_text(example.read_text(encoding="utf-8"), encoding="utf-8")
    monkeypatch.setattr(web, "CONFIG_PATH", config_file)

    response = client.get("/api/config")
    assert response.status_code == 200
    assert {"top_day", "top_month", "latest", "hot", "featured"}.issubset(response.json()["categories"])
    assert "top_week" not in response.json()["categories"]


def test_download_queue_accepts_another_batch_while_running(tmp_path, monkeypatch):
    monkeypatch.setattr(web, "CATALOG_PATH", tmp_path / "catalog.jsonl")
    monkeypatch.setattr(web, "STATE_PATH", tmp_path / "state.json")
    isolated = web.Store()
    isolated.add(VideoItem("https://example.test/watch?viewkey=abc", "abc"))
    isolated.add(VideoItem("https://example.test/watch?viewkey=def", "def"))
    isolated.jobs["running"] = web.Job(id="running", kind="download", status="running", viewkeys=["abc"])
    isolated.download_status["abc"] = {"state": "downloading", "percent": 5}
    monkeypatch.setattr(web, "store", isolated)

    class DeferredThread:
        def __init__(self, *args, **kwargs):
            pass

        def start(self):
            pass

    monkeypatch.setattr(web, "Thread", DeferredThread)
    job = web.queue_download(["def"], workers=2, fragments=4)

    assert job.status == "queued"
    assert job.viewkeys == ["def"]
    assert isolated.download_status["def"]["state"] == "queued"


def test_download_manager_loads():
    response = client.get("/api/downloads")
    assert response.status_code == 200
    payload = response.json()
    assert set(payload["counts"]) == {"queued", "downloading", "completed", "failed"}


def test_pagination_info_reads_site_page_links():
    html = '<a href="/v.php?page=2&category=hot">2</a><a href="/v.php?page=3">下一页</a>'
    assert pagination_info(html, 2) == {
        "page": 2,
        "has_previous": True,
        "has_next": True,
        "last_visible_page": 3,
    }


def test_download_state_survives_restart(tmp_path, monkeypatch):
    monkeypatch.setattr(web, "CATALOG_PATH", tmp_path / "catalog.jsonl")
    monkeypatch.setattr(web, "STATE_PATH", tmp_path / "state.json")
    first = web.Store()
    first.download_status["abc"] = {"state": "downloading", "percent": 42}
    first.dismissed_downloads.add("hidden")
    first.save_state()

    restored = web.Store()
    assert restored.download_status["abc"]["state"] == "failed"
    assert restored.download_status["abc"]["percent"] == 42
    assert "中断" in restored.download_status["abc"]["error"]
    assert restored.dismissed_downloads == {"hidden"}


def test_store_merges_category_membership(tmp_path, monkeypatch):
    monkeypatch.setattr(web, "CATALOG_PATH", tmp_path / "catalog.jsonl")
    monkeypatch.setattr(web, "STATE_PATH", tmp_path / "state.json")
    catalog = web.Store()
    latest = VideoItem("https://example.test/watch?viewkey=abc", "abc", title="Demo")
    latest.add_source("latest", "https://example.test/v.php?next=watch")
    hot = VideoItem("https://example.test/watch?viewkey=abc", "abc", thumbnail_url="thumb.jpg")
    hot.add_source("hot", "https://example.test/v.php?category=hot")

    catalog.add(latest)
    catalog.add(hot)

    merged = catalog.videos["abc"]
    assert merged.sources == ["latest", "hot"]
    assert merged.listing_urls == {
        "latest": "https://example.test/v.php?next=watch",
        "hot": "https://example.test/v.php?category=hot",
    }
    assert merged.title == "Demo"
    assert merged.thumbnail_url == "thumb.jpg"


def test_old_catalog_source_is_migrated(tmp_path, monkeypatch):
    monkeypatch.setattr(web, "CATALOG_PATH", tmp_path / "catalog.jsonl")
    monkeypatch.setattr(web, "STATE_PATH", tmp_path / "state.json")
    old = VideoItem("https://example.test/watch?viewkey=abc", "abc", source="latest", listing_url="/latest")
    raw = old.to_json().replace(', "sources": ["latest"], "listing_urls": {"latest": "/latest"}', "")
    (tmp_path / "catalog.jsonl").write_text(raw + "\n", encoding="utf-8")

    restored = web.Store()
    assert restored.videos["abc"].sources == ["latest"]
    assert restored.videos["abc"].listing_urls == {"latest": "/latest"}


def test_replacing_category_snapshot_removes_only_stale_membership(tmp_path, monkeypatch):
    monkeypatch.setattr(web, "CATALOG_PATH", tmp_path / "catalog.jsonl")
    monkeypatch.setattr(web, "STATE_PATH", tmp_path / "state.json")
    catalog = web.Store()
    shared = VideoItem("u1", "shared")
    shared.add_source("latest", "/latest")
    shared.add_source("hot", "/hot")
    stale = VideoItem("u2", "stale")
    stale.add_source("hot", "/hot")
    catalog.add(shared)
    catalog.add(stale)

    catalog.replace_source_membership("hot", {"shared"})

    assert catalog.videos["shared"].sources == ["latest", "hot"]
    assert "stale" not in catalog.videos


def test_missing_completed_file_becomes_retryable(tmp_path, monkeypatch):
    monkeypatch.setattr(web, "CATALOG_PATH", tmp_path / "catalog.jsonl")
    monkeypatch.setattr(web, "STATE_PATH", tmp_path / "state.json")
    monkeypatch.setattr(web, "VIDEO_DIR", tmp_path / "videos")
    isolated = web.Store()
    isolated.add(VideoItem("https://example.test/watch?viewkey=abc", "abc", title="Demo"))
    isolated.download_status["abc"] = {"state": "completed", "percent": 100, "error": ""}
    monkeypatch.setattr(web, "store", isolated)

    payload = client.get("/api/downloads").json()

    assert payload["downloads"][0]["state"] == "failed"
    assert "文件不存在" in payload["downloads"][0]["error"]
    assert isolated.download_status["abc"]["state"] == "failed"


def test_removed_download_stays_hidden(tmp_path, monkeypatch):
    monkeypatch.setattr(web, "CATALOG_PATH", tmp_path / "catalog.jsonl")
    monkeypatch.setattr(web, "STATE_PATH", tmp_path / "state.json")
    monkeypatch.setattr(web, "VIDEO_DIR", tmp_path / "videos")
    isolated = web.Store()
    isolated.add(VideoItem("https://example.test/watch?viewkey=abc", "abc", title="Demo"))
    isolated.download_status["abc"] = {"state": "failed", "percent": 0, "error": "network"}
    monkeypatch.setattr(web, "store", isolated)

    response = client.post("/api/downloads/remove", json={"viewkeys": ["abc"]})

    assert response.status_code == 200
    assert client.get("/api/downloads").json()["downloads"] == []
    restored = web.Store()
    assert restored.dismissed_downloads == {"abc"}


def test_removing_download_cancels_active_job(tmp_path, monkeypatch):
    monkeypatch.setattr(web, "CATALOG_PATH", tmp_path / "catalog.jsonl")
    monkeypatch.setattr(web, "STATE_PATH", tmp_path / "state.json")
    isolated = web.Store()
    isolated.download_status.update({"abc": {"state": "downloading", "percent": 12}, "def": {"state": "queued", "percent": 0}})
    job = web.Job(id="job1", kind="download", status="running", viewkeys=["abc", "def"])
    isolated.jobs[job.id] = job
    monkeypatch.setattr(web, "store", isolated)

    response = client.post("/api/downloads/remove", json={"viewkeys": ["abc"]})

    assert response.status_code == 200
    assert job.cancelled is True
    assert job.status == "failed"
    assert "abc" not in isolated.download_status
    assert isolated.download_status["def"]["state"] == "failed"


def test_downloaded_filter_ignores_tiny_media_shell(tmp_path, monkeypatch):
    video_dir = tmp_path / "videos"
    video_dir.mkdir()
    (video_dir / "broken [bad].mp4").write_bytes(b"\x00\x00\x00\x18ftypisom" + b"\x00" * 36)
    (video_dir / "valid [good].mp4").write_bytes(b"\x00\x00\x00\x18ftypisom" + b"\x00" * (256 * 1024))
    monkeypatch.setattr(web, "get_video_dir", lambda: video_dir)

    assert downloaded_keys() == {"good"}


def test_account_cookie_roundtrip(tmp_path, monkeypatch):
    config_file = tmp_path / "site.json"
    example = Path(__file__).resolve().parent.parent / "site.example.json"
    config_file.write_text(example.read_text(encoding="utf-8"), encoding="utf-8")
    monkeypatch.setattr(web, "CONFIG_PATH", config_file)
    monkeypatch.setattr(web, "DATA_DIR", tmp_path)
    monkeypatch.setattr(web, "COOKIES_PATH", tmp_path / "cookies.txt")

    # 粘贴 Cookie 请求头格式
    response = client.post("/api/account/cookies", json={"content": "ya0uid=abc; yao_c=sessionvalue"})
    assert response.status_code == 200
    assert response.json()["cookie_count"] == 2

    status = client.get("/api/account").json()
    assert status["has_cookies"] is True
    assert status["cookie_count"] == 2

    assert web.app_cookies() == {"ya0uid": "abc", "yao_c": "sessionvalue"}

    response = client.delete("/api/account/cookies")
    assert response.status_code == 200
    assert client.get("/api/account").json()["has_cookies"] is False


def test_account_cookies_rejects_unparsable(tmp_path, monkeypatch):
    monkeypatch.setattr(web, "DATA_DIR", tmp_path)
    monkeypatch.setattr(web, "COOKIES_PATH", tmp_path / "cookies.txt")

    response = client.post("/api/account/cookies", json={"content": "没有等号的无效内容"})
    assert response.status_code == 400


def test_parse_cookie_text_supports_netscape(tmp_path, monkeypatch):
    monkeypatch.setattr(web, "DATA_DIR", tmp_path)
    content = "# Netscape HTTP Cookie File\n.example.test\tTRUE\t/\tFALSE\t0\tsession\tTOKEN\n"
    assert web.parse_cookie_text(content) == {"session": "TOKEN"}
    assert web.parse_cookie_text("a=1;b=2") == {"a": "1", "b": "2"}
    assert web.parse_cookie_text("") == {}


def _write_test_site_config(tmp_path: Path, base_url: str = "https://example.test") -> Path:
    config_file = tmp_path / "site.json"
    config_file.write_text(
        json.dumps(
            {
                "base_url": base_url,
                "category_urls": {"latest": "/v.php"},
                "author_url": "/uvideos.php?UID={author}",
                "request_interval": 0,
                "request_jitter": 0,
                "backoff_base": 0,
                "max_retries": 0,
            }
        ),
        encoding="utf-8",
    )
    return config_file


SLIDER_LOGIN_HTML = """
<html><body>
<form id="loginForm" name="loginForm" method="post" action="https://example.test/login.php">
  <label for="name">用户名:</label><input name="username" type="text">
  <label for="password">密码:</label><input name="password" type="password">
  <label>验证码:</label>
  <div id="sl_wrap"></div>
  <script>var u = 'slider_captcha.php?a=new';</script>
  <input type="hidden" name="action_login" value="Log In">
  <input type="submit" name="submit" value="提交">
</form>
</body></html>
"""


@respx.mock
def test_slider_captcha_and_login_flow(tmp_path, monkeypatch):
    config_file = _write_test_site_config(tmp_path)
    monkeypatch.setattr(web, "CONFIG_PATH", config_file)
    monkeypatch.setattr(web, "DATA_DIR", tmp_path)
    monkeypatch.setattr(web, "COOKIES_PATH", tmp_path / "cookies.txt")
    monkeypatch.setattr(web, "_login_sessions", {})

    login_get = respx.get("https://example.test/login.php").mock(
        return_value=httpx.Response(
            200,
            text=SLIDER_LOGIN_HTML,
            headers={"Set-Cookie": "CLIPSHARE=sess123; path=/"},
        )
    )
    slider_new = respx.get(url__regex=r"^https://example\.test/slider_captcha\.php\?a=new&_=\d+$").mock(
        return_value=httpx.Response(
            200,
            json={
                "ok": 1,
                "w": 320,
                "h": 160,
                "p": 60,
                "y": 42,
                "bg": "data:image/jpeg;base64,BGDATA",
                "piece": "data:image/png;base64,PIECEDATA",
            },
        )
    )
    slider_check = respx.post("https://example.test/slider_captcha.php?a=check").mock(
        return_value=httpx.Response(200, json={"ok": 1, "msg": "验证通过"})
    )
    login_post = respx.post("https://example.test/login.php").mock(
        return_value=httpx.Response(
            200,
            text='<html><a href="logout.php">退出</a></html>',
            headers={"Set-Cookie": "UID=42; path=/"},
        )
    )

    cap = client.get("/api/account/captcha")
    assert cap.status_code == 200
    cap_data = cap.json()
    assert cap_data["mode"] == "slider"
    assert cap_data["w"] == 320 and cap_data["h"] == 160 and cap_data["p"] == 60 and cap_data["y"] == 42
    assert cap_data["bg"] == "data:image/jpeg;base64,BGDATA"
    assert cap_data["piece"] == "data:image/png;base64,PIECEDATA"
    sid = cap_data["sid"]
    assert login_get.call_count == 1
    assert slider_new.call_count == 1

    # 未完成滑块验证直接提交登录会被拦下且保留会话
    blocked = client.post("/api/account/login", json={"sid": sid, "username": "alice", "password": "secret"})
    assert blocked.status_code == 200
    assert blocked.json()["ok"] is False
    assert "滑块" in blocked.json()["message"]
    assert sid in web._login_sessions
    assert login_post.call_count == 0

    # 完成滑块验证
    chk = client.post(
        "/api/account/captcha/check",
        json={"sid": sid, "x": 128.5, "track": [[0, 0, 0], [180, 128.5, 2]], "dv": "eyJwdCI6Im1vdXNlIn0"},
    )
    assert chk.status_code == 200
    assert chk.json() == {"ok": True, "again": False, "message": "验证通过"}
    assert slider_check.call_count == 1
    check_body = slider_check.calls[0].request.content.decode("utf-8")
    assert "x=128.5" in check_body
    assert "dv=eyJwdCI6Im1vdXNlIn0" in check_body
    assert slider_check.calls[0].request.headers.get("referer") == "https://example.test/login.php"
    assert slider_check.calls[0].request.headers.get("origin") == "https://example.test"

    # 滑块通过后正式登录
    res = client.post("/api/account/login", json={"sid": sid, "username": "alice", "password": "secret"})
    assert res.status_code == 200
    assert res.json()["ok"] is True
    assert res.json()["cookie_count"] >= 2
    assert sid not in web._login_sessions
    assert login_post.call_count == 1
    post_body = login_post.calls[0].request.content.decode("utf-8")
    assert "captcha_input=" not in post_body
    assert "username=alice" in post_body
    assert "action_login=Log+In" in post_body
    cookies = web.app_cookies()
    assert cookies["CLIPSHARE"] == "sess123"
    assert cookies["UID"] == "42"


@respx.mock
def test_slider_captcha_refresh_reuses_session_and_retry(tmp_path, monkeypatch):
    config_file = _write_test_site_config(tmp_path)
    monkeypatch.setattr(web, "CONFIG_PATH", config_file)
    monkeypatch.setattr(web, "_login_sessions", {})

    login_get = respx.get("https://example.test/login.php").mock(
        return_value=httpx.Response(200, text=SLIDER_LOGIN_HTML, headers={"Set-Cookie": "CLIPSHARE=s1; path=/"})
    )
    slider_new = respx.get(url__regex=r"^https://example\.test/slider_captcha\.php\?a=new&_=\d+$").mock(
        return_value=httpx.Response(
            200,
            json={"ok": 1, "w": 320, "h": 160, "p": 60, "y": 30, "bg": "data:bg", "piece": "data:pc"},
        )
    )
    respx.post("https://example.test/slider_captcha.php?a=check").mock(
        return_value=httpx.Response(200, json={"ok": 0, "again": 0, "msg": "请对准缺口"})
    )

    first = client.get("/api/account/captcha").json()
    sid = first["sid"]
    fail = client.post("/api/account/captcha/check", json={"sid": sid, "x": 10, "track": [[0, 0, 0]], "dv": ""}).json()
    assert fail == {"ok": False, "again": False, "message": "请对准缺口"}
    assert sid in web._login_sessions

    # 换一张复用同一会话，不重复请求 /login.php
    second = client.get(f"/api/account/captcha?sid={sid}").json()
    assert second["sid"] == sid
    assert login_get.call_count == 1
    assert slider_new.call_count == 2


@respx.mock
def test_login_error_extracts_errorbox_without_false_captcha_error(tmp_path, monkeypatch):
    config_file = _write_test_site_config(tmp_path)
    monkeypatch.setattr(web, "CONFIG_PATH", config_file)
    monkeypatch.setattr(web, "_login_sessions", {})

    respx.get("https://example.test/login.php").mock(return_value=httpx.Response(200, text=SLIDER_LOGIN_HTML))
    respx.get(url__regex=r"^https://example\.test/slider_captcha\.php\?a=new&_=\d+$").mock(
        return_value=httpx.Response(
            200,
            json={"ok": 1, "w": 320, "h": 160, "p": 60, "y": 20, "bg": "data:bg", "piece": "data:pc"},
        )
    )
    respx.post("https://example.test/slider_captcha.php?a=check").mock(
        return_value=httpx.Response(200, json={"ok": 1, "msg": "验证通过"})
    )
    # 响应页同时包含登录表单本身的“验证码/slider_captcha.php”以及真实的密码错误提示框
    wrong_pw_html = SLIDER_LOGIN_HTML.replace(
        "<body>", '<body><div class="errorbox">无效的用户名或密码</div>'
    )
    respx.post("https://example.test/login.php").mock(return_value=httpx.Response(200, text=wrong_pw_html))

    sid = client.get("/api/account/captcha").json()["sid"]
    assert client.post("/api/account/captcha/check", json={"sid": sid, "x": 100, "track": [], "dv": ""}).json()["ok"]
    res = client.post("/api/account/login", json={"sid": sid, "username": "alice", "password": "wrong"}).json()
    assert res["ok"] is False
    assert "用户名或密码" in res["message"]
    assert "验证码" not in res["message"]

    # 没有任何 errorbox 时，也不应把页面里的验证码标签误判为验证码错误
    assert web._extract_login_error(SLIDER_LOGIN_HTML, mode="slider") == "登录失败，请检查用户名和密码后重试"
    assert "滑块" in web._extract_login_error(
        '<div class="errorbox">无效的验证码,请重试</div>', mode="slider"
    )


@respx.mock
def test_legacy_image_captcha_fallback_still_works(tmp_path, monkeypatch):
    config_file = _write_test_site_config(tmp_path)
    monkeypatch.setattr(web, "CONFIG_PATH", config_file)
    monkeypatch.setattr(web, "DATA_DIR", tmp_path)
    monkeypatch.setattr(web, "COOKIES_PATH", tmp_path / "cookies.txt")
    monkeypatch.setattr(web, "_login_sessions", {})

    legacy_html = '<form id="loginForm" method="post" action="/login.php"><input name="captcha_input"><img src="/captcha.php"></form>'
    respx.get("https://example.test/login.php").mock(return_value=httpx.Response(200, text=legacy_html))
    respx.get("https://example.test/captcha.php").mock(
        return_value=httpx.Response(200, content=b"\x89PNGfake", headers={"Content-Type": "image/png"})
    )
    login_post = respx.post("https://example.test/login.php").mock(
        return_value=httpx.Response(200, text='<a href="logout.php">登出</a>', headers={"Set-Cookie": "UID=7; path=/"})
    )

    cap = client.get("/api/account/captcha").json()
    assert cap["mode"] == "image"
    assert cap["image"].startswith("data:image/png;base64,")

    res = client.post(
        "/api/account/login",
        json={"sid": cap["sid"], "username": "bob", "password": "pw", "captcha": "AB12"},
    ).json()
    assert res["ok"] is True
    assert "captcha_input=AB12" in login_post.calls[0].request.content.decode("utf-8")


@respx.mock
def test_verify_login_checks_dynamic_index_php(tmp_path, monkeypatch):
    config_file = _write_test_site_config(tmp_path)
    monkeypatch.setattr(web, "CONFIG_PATH", config_file)
    monkeypatch.setattr(web, "DATA_DIR", tmp_path)
    cookies_file = tmp_path / "cookies.txt"
    cookies_file.write_text(
        "# Netscape HTTP Cookie File\n91porn.com\tFALSE\t/\tFALSE\t2147483647\tCLIPSHARE\tsess\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(web, "COOKIES_PATH", cookies_file)

    root_route = respx.get("https://example.test/").mock(
        return_value=httpx.Response(200, text="<html><title>Chinese homemade video</title></html>")
    )
    index_route = respx.get(url__regex=r"^https://example\.test/index\.php\?_vkb=\d+$").mock(
        return_value=httpx.Response(200, text='<a href="https://example.test/logout.php">退出</a>')
    )

    res = client.post("/api/account/verify")
    assert res.status_code == 200
    assert res.json() == {
        "logged_in": True,
        "has_cookies": True,
        "cookie_count": 1,
        "message": "已登录",
    }
    assert root_route.call_count == 0
    assert index_route.call_count == 1


@respx.mock
def test_verify_login_reports_email_verify_hint(tmp_path, monkeypatch):
    config_file = _write_test_site_config(tmp_path)
    monkeypatch.setattr(web, "CONFIG_PATH", config_file)
    monkeypatch.setattr(web, "DATA_DIR", tmp_path)
    cookies_file = tmp_path / "cookies.txt"
    cookies_file.write_text(
        "# Netscape HTTP Cookie File\n91porn.com\tFALSE\t/\tFALSE\t2147483647\tCLIPSHARE\tsess\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(web, "COOKIES_PATH", cookies_file)

    respx.get(url__regex=r"^https://example\.test/index\.php\?_vkb=\d+$").mock(
        return_value=httpx.Response(302, headers={"Location": "https://example.test/email_verify.php"})
    )
    respx.get("https://example.test/email_verify.php").mock(
        return_value=httpx.Response(200, text='<a href="logout.php">退出</a> 请验证邮箱')
    )

    res = client.post("/api/account/verify")
    assert res.status_code == 200
    payload = res.json()
    assert payload["logged_in"] is True
    assert "邮箱验证" in payload["message"]


def test_parse_video_lookup_variants(tmp_path):
    cfg = web.SiteConfig.load(_write_test_site_config(tmp_path))
    assert web.parse_video_lookup("306aacbbddc4f460a6cc", cfg) == (
        "306aacbbddc4f460a6cc",
        "https://example.test/view_video.php?viewkey=306aacbbddc4f460a6cc",
        False,
    )
    assert web.parse_video_lookup("viewkey=306aacbbddc4f460a6cc", cfg) == (
        "306aacbbddc4f460a6cc",
        "https://example.test/view_video.php?viewkey=306aacbbddc4f460a6cc",
        False,
    )
    assert web.parse_video_lookup(
        "https://mirror.other/view_video_hd.php?viewkey=306aacbbddc4f460a6cc&page=2", cfg
    ) == (
        "306aacbbddc4f460a6cc",
        "https://example.test/view_video.php?viewkey=306aacbbddc4f460a6cc",
        True,
    )
    assert web.parse_video_lookup("中文关键词 搜索", cfg) is None
    assert web.parse_video_lookup("", cfg) is None


@respx.mock
def test_resolve_video_endpoint_fetches_and_stores_direct_item(tmp_path, monkeypatch):
    config_file = _write_test_site_config(tmp_path)
    monkeypatch.setattr(web, "CONFIG_PATH", config_file)
    monkeypatch.setattr(web, "CATALOG_PATH", tmp_path / "catalog.jsonl")
    monkeypatch.setattr(web, "STATE_PATH", tmp_path / "state.json")
    monkeypatch.setattr(web, "COOKIES_PATH", tmp_path / "cookies.txt")
    monkeypatch.setattr(web, "get_video_dir", lambda: tmp_path / "videos")
    isolated = web.Store()
    monkeypatch.setattr(web, "store", isolated)

    respx.get(url__regex=r"^https://example\.test/index\.php\?_vkb=\d+$").mock(
        return_value=httpx.Response(200, text="ok")
    )
    detail_html = """
    <html><head><title>Direct Video - Chinese homemade video</title></head><body>
      <h4 class="login_register_header">直达测试视频</h4>
      <a href="/uvideos.php?UID=demo">DemoAuthor</a>
      <div>时长: 05:10 热度: 888</div>
      <video poster="https://cdn.test/thumb/100.jpg"></video>
      <script>document.write(strencode2("%3Csource%20src%3D%27https%3A%2F%2Fcdn.test%2Fmp43%2F100.mp4%27%3E"));</script>
    </body></html>
    """
    respx.get("https://example.test/view_video.php?viewkey=306aacbbddc4f460a6cc").mock(
        return_value=httpx.Response(200, text=detail_html)
    )
    respx.get("https://example.test/view_video.php?viewkey=notfound12345").mock(
        return_value=httpx.Response(200, text="<html><title>91porn</title><body>视频不存在</body></html>")
    )

    bad = client.get("/api/videos/resolve", params={"q": "普通中文搜索"})
    assert bad.status_code == 400

    res = client.get("/api/videos/resolve", params={"q": "viewkey=306aacbbddc4f460a6cc"})
    assert res.status_code == 200
    payload = res.json()
    video = payload["video"]
    assert video["viewkey"] == "306aacbbddc4f460a6cc"
    assert video["title"] == "直达测试视频"
    assert video["author"] == "DemoAuthor"
    assert video["thumbnail_url"] == "https://cdn.test/thumb/100.jpg"
    assert video["duration"] == "05:10"
    assert video["views"] == "888"
    assert video["stream_url"] == "https://cdn.test/mp43/100.mp4"
    assert "direct" in video["sources"]
    assert "306aacbbddc4f460a6cc" in isolated.videos

    missing = client.get("/api/videos/resolve", params={"q": "notfound12345"})
    assert missing.status_code == 404


EMAIL_VERIFY_HTML = """
<html><body>
  <a href="logout.php">退出</a>
  <div id="login-form">
    <div id="login">
      <h5 class="login_register_header">为了防止账号被盗，请输入你在本站所使用的邮箱</h5>
      <div id="login-content">
        <div class="contentbox">
          <form id="loginForm" method="post" action="email_verify.php">
            <p>
              <label for="username">邮箱:</label><br>
              <input type="text" name="email" size="22" tabindex="1"  value=eve2***** class="logintext"/><br /><br />
              <input type="hidden" value="Submit" name="recover" />
              <input type="submit" class="btn btn-primary" value="提交"  name="submit">
            </p>
          </form>
        </div>
      </div>
    </div>
  </div>
</body></html>
"""


@respx.mock
def test_verify_login_extracts_email_verify_form_hint(tmp_path, monkeypatch):
    config_file = _write_test_site_config(tmp_path)
    monkeypatch.setattr(web, "CONFIG_PATH", config_file)
    monkeypatch.setattr(web, "DATA_DIR", tmp_path)
    cookies_file = tmp_path / "cookies.txt"
    cookies_file.write_text(
        "# Netscape HTTP Cookie File\n91porn.com\tFALSE\t/\tFALSE\t2147483647\tCLIPSHARE\tsess\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(web, "COOKIES_PATH", cookies_file)

    respx.get(url__regex=r"^https://example\.test/index\.php\?_vkb=\d+$").mock(
        return_value=httpx.Response(302, headers={"Location": "https://example.test/email_verify.php"})
    )
    respx.get("https://example.test/email_verify.php").mock(
        return_value=httpx.Response(200, text=EMAIL_VERIFY_HTML)
    )

    res = client.post("/api/account/verify")
    assert res.status_code == 200
    payload = res.json()
    assert payload["logged_in"] is True
    assert payload["needs_email_verify"] is True
    assert payload["email_hint"] == "eve2*****"
    assert payload["email_prompt"] == "为了防止账号被盗，请输入你在本站所使用的邮箱"
    assert "邮箱验证" in payload["message"]


@respx.mock
def test_login_detects_email_verify_redirect_and_saves_cookies(tmp_path, monkeypatch):
    config_file = _write_test_site_config(tmp_path)
    monkeypatch.setattr(web, "CONFIG_PATH", config_file)
    monkeypatch.setattr(web, "DATA_DIR", tmp_path)
    monkeypatch.setattr(web, "COOKIES_PATH", tmp_path / "cookies.txt")
    monkeypatch.setattr(web, "_login_sessions", {})

    respx.get("https://example.test/login.php").mock(
        return_value=httpx.Response(
            200, text=SLIDER_LOGIN_HTML, headers={"Set-Cookie": "CLIPSHARE=sess1; path=/"}
        )
    )
    respx.get(url__regex=r"^https://example\.test/slider_captcha\.php\?a=new&_=\d+$").mock(
        return_value=httpx.Response(
            200, json={"ok": 1, "w": 320, "h": 160, "p": 60, "y": 10, "bg": "data:bg", "piece": "data:pc"}
        )
    )
    respx.post("https://example.test/slider_captcha.php?a=check").mock(
        return_value=httpx.Response(200, json={"ok": 1, "msg": "验证通过"})
    )
    respx.post("https://example.test/login.php").mock(
        return_value=httpx.Response(
            302,
            headers={"Location": "https://example.test/email_verify.php", "Set-Cookie": "UID=99; path=/"},
        )
    )
    respx.get("https://example.test/email_verify.php").mock(
        return_value=httpx.Response(200, text=EMAIL_VERIFY_HTML)
    )

    sid = client.get("/api/account/captcha").json()["sid"]
    assert client.post("/api/account/captcha/check", json={"sid": sid, "x": 80, "track": [], "dv": ""}).json()["ok"]
    res = client.post("/api/account/login", json={"sid": sid, "username": "alice", "password": "secret"})
    assert res.status_code == 200
    payload = res.json()
    assert payload["ok"] is True
    assert payload["needs_email_verify"] is True
    assert payload["email_hint"] == "eve2*****"
    assert "邮箱验证" in payload["message"]
    assert web.app_cookies()["UID"] == "99"


@respx.mock
def test_account_email_verify_submits_form_and_saves_updated_cookies(tmp_path, monkeypatch):
    config_file = _write_test_site_config(tmp_path)
    monkeypatch.setattr(web, "CONFIG_PATH", config_file)
    monkeypatch.setattr(web, "DATA_DIR", tmp_path)
    cookies_file = tmp_path / "cookies.txt"
    cookies_file.write_text(
        "# Netscape HTTP Cookie File\n"
        ".example.test\tTRUE\t/\tFALSE\t2147483647\tCLIPSHARE\told_sess\n"
        ".example.test\tTRUE\t/\tFALSE\t2147483647\tUID\t42\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(web, "COOKIES_PATH", cookies_file)

    respx.get(url__regex=r"^https://example\.test/index\.php\?_vkb=\d+$").mock(
        return_value=httpx.Response(302, headers={"Location": "https://example.test/email_verify.php"})
    )
    respx.get("https://example.test/email_verify.php").mock(
        return_value=httpx.Response(200, text=EMAIL_VERIFY_HTML)
    )
    verify_post = respx.post("https://example.test/email_verify.php").mock(
        return_value=httpx.Response(
            302,
            headers={
                "Location": "https://example.test/index.php",
                "Set-Cookie": "CLIPSHARE=verified_sess; path=/",
            },
        )
    )
    respx.get("https://example.test/index.php").mock(
        return_value=httpx.Response(200, text='<a href="logout.php">退出</a> 欢迎回来')
    )

    res = client.post("/api/account/email-verify", json={"email": "eve2ptp@example.com"})
    assert res.status_code == 200
    payload = res.json()
    assert payload["ok"] is True
    assert payload["logged_in"] is True
    assert payload["needs_email_verify"] is False

    assert verify_post.call_count == 1
    body = verify_post.calls[0].request.content.decode("utf-8")
    assert "email=eve2ptp%40example.com" in body
    assert "recover=Submit" in body
    assert "submit=%E6%8F%90%E4%BA%A4" in body
    assert verify_post.calls[0].request.headers.get("referer") == "https://example.test/email_verify.php"
    assert verify_post.calls[0].request.headers.get("origin") == "https://example.test"

    # 验证落盘的 Netscape Cookie 已去重且每一条都有合法域名（可供 yt-dlp 使用）
    saved_lines = [
        line for line in cookies_file.read_text(encoding="utf-8").splitlines()
        if line and not line.startswith("#")
    ]
    assert len(saved_lines) == 2
    assert all(line.split("\t")[0] != "" for line in saved_lines)
    saved_cookies = web.app_cookies()
    assert saved_cookies == {"CLIPSHARE": "verified_sess", "UID": "42"}


@respx.mock
def test_account_email_verify_handles_200_success_then_confirm_index(tmp_path, monkeypatch):
    config_file = _write_test_site_config(tmp_path)
    monkeypatch.setattr(web, "CONFIG_PATH", config_file)
    monkeypatch.setattr(web, "DATA_DIR", tmp_path)
    cookies_file = tmp_path / "cookies.txt"
    cookies_file.write_text(
        "# Netscape HTTP Cookie File\n.example.test\tTRUE\t/\tFALSE\t2147483647\tCLIPSHARE\tsess1\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(web, "COOKIES_PATH", cookies_file)

    index_route = respx.get(url__regex=r"^https://example\.test/index\.php\?_vkb=\d+$").mock(
        side_effect=[
            httpx.Response(302, headers={"Location": "https://example.test/email_verify.php"}),
            httpx.Response(200, text='<a href="logout.php">退出</a> 首页'),
        ]
    )
    respx.get("https://example.test/email_verify.php").mock(
        return_value=httpx.Response(200, text=EMAIL_VERIFY_HTML)
    )
    respx.post("https://example.test/email_verify.php").mock(
        return_value=httpx.Response(200, text='<div class="msgbox">验证成功，正在跳转</div>')
    )

    res = client.post("/api/account/email-verify", json={"email": "eve2ptp@example.com"})
    assert res.status_code == 200
    payload = res.json()
    assert payload["ok"] is True
    assert payload["needs_email_verify"] is False
    assert index_route.call_count == 2


@respx.mock
def test_account_email_verify_reports_wrong_email_and_rejects_masked_input(tmp_path, monkeypatch):
    config_file = _write_test_site_config(tmp_path)
    monkeypatch.setattr(web, "CONFIG_PATH", config_file)
    monkeypatch.setattr(web, "DATA_DIR", tmp_path)
    cookies_file = tmp_path / "cookies.txt"
    original_cookies = "# Netscape HTTP Cookie File\n.example.test\tTRUE\t/\tFALSE\t2147483647\tCLIPSHARE\tsess1\n"
    cookies_file.write_text(original_cookies, encoding="utf-8")
    monkeypatch.setattr(web, "COOKIES_PATH", cookies_file)

    # 含星号的提示值直接拦截，不发外部请求
    masked = client.post("/api/account/email-verify", json={"email": "eve2*****"})
    assert masked.status_code == 200
    assert masked.json()["ok"] is False
    assert "星号" in masked.json()["message"]

    respx.get(url__regex=r"^https://example\.test/index\.php\?_vkb=\d+$").mock(
        return_value=httpx.Response(302, headers={"Location": "https://example.test/email_verify.php"})
    )
    respx.get("https://example.test/email_verify.php").mock(
        return_value=httpx.Response(200, text=EMAIL_VERIFY_HTML)
    )
    wrong_html = EMAIL_VERIFY_HTML.replace(
        "<body>", '<body><div class="errorbox">邮箱地址不正确</div>'
    )
    respx.post("https://example.test/email_verify.php").mock(
        return_value=httpx.Response(200, text=wrong_html)
    )

    res = client.post("/api/account/email-verify", json={"email": "wrong@example.com"})
    assert res.status_code == 200
    payload = res.json()
    assert payload["ok"] is False
    assert payload["needs_email_verify"] is True
    assert payload["email_hint"] == "eve2*****"
    assert "邮箱地址不正确" in payload["message"]
    assert cookies_file.read_text(encoding="utf-8") == original_cookies


@respx.mock
def test_account_email_verify_recovers_after_redirect_cookie_rotation(tmp_path, monkeypatch):
    config_file = _write_test_site_config(tmp_path)
    monkeypatch.setattr(web, "CONFIG_PATH", config_file)
    monkeypatch.setattr(web, "DATA_DIR", tmp_path)
    cookies_file = tmp_path / "cookies.txt"
    cookies_file.write_text(
        "# Netscape HTTP Cookie File\n.example.test\tTRUE\t/\tFALSE\t2147483647\tCLIPSHARE\told_sess\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(web, "COOKIES_PATH", cookies_file)

    respx.get(url__regex=r"^https://example\.test/index\.php\?_vkb=\d+$").mock(
        side_effect=[
            httpx.Response(302, headers={"Location": "https://example.test/email_verify.php"}),
            httpx.Response(200, text='<a href="logout.php">退出</a> 已恢复'),
        ]
    )
    respx.get("https://example.test/email_verify.php").mock(
        return_value=httpx.Response(200, text=EMAIL_VERIFY_HTML)
    )
    respx.post("https://example.test/email_verify.php").mock(
        return_value=httpx.Response(
            302,
            headers={
                "Location": "https://example.test/index.php",
                "Set-Cookie": "CLIPSHARE=new_sess; path=/",
            },
        )
    )
    # 模拟重定向时服务端读到旧 Cookie 又弹回 email_verify.php，随后去重重查成功
    respx.get("https://example.test/index.php").mock(
        return_value=httpx.Response(302, headers={"Location": "https://example.test/email_verify.php"})
    )

    res = client.post("/api/account/email-verify", json={"email": "eve2ptp@example.com"})
    assert res.status_code == 200
    payload = res.json()
    assert payload["ok"] is True
    assert payload["needs_email_verify"] is False
    assert web.app_cookies() == {"CLIPSHARE": "new_sess"}


@respx.mock
def test_browse_reports_email_verify_required(tmp_path, monkeypatch):
    config_file = _write_test_site_config(tmp_path)
    monkeypatch.setattr(web, "CONFIG_PATH", config_file)
    monkeypatch.setattr(web, "COOKIES_PATH", tmp_path / "cookies.txt")
    (tmp_path / "cookies.txt").write_text(
        "# Netscape HTTP Cookie File\n.example.test\tTRUE\t/\tFALSE\t2147483647\tCLIPSHARE\tsess\n",
        encoding="utf-8",
    )

    respx.get(url__regex=r"^https://example\.test/index\.php\?_vkb=\d+$").mock(
        return_value=httpx.Response(200, text=EMAIL_VERIFY_HTML)
    )
    respx.get(url__regex=r"^https://example\.test/v\.php\?_vkb=\d+$").mock(
        return_value=httpx.Response(302, headers={"Location": "https://example.test/email_verify.php"})
    )
    respx.get("https://example.test/email_verify.php").mock(
        return_value=httpx.Response(200, text=EMAIL_VERIFY_HTML)
    )

    res = client.get("/api/browse", params={"category": "latest", "page": 1})
    assert res.status_code == 403
    assert "邮箱验证" in res.json()["detail"]
