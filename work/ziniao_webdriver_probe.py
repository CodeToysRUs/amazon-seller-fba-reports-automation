import json
import os
import re
import socket
import subprocess
import time
import urllib.request
import uuid
from datetime import date
from pathlib import Path


STORE_CONFIGS = {
    "kka": {"displayName": "KKaccessory-UK-EU", "storeName": os.environ.get("KKA_STORE_NAME", "KKaccessory-UK-EU")},
    "kk": {"displayName": "KK老店", "storeName": os.environ.get("KK_STORE_NAME", "KK老店")},
}
STORE_KEY = os.environ.get("AMZ_VAT_STORE", "kka").strip().lower()
if STORE_KEY not in STORE_CONFIGS:
    raise SystemExit(f"Unknown AMZ_VAT_STORE: {STORE_KEY}")
STORE = STORE_CONFIGS[STORE_KEY]
STORE_ID = os.environ.get(f"{STORE_KEY.upper()}_STORE_ID", "").strip()
STORE_NAME = STORE["storeName"].strip()

EXE_PATH = Path(r"C:\Program Files\ziniao\ziniao.exe")
LOG_DIR = Path(r"C:\Users\MY-PC-Roman02\AppData\Roaming\ziniaobrowser\instances\userdata1\logs\client")
WORKDIR = Path(__file__).resolve().parents[1]
BASE_DIR = Path(r"C:\Users\MY-PC-Roman02\WPSDrive\1455403809\WPS企业云盘\明洋科技\团队文档\系统自动化文件集\数据")
SENSITIVE_KEYS = {"password", "apikey", "token"}


def resolve_target_month():
    env_year = os.environ.get("AMZ_VAT_TARGET_YEAR")
    env_month = os.environ.get("AMZ_VAT_TARGET_MONTH")
    if env_year and env_month:
        month = int(env_month)
        if not 1 <= month <= 12:
            raise ValueError("AMZ_VAT_TARGET_MONTH must be 1-12")
        return int(env_year), month

    today = date.today()
    year = today.year
    month = today.month - 1
    if month == 0:
        year -= 1
        month = 12
    return year, month


TARGET_YEAR, TARGET_MONTH = resolve_target_month()
MONTH_DIR = BASE_DIR / f"{TARGET_YEAR}{TARGET_MONTH:02d}国外VAT"
DOWNLOAD_DIR = MONTH_DIR / "_download"


