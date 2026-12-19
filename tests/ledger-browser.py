"""Run with Python, OpenSSL and Playwright (python -m playwright install chromium).

The temporary unpacked build pre-grants the two optional test hosts so no
permission dialog is needed. No user profile, Bale server or live webhook is used.
"""
import base64
import hashlib
import json
import shutil
import ssl
import subprocess
import tempfile
import threading
import time
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
ACCOUNT = "0101234567890"


@contextmanager
def webhook(tmp):
    posts = []

    class Receiver(BaseHTTPRequestHandler):
        def do_POST(self):
            payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            posts.append((self.path, self.headers.get("Idempotency-Key"), payload))
            self.send_response(204)
            self.end_headers()

    key, cert = tmp / "key.pem", tmp / "cert.pem"
    subprocess.run(["openssl", "req", "-newkey", "rsa:2048", "-nodes", "-x509", "-days", "1",
                    "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1",
                    "-keyout", key, "-out", cert], check=True, stderr=subprocess.DEVNULL)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(cert, key)
    with ThreadingHTTPServer(("127.0.0.1", 0), Receiver) as server:
        server.socket = tls.wrap_socket(server.socket, server_side=True)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            yield f"https://127.0.0.1:{server.server_port}/receipts", posts
        finally:
            server.shutdown()


@contextmanager
def browser(pw, tmp):
    build = tmp / "ease"
    shutil.copytree(ROOT, build, ignore=shutil.ignore_patterns(".*", "tests", "backend", "*.zip"))
    manifest = json.loads((build / "manifest.json").read_text())
    manifest["host_permissions"].extend(["https://web.bale.ai/*", "https://127.0.0.1/*"])
    (build / "manifest.json").write_text(json.dumps(manifest))
    # Chrome derives unpacked extension IDs from the absolute directory name.
    digest = hashlib.sha256(str(build).encode()).hexdigest()[:32]
    ext = "".join(chr(97 + int(d, 16)) for d in digest)

    # Playwright's default launch emulates focus on background pages. Attach
    # without defaults to observe real document.hidden and timer throttling.
    public = subprocess.check_output(["openssl", "pkey", "-in", tmp / "key.pem", "-pubout", "-outform", "DER"])
    pin = base64.b64encode(hashlib.sha256(public).digest()).decode()
    profile = tmp / "profile"
    process = subprocess.Popen([
        pw.chromium.executable_path, "--headless", "--no-sandbox", "--no-first-run",
        "--remote-debugging-port=0", f"--user-data-dir={profile}", "--disable-background-networking",
        f"--ignore-certificate-errors-spki-list={pin}", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
        f"--disable-extensions-except={build}", f"--load-extension={build}",
        "--window-size=1280,920", "about:blank"
    ], stderr=subprocess.DEVNULL)
    try:
        port_file = profile / "DevToolsActivePort"
        deadline = time.monotonic() + 10
        while not port_file.exists():
            assert process.poll() is None and time.monotonic() < deadline, "Chrome failed to start"
            time.sleep(.05)
        port, path = port_file.read_text().splitlines()
        chrome = pw.chromium.connect_over_cdp(f"ws://127.0.0.1:{port}{path}", no_defaults=True)
        context = chrome.contexts[0]
        print("Chrome", chrome.version, "Ease", manifest["version"])
        bale = context.new_page()
        bale.route("https://web.bale.ai/**", lambda route: route.fulfill(path=ROOT / "tests/bale.html"))
        bale.goto("https://web.bale.ai/@bam_bmi")
        context.new_cdp_session(bale).send("Emulation.setFocusEmulationEnabled", {"enabled": False})
        ui = context.new_page()
        ui.bring_to_front()
        ui.goto(f"chrome-extension://{ext}/workspace.html")
        ui.evaluate("""chrome.storage.local.set({
            easeWorkspace: {locale:"fa",tabs:["clipboard","ledger"]}, easeToolsWelcomePending:false, easeLastWorkspaceTab:"ledger"
        })""")
        ui.reload()
        ui.locator("#tab-ledger").click()
        yield ui, bale
    finally:
        process.terminate()
        process.wait(timeout=10)