def free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def post(port, payload, timeout=120):
    req = urllib.request.Request(
        f"http://127.0.0.1:{port}",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        text = resp.read().decode("utf-8", errors="replace")
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        return {"_text": text[:2000]}


def post_with_retry(port, payload, attempts=5, timeout=120, delay=2):
    last_error = None
    for attempt in range(1, attempts + 1):
        try:
            return post(port, payload, timeout=timeout)
        except Exception as exc:
            last_error = exc
            if attempt == attempts:
                raise
            time.sleep(delay)
    raise last_error


def redact(value):
    if isinstance(value, dict):
        out = {}
        for key, inner in value.items():
            if any(secret in key.lower() for secret in SENSITIVE_KEYS):
                out[key] = "***"
            else:
                out[key] = redact(inner)
        return out
    if isinstance(value, list):
        return [redact(inner) for inner in value]
    return value


def find_user_info():
    pattern = re.compile(r"Received parameters: / (\{.*\})")
    log_paths = sorted(LOG_DIR.glob("webdriver.*.log"), key=lambda p: p.stat().st_mtime, reverse=True)
    for path in log_paths:
        text = path.read_text(encoding="utf-8", errors="ignore")
        for match in reversed(pattern.findall(text)):
            try:
                data = json.loads(match)
            except json.JSONDecodeError:
                continue
            if all(data.get(key) for key in ("company", "username", "password")):
                return {key: data[key] for key in ("company", "username", "password")}
    raise RuntimeError("No WebDriver login parameters found in local ziniao logs")


def find_target_browser(browser_list):
    for item in browser_list or []:
        blob = json.dumps(item, ensure_ascii=False)
        if STORE_ID and STORE_ID in blob:
            return item
        if STORE_NAME and STORE_NAME.lower() in blob.lower():
            return item
    return None


def summarize_browser(item):
    if not isinstance(item, dict):
        return str(item)[:200]
    interesting = {}
    for key in ("browserName", "name", "browserId", "id", "browserOauth", "browserIp", "siteId", "platform_id", "platform_name"):
        if item.get(key):
            interesting[key] = item.get(key)
    return interesting or str(item)[:200]


def main():
    DOWNLOAD_DIR.mkdir(parents=True, exist_ok=True)
    user_info = find_user_info()
    port = free_port()
    print(json.dumps({"event": "launching", "storeKey": STORE_KEY, "storeName": STORE_NAME, "port": port, "exe": str(EXE_PATH)}, ensure_ascii=False))
    proc = subprocess.Popen(
        [str(EXE_PATH), "--run_type=web_driver", "--ipc_type=http", f"--port={port}"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )

    last_error = None
    result = None
    for _ in range(50):
        try:
            result = post_with_retry(port, {"action": "getBrowserList", "requestId": str(uuid.uuid4()), **user_info}, attempts=3, timeout=5, delay=1)
            print(json.dumps({"event": "bridge_ready", "result": redact(result)}, ensure_ascii=False))
            break
        except Exception as exc:
            last_error = repr(exc)
            time.sleep(1)
    else:
        print(json.dumps({"event": "bridge_not_ready", "error": last_error}, ensure_ascii=False))
        return 2

    browser_list = result.get("browserList") or []
    browser = find_target_browser(browser_list)
    if not browser:
        print(json.dumps({
            "event": "target_browser_not_found",
            "storeKey": STORE_KEY,
            "targetStoreId": STORE_ID,
            "targetStoreName": STORE_NAME,
            "availableBrowsers": [redact(summarize_browser(item)) for item in browser_list],
        }, ensure_ascii=False))
        return 3

    oauth = browser.get("browserOauth") or browser.get("oauth")
    browser_id = browser.get("browserId") or browser.get("id") or STORE_ID
    if oauth and not str(oauth).isdigit():
        store_selector = {"browserOauth": oauth}
    elif browser_id:
        store_selector = {"browserId": str(browser_id)}
    else:
        print(json.dumps({"event": "target_browser_missing_selector", "result": redact(browser)}, ensure_ascii=False))
        return 4
    print(json.dumps({"event": "target_browser", "selector": store_selector, "result": redact(browser)}, ensure_ascii=False))

    payload = {
        "action": "startBrowser",
        "internalPluginList": "",
        "isWaitPluginUpdate": True,
        "isHeadless": 0,
        "requestId": str(uuid.uuid4()),
        "isWebDriverReadOnlyMode": 0,
        "cookieTypeLoad": 0,
        "cookieTypeSave": 0,
        "runMode": "1",
        "isLoadUserPlugin": True,
        "pluginIdType": 1,
        "privacyMode": 1,
        "notPromptForDownload": 1,
        "forceDownloadPath": str(DOWNLOAD_DIR),
        **user_info,
        **store_selector,
    }
    start_result = post_with_retry(port, payload, attempts=5, timeout=20, delay=2)
    print(json.dumps({"event": "startBrowser", "result": redact(start_result)}, ensure_ascii=False))

    if str(start_result.get("statusCode")) == "0":
        (WORKDIR / "work" / "ziniao_webdriver_session.json").write_text(
            json.dumps({
                "storeKey": STORE_KEY,
                "storeName": STORE_NAME,
                "port": port,
                "pid": proc.pid,
                "targetYear": TARGET_YEAR,
                "targetMonth": TARGET_MONTH,
                "monthDir": str(MONTH_DIR),
                "downloadDir": str(DOWNLOAD_DIR),
                "targetBrowser": browser,
                "storeSelector": store_selector,
                "startBrowser": start_result,
            }, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        return 0
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