def test_ledger(ui, bale, url, posts):
    # Exercise setup through the workspace and read back the real IndexedDB rows.
    ui.locator("#ledger-read-accounts").click()
    ui.locator(".ledger-accounts button").click(timeout=15000)
    ui.locator("#ledger-watch").click(timeout=15000)
    check = ui.locator("#ledger-check")
    expect(check).to_be_enabled(timeout=15000)
    result = ui.evaluate("""url => chrome.runtime.sendMessage({
        type: "ease-bank-ledger", action: "webhook", url, filter: "all", refreshSeconds: 60
    })""", url)
    assert not result.get("error"), result
    assert ui.evaluate("chrome.alarms.get('ease-bank-ledger')")["periodInMinutes"] == 1

    ui.evaluate("""async () => {
      const {readLedgerPage, readLedgerProfile} = await import('./ledger-store.js');
      window.ledger = async () => {
        const profile = await readLedgerProfile("device");
        const {rows} = await readLedgerPage(profile.scope, profile.account.id);
        return {...profile, rows};
      };
    }""")
    status = ui.locator(".ledger-bank-heading small")
    timestamp = ui.locator(".ledger-panel > small.ledger-hint")

    def verify_hidden():
        fixture = bale.evaluate("fixture.state()")
        assert fixture["hidden"] and not fixture["visibleAfterHide"], fixture
        assert ui.evaluate("!document.hidden")
        return fixture

    def expect_status(code):
        text = ui.evaluate("async key => (await import('./locales.js')).translate('fa', key)", code)
        expect(status).to_have_text(text, timeout=16000)

    def begin(mode, automatic, overdue=False):
        bale.evaluate("mode => fixture.reset(mode)", mode)
        fixture = verify_hidden()
        assert fixture["gap"] == 0 and fixture["hit"] is False, fixture
        last = ui.evaluate("ledger()")["checkedAt"]
        displayed = timestamp.inner_text()
        if automatic:
            # Exercise Chrome's actual alarm listener. On resume simulate a
            # missed alarm whose scheduled time is after the previous scan.
            delay = -11000 if overdue else 100
            ui.evaluate("""delay => chrome.alarms.create('ease-bank-ledger',
                        {when: Date.now() + delay, periodInMinutes: 1})""", delay)
        else:
            check.click()
        expect_status("ledgerBaleRefreshing" if overdue else "ledgerWorking")
        assert ui.evaluate("ledger()")["checkedAt"] == last
        assert timestamp.inner_text() == displayed

    def finish(expected):
        expect_status(expected)
        fixture = verify_hidden()
        state = ui.evaluate("ledger()")
        assert state["status"] == expected
        assert state["account"] == result["profile"]["account"] and state["account"]["last4"] == ACCOUNT[-4:]
        assert state["webhook"]["url"] == url and state["webhook"]["id"] == result["profile"]["webhook"]["id"]
        assert state["enabled"] and state["refreshSeconds"] == 60
        assert all(r["accountId"] == state["account"]["id"] for r in state["rows"])
        expect(ui.locator(".ledger-rows .ledger-row")).to_have_count(len(state["rows"]))
        print(expected, fixture, "checkedAt", state["checkedAt"], "posts", len(posts))
        return state, fixture

    baseline, _ = finish("ledgerWatching")
    displayed = timestamp.inner_text()
    assert [r["reference"] for r in baseline["rows"]] == ["410001"]
    assert posts == []

    for mode, automatic in [("stuck", True), ("stale", False)]:
        begin(mode, automatic)
        state, fixture = finish("ledgerBaleLatest")
        assert fixture["clicks"] >= 1 and fixture["ids"] == ["410001"]
        assert fixture["stage"] == ("old" if automatic else "jumping")
        assert state["checkedAt"] == baseline["checkedAt"] and timestamp.inner_text() == displayed
        assert state["rows"] == baseline["rows"] and posts == []

    # Retry the collapsed control without resetting the page or its pending jump.
    check.click()
    expect_status("ledgerWorking")
    retry, fixture = finish("ledgerBaleLatest")
    assert fixture["clicks"] > 1 and fixture["stage"] == "jumping"
    assert retry["checkedAt"] == baseline["checkedAt"] and retry["rows"] == baseline["rows"]
    assert posts == []

    # Simulate the suspended renderer resuming in the background. The extension
    # considers alarms more than ten seconds late a possible sleep/wake event.
    bale.evaluate("""() => {
      window.lifecycle = [];
      for (const event of ["freeze","resume"]) {
        document.addEventListener(event, () => lifecycle.push(event), {once:true});
      }
    }""")
    session = bale.context.new_cdp_session(bale)
    origin = bale.evaluate("performance.timeOrigin")
    session.send("Page.setWebLifecycleState", {"state": "frozen"})
    ui.wait_for_timeout(12000)
    session.send("Page.setWebLifecycleState", {"state": "active"})
    assert bale.evaluate("window.lifecycle") == ["freeze", "resume"]
    print("Hidden Bale renderer frozen and resumed")

    for automatic in [True, False]:
        begin("success", automatic, overdue=automatic)
        state, fixture = finish("ledgerWatching")
        assert fixture["clicks"] >= 1 and fixture["stage"] == "latest"
        assert state["checkedAt"] >= fixture["latestAt"] > baseline["checkedAt"]
        assert [r["reference"] for r in state["rows"]] == ["410002", "410001"]
        if automatic:
            assert bale.evaluate("performance.timeOrigin") > origin
        ui.wait_for_function("async () => (await ledger()).rows[0].delivery?.state === 'delivered'", timeout=5000)
        fresh = ui.evaluate("ledger()")["rows"][0]
        assert fresh["direction"] == "deposit" and fresh["amount"] == 870000
        assert fresh["delivery"]["count"] == 1
        assert len(posts) == 1
        path, key, payload = posts[0]
        assert path == "/receipts" and key == fresh["id"] == payload["id"]
        assert payload["bank_reference"] == "410002" and payload["account_number"] == ACCOUNT
        assert payload["amount"] == 870000 and payload["source"] == "bmi_bale"

    # A virtual list may silently regress to the old receipt with no jump UI.
    bale.evaluate("fixture.reset('baseline')")
    check.click()
    stale, _ = finish("ledgerBaleLatest")
    assert stale["checkedAt"] == state["checkedAt"] and len(posts) == 1

    # Even at the confirmed end a different account cannot advance this clock.
    bale.evaluate("""() => {
      fixture.reset("ready");
      document.querySelectorAll('[data-sid^="41"]').forEach(node => node.remove());
    }""")
    check.click()
    different, _ = finish("ledgerAccountUnavailable")
    assert different["checkedAt"] == state["checkedAt"]
    assert [row["id"] for row in different["rows"]] == [row["id"] for row in state["rows"]]
    assert len(posts) == 1
    print("PASS: verified stuck and delayed jumps, hidden tab, account, timestamps and one HTTPS webhook")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory, sync_playwright() as playwright:
        root = Path(directory)
        with webhook(root) as hook, browser(playwright, root) as pages:
            test_ledger(*pages, *hook)
