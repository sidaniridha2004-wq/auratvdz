import argparse
import base64
from concurrent.futures import ThreadPoolExecutor, as_completed
import html
import json
import os
import re
import secrets
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

# Firebase Remote Config coordinates from PrimeTV OTT v2.4.5
DEFAULT_FIREBASE_API_KEY = "AIzaSyC_5FBCQ6YQFODLseprxggyn6bCEonfBuw"
DEFAULT_FIREBASE_APP_ID = "1:4279425740:android:5d10b40557a95920ab8069"
DEFAULT_FIREBASE_PROJECT_ID = "primetv-ott"
DEFAULT_PACKAGE_NAME = "primetv.ott"

# Last-known Supabase fallback if Firebase Remote Config is unreachable
DEFAULT_SUPABASE_URL = "https://zochbfirsdspbamdccqm.supabase.co"
DEFAULT_SUPABASE_KEY = "sb_publishable_CSX1wfAisJ4kroU66f42bg_cAF7M3v3"

RETRYABLE_HTTP_CODES = {408, 429, 500, 502, 503, 504}
PAGE_SIZE = 1000
APP_UA = "okhttp/4.12.0"
BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)


def clean_str(value):
    """Normalize optional strings, treating None and literal 'null' as empty."""
    if value is None:
        return ""
    text = str(value).strip()
    return "" if text.lower() == "null" else text


def sanitize_attr(value):
    """Make a string safe for #EXTINF quoted attributes and single-line directives."""
    return clean_str(value).replace('"', "'").replace("\r", " ").replace("\n", " ")


def http_request(
    url,
    *,
    method="GET",
    data=None,
    headers=None,
    timeout=25,
    retries=3,
    retry_delay=1.2,
):
    """Perform an HTTP request with retries and exponential backoff on transient errors."""
    req_headers = {"User-Agent": APP_UA}
    if headers:
        req_headers.update(headers)

    last_exc = None
    for attempt in range(retries):
        req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read().decode("utf-8", errors="replace"), dict(resp.headers)
        except urllib.error.HTTPError as exc:
            last_exc = exc
            if exc.code not in RETRYABLE_HTTP_CODES or attempt == retries - 1:
                raise
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            last_exc = exc
            if attempt == retries - 1:
                raise
        time.sleep(retry_delay * (2 ** attempt))

    raise last_exc


def http_json(url, **kwargs):
    """Fetch and parse a JSON HTTP response."""
    body, _ = http_request(url, **kwargs)
    return json.loads(body)


def fetch_remote_config(
    api_key=DEFAULT_FIREBASE_API_KEY,
    app_id=DEFAULT_FIREBASE_APP_ID,
    project_id=DEFAULT_FIREBASE_PROJECT_ID,
    package_name=DEFAULT_PACKAGE_NAME,
    timeout=20,
    retries=3,
):
    """Fetch live Remote Config entries from PrimeTV OTT's Firebase project."""
    raw = bytearray(secrets.token_bytes(17))
    raw[0] = 0x70 | (raw[0] & 0x0F)
    fid = base64.urlsafe_b64encode(bytes(raw)).decode("ascii").rstrip("=")[:22]

    install_url = (
        f"https://firebaseinstallations.googleapis.com/v1/projects/"
        f"{project_id}/installations"
    )
    install_body = json.dumps({
        "fid": fid,
        "appId": app_id,
        "authVersion": "FIS_v2",
        "sdkVersion": "a:18.0.0",
    }).encode("utf-8")

    install_data = http_json(
        install_url,
        method="POST",
        data=install_body,
        headers={"Content-Type": "application/json", "x-goog-api-key": api_key},
        timeout=timeout,
        retries=retries,
    )
    auth_token = install_data["authToken"]["token"]

    rc_url = (
        f"https://firebaseremoteconfig.googleapis.com/v1/projects/"
        f"{project_id}/namespaces/firebase:fetch?key={api_key}"
    )
    rc_body = json.dumps({
        "appId": app_id,
        "appInstanceId": install_data.get("fid", fid),
        "appInstanceIdToken": auth_token,
        "packageName": package_name,
        "languageCode": "en-US",
        "sdkVersion": "22.1.0",
    }).encode("utf-8")

    rc_data = http_json(
        rc_url,
        method="POST",
        data=rc_body,
        headers={
            "Content-Type": "application/json",
            "X-Goog-Firebase-Installations-Auth": auth_token,
        },
        timeout=timeout,
        retries=retries,
    )
    return rc_data.get("entries", {})


# ---------------------------------------------------------------------------
# Backend 1: Supabase
# ---------------------------------------------------------------------------

def get_supabase_endpoints(rc):
    """Build ordered list of (url, apikey) endpoints from Remote Config + fallback."""
    endpoints = []
    for url_k, key_k in [
        ("supabase_url", "supabase_key"),
        ("supabase_url_backup", "supabase_key_backup"),
    ]:
        u = clean_str(rc.get(url_k)).rstrip("/")
        k = clean_str(rc.get(key_k))
        if u and k and (u, k) not in endpoints:
            endpoints.append((u, k))

    if (DEFAULT_SUPABASE_URL, DEFAULT_SUPABASE_KEY) not in endpoints:
        endpoints.append((DEFAULT_SUPABASE_URL, DEFAULT_SUPABASE_KEY))
    return endpoints


def supabase_fetch_all(endpoints, table, order, timeout=25, retries=3):
    """Fetch all rows from a Supabase REST table with pagination and failover."""
    last_err = None
    for base_url, api_key in endpoints:
        try:
            rows = []
            offset = 0
            headers = {
                "apikey": api_key,
                "Authorization": f"Bearer {api_key}",
                "Accept": "application/json",
            }
            while True:
                url = (
                    f"{base_url}/rest/v1/{table}"
                    f"?select=*&order={order}&limit={PAGE_SIZE}&offset={offset}"
                )
                batch = http_json(url, headers=headers, timeout=timeout, retries=retries)
                rows.extend(batch)
                if len(batch) < PAGE_SIZE:
                    return rows
                offset += PAGE_SIZE
        except Exception as exc:
            last_err = exc
            print(f"Warning: Supabase '{table}' failed on {base_url}: {exc}")

    raise RuntimeError(f"All Supabase endpoints failed for '{table}': {last_err}")


def fetch_catalog_supabase(rc, include_inactive=False, timeout=25, retries=3):
    """Fetch packages, channels, and sources from Supabase."""
    endpoints = get_supabase_endpoints(rc)

    print("Fetching Supabase packages...")
    raw_packages = supabase_fetch_all(
        endpoints, "packages", "sort_order.asc,name.asc,id.asc", timeout, retries
    )
    packages = [
        p for p in raw_packages
        if include_inactive or (p.get("is_active") and not p.get("is_deleted"))
    ]

    print("Fetching Supabase channels...")
    raw_channels = supabase_fetch_all(
        endpoints, "channels", "sort_order.asc,channel_number.asc,name.asc,id.asc",
        timeout, retries,
    )
    channels_by_pkg = {}
    for ch in raw_channels:
        if include_inactive or (ch.get("is_active") and not ch.get("is_deleted")):
            channels_by_pkg.setdefault(ch.get("package_id"), []).append(ch)

    print("Fetching Supabase channel sources...")
    raw_sources = supabase_fetch_all(
        endpoints, "channel_sources", "channel_id.asc,sort_order.asc,name.asc,id.asc",
        timeout, retries,
    )
    sources_by_ch = {}
    for src in raw_sources:
        if include_inactive or (src.get("is_active") and not src.get("is_deleted")):
            sources_by_ch.setdefault(src.get("channel_id"), []).append(src)

    catalog = []
    for pkg in packages:
        pkg_name = clean_str(pkg.get("name")) or "Other"
        pkg_channels = channels_by_pkg.get(pkg["id"], [])
        items = []
        for ch in pkg_channels:
            streams = collect_channel_streams(ch, sources_by_ch.get(ch["id"], []))
            if not streams:
                continue
            items.append({
                "id": ch["id"],
                "name": clean_str(ch.get("name")),
                "logo": clean_str(ch.get("logo_url")),
                "streams": streams,
            })
        if items:
            catalog.append({"name": pkg_name, "channels": items})
    return catalog


# ---------------------------------------------------------------------------
# Backend 2: PocketBase (failover if app switches to PocketBase)
# ---------------------------------------------------------------------------

def get_pocketbase_urls(rc):
    """Return ordered list of PocketBase base URLs from Remote Config."""
    urls = []
    for k in ("pocketbase_url", "pocketbase_url_backup", "pocketbase_url_backup2"):
        u = clean_str(rc.get(k)).rstrip("/")
        if u and u not in urls:
            urls.append(u)
    return urls


def pb_auth_headers(base_url, rc, timeout=20, retries=2):
    """Authenticate with PocketBase app_client collection if credentials exist."""
    email = clean_str(rc.get("pocketbase_auth_email"))
    password = clean_str(rc.get("pocketbase_auth_password"))
    if not email or not password:
        return {}
    body = json.dumps({"identity": email, "password": password}).encode("utf-8")
    res = http_json(
        f"{base_url}/api/collections/app_client/auth-with-password",
        method="POST",
        data=body,
        headers={"Content-Type": "application/json"},
        timeout=timeout,
        retries=retries,
    )
    token = clean_str(res.get("token"))
    return {"Authorization": token} if token else {}


def pb_fetch_all(urls, rc, collection, filter_expr="", sort_expr="", timeout=25, retries=3):
    """Fetch all paginated records from a PocketBase collection with server failover."""
    last_err = None
    for base_url in urls:
        try:
            headers = pb_auth_headers(base_url, rc, timeout, retries)
            items = []
            page = 1
            while True:
                qs = f"page={page}&perPage=500"
                if filter_expr:
                    qs += "&filter=" + urllib.parse.quote(filter_expr)
                if sort_expr:
                    qs += "&sort=" + urllib.parse.quote(sort_expr)
                res = http_json(
                    f"{base_url}/api/collections/{collection}/records?{qs}",
                    headers=headers,
                    timeout=timeout,
                    retries=retries,
                )
                batch = res.get("items", [])
                items.extend(batch)
                if page >= res.get("totalPages", 1) or not batch:
                    return items
                page += 1
        except Exception as exc:
            last_err = exc
            print(f"Warning: PocketBase '{collection}' failed on {base_url}: {exc}")

    raise RuntimeError(f"All PocketBase endpoints failed for '{collection}': {last_err}")


def fetch_catalog_pocketbase(rc, include_inactive=False, timeout=25, retries=3):
    """Fetch packages, channels, and sources from PocketBase."""
    urls = get_pocketbase_urls(rc)
    if not urls:
        raise RuntimeError("No PocketBase URL configured in Remote Config.")

    flt = "" if include_inactive else "active=true"
    print("Fetching PocketBase packages...")
    packages = pb_fetch_all(urls, rc, "packages", flt, "sort_order", timeout, retries)
    print("Fetching PocketBase channels...")
    channels = pb_fetch_all(urls, rc, "channels", flt, "sort_order,channel_number", timeout, retries)
    print("Fetching PocketBase channel sources...")
    sources = pb_fetch_all(urls, rc, "channel_sources", "", "sort_order", timeout, retries)

    channels_by_pkg = {}
    for ch in channels:
        channels_by_pkg.setdefault(ch.get("package"), []).append(ch)
    sources_by_ch = {}
    for src in sources:
        if include_inactive or src.get("active", True):
            sources_by_ch.setdefault(src.get("channel"), []).append(src)

    catalog = []
    for pkg in packages:
        pkg_name = clean_str(pkg.get("name")) or "Other"
        items = []
        for ch in channels_by_pkg.get(pkg["id"], []):
            streams = collect_channel_streams(ch, sources_by_ch.get(ch["id"], []))
            if not streams:
                continue
            items.append({
                "id": ch["id"],
                "name": clean_str(ch.get("name")),
                "logo": clean_str(ch.get("logo_url")),
                "streams": streams,
            })
        if items:
            catalog.append({"name": pkg_name, "channels": items})
    return catalog


# ---------------------------------------------------------------------------
# Backend 3: Xtream Codes (if catalog_source switches to xtream)
# ---------------------------------------------------------------------------

def xtream_credentials(rc, timeout=20, retries=3):
    """Resolve Xtream account credentials via provision.php or Remote Config."""
    prov_url = clean_str(rc.get("xtream_provision_url")).rstrip("/")
    prov_key = clean_str(rc.get("xtream_provision_key"))
    if prov_url:
        endpoint = prov_url if prov_url.endswith("/provision.php") else f"{prov_url}/provision.php"
        form = urllib.parse.urlencode({
            "device_id": uuid.uuid4().hex,
            "key": prov_key,
        }).encode("utf-8")
        res = http_json(
            endpoint,
            method="POST",
            data=form,
            headers={"Content-Type": "application/x-www-form-urlencoded"},
            timeout=timeout,
            retries=retries,
        )
        u, p = clean_str(res.get("username")), clean_str(res.get("password"))
        if u and p:
            return u, p

    u = clean_str(rc.get("xtream_stream_user"))
    p = clean_str(rc.get("xtream_stream_pass"))
    if u and p:
        return u, p
    raise RuntimeError("No Xtream credentials or provision URL available.")


def xtream_hosts(rc):
    """Collect candidate Xtream hosts from Remote Config."""
    hosts = []
    for key in ("xtream_hosts", "xtream_stream_host", "xtream_hls_hosts"):
        raw = clean_str(rc.get(key))
        for part in raw.split(","):
            h = part.strip().rstrip("/")
            if h and h not in hosts:
                hosts.append(h)
    return hosts


def fetch_catalog_xtream(rc, timeout=25, retries=3):
    """Fetch live categories and streams from Xtream player_api.php."""
    hosts = xtream_hosts(rc)
    if not hosts:
        raise RuntimeError("No Xtream hosts configured in Remote Config.")

    user, passwd = xtream_credentials(rc, timeout, retries)
    output_ext = clean_str(rc.get("xtream_output")).lower()
    if output_ext not in ("ts", "m3u8"):
        output_ext = "m3u8"

    last_err = None
    for host in hosts:
        try:
            base = (
                f"{host}/player_api.php?username={urllib.parse.quote(user)}"
                f"&password={urllib.parse.quote(passwd)}"
            )
            print(f"Fetching Xtream categories from {host}...")
            cats = http_json(f"{base}&action=get_live_categories", timeout=timeout, retries=retries)
            print(f"Fetching Xtream live streams from {host}...")
            streams = http_json(f"{base}&action=get_live_streams", timeout=timeout, retries=retries)

            if isinstance(cats, dict) or isinstance(streams, dict):
                raise RuntimeError("Xtream panel rejected credentials or returned object")

            by_cat = {}
            for s in streams:
                by_cat.setdefault(str(s.get("category_id", "")), []).append(s)

            catalog = []
            seen_cats = set()
            for cat in cats:
                cid = str(cat.get("category_id", ""))
                cname = clean_str(cat.get("category_name")) or "Uncategorized"
                seen_cats.add(cid)
                items = []
                for s in by_cat.get(cid, []):
                    sid = clean_str(s.get("stream_id"))
                    if not sid:
                        continue
                    items.append({
                        "id": sid,
                        "name": clean_str(s.get("name")),
                        "logo": clean_str(s.get("stream_icon")),
                        "streams": [{
                            "name": "",
                            "url": f"{host}/live/{user}/{passwd}/{sid}.{output_ext}",
                            "user_agent": "",
                            "referrer": "",
                            "drm_scheme": "",
                            "drm_license_url": "",
                        }],
                    })
                if items:
                    catalog.append({"name": cname, "channels": items})
            return catalog
        except Exception as exc:
            last_err = exc
            print(f"Warning: Xtream host {host} failed: {exc}")

    raise RuntimeError(f"All Xtream hosts failed: {last_err}")


# ---------------------------------------------------------------------------
# Optional: Footfy Live Sports Events
# ---------------------------------------------------------------------------

def parse_footfy_stream(raw_item):
    """Parse a Footfy stream config entry (URL, pipe headers, and DRM)."""
    raw_url = clean_str(raw_item.get("url"))
    if not raw_url or clean_str(raw_item.get("type")).lower() == "iframe":
        return None

    parts = raw_url.split("|")
    stream_url = parts[0].strip()
    if not stream_url.startswith(("http://", "https://")):
        return None

    user_agent = ""
    referrer = ""
    for param in parts[1:]:
        if "=" not in param:
            continue
        k, v = param.split("=", 1)
        k_low = k.strip().lower()
        v = v.strip()
        if k_low in ("referer", "referrer"):
            referrer = v
        elif k_low == "user-agent":
            user_agent = v

    drm_scheme = ""
    drm_license = ""
    drm = raw_item.get("drm")
    if isinstance(drm, dict):
        dtype = clean_str(drm.get("type")).lower()
        if dtype == "clearkey":
            kid = clean_str(drm.get("key_id"))
            key = clean_str(drm.get("key"))
            if kid and key:
                drm_scheme = "clearkey"
                drm_license = f"{kid}:{key}"
        elif dtype == "widevine":
            lic = clean_str(drm.get("license"))
            if lic:
                drm_scheme = "widevine"
                drm_license = lic

    return {
        "name": clean_str(raw_item.get("name")),
        "url": stream_url,
        "user_agent": user_agent,
        "referrer": referrer,
        "drm_scheme": drm_scheme,
        "drm_license_url": drm_license,
    }


def fetch_footfy_live_events(rc, timeout=20, retries=2):
    """Scrape currently live sports events from Footfy when enabled."""
    base_url = clean_str(rc.get("live_events_base_url") or "https://footfytv.my").rstrip("/")
    print(f"Fetching Live Events from {base_url}...")
    page_html, _ = http_request(
        f"{base_url}/",
        headers={"User-Agent": BROWSER_UA, "Accept": "text/html,application/xhtml+xml"},
        timeout=timeout,
        retries=retries,
    )

    cards = re.findall(r'<a\s+class="footfy-event-card"([^>]*)>([\s\S]*?)</a>', page_html)
    events = []
    for attrs, inner in cards:
        status_m = re.search(r'data-api-status=["\']([^"\']+)["\']', attrs)
        if not status_m or status_m.group(1).lower() != "live":
            continue
        href_m = re.search(r'href=["\']([^"\']*match\.php\?id=(\d+)[^"\']*)["\']', attrs)
        if not href_m:
            continue

        match_url = html.unescape(href_m.group(1))
        if match_url.startswith("/"):
            match_url = base_url + match_url
        match_id = href_m.group(2)

        teams = re.findall(
            r'<div\s+class="footfy-event-team"[^>]*>[\s\S]*?<span>([^<]+)</span>',
            inner,
        )
        league_m = re.search(
            r'<div\s+class="footfy-event-league"[^>]*>[\s\S]*?<span>([^<]+)</span>',
            inner,
        )
        title = " vs ".join(html.unescape(t.strip()) for t in teams[:2]) if teams else f"Match {match_id}"
        if league_m:
            title = f"{title} ({html.unescape(league_m.group(1).strip())})"

        try:
            match_html, _ = http_request(
                match_url,
                headers={"User-Agent": BROWSER_UA, "Referer": f"{base_url}/"},
                timeout=timeout,
                retries=retries,
            )
            cfg_m = re.search(r'const\s+config\s*=\s*(\{[\s\S]*?\});', match_html)
            if not cfg_m:
                continue
            cfg = json.loads(cfg_m.group(1))
            parsed_streams = []
            for idx, item in enumerate(cfg.get("streams", []), start=1):
                st = parse_footfy_stream(item)
                if st:
                    if not st["name"]:
                        st["name"] = f"Server {idx}"
                    parsed_streams.append(st)
            if parsed_streams:
                events.append({
                    "id": f"footfy_{match_id}",
                    "name": title,
                    "logo": "",
                    "streams": parsed_streams,
                })
        except Exception as exc:
            print(f"Warning: Could not resolve Footfy match {match_id}: {exc}")

    return events


# ---------------------------------------------------------------------------
# M3U formatting & shared helpers
# ---------------------------------------------------------------------------

def collect_channel_streams(channel, channel_sources):
    """Collect valid, deduplicated HTTP(S) stream entries for a channel."""
    streams = []
    seen_urls = set()

    for src in channel_sources:
        url = clean_str(src.get("url"))
        if not url.startswith(("http://", "https://")) or url in seen_urls:
            continue
        seen_urls.add(url)
        streams.append({
            "name": clean_str(src.get("name")),
            "url": url,
            "user_agent": src.get("user_agent"),
            "referrer": src.get("referrer"),
            "drm_scheme": src.get("drm_scheme"),
            "drm_license_url": src.get("drm_license_url"),
        })

    fallback_url = clean_str(channel.get("m3u8_url"))
    if fallback_url.startswith(("http://", "https://")) and fallback_url not in seen_urls:
        streams.append({
            "name": "Fallback",
            "url": fallback_url,
            "user_agent": "",
            "referrer": "",
            "drm_scheme": "",
            "drm_license_url": "",
        })

    return streams


def probe_stream(stream, timeout=8):
    """Check that a source returns media instead of an HTTP error or HTML page."""
    headers = {
        "User-Agent": clean_str(stream.get("user_agent")) or APP_UA,
        "Accept": "application/vnd.apple.mpegurl, application/dash+xml, video/*, audio/*, application/octet-stream, */*",
        "Range": "bytes=0-8191",
    }
    referrer = clean_str(stream.get("referrer"))
    if referrer:
        headers["Referer"] = referrer

    req = urllib.request.Request(stream["url"], headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as response:
            status = response.getcode()
            content_type = clean_str(response.headers.get("Content-Type")).lower()
            prefix = response.read(8192)
    except urllib.error.HTTPError as exc:
        exc.close()
        return False, f"http-{exc.code}"
    except (urllib.error.URLError, TimeoutError, OSError):
        return False, "network-error"

    if status not in (200, 206):
        return False, f"http-{status}"
    if not prefix:
        return False, "empty-response"

    sample = prefix.decode("utf-8", errors="ignore").lstrip("\ufeff \t\r\n")
    is_dash = (
        "application/dash+xml" in content_type
        or re.match(r"(?:<\?xml[^>]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<(?:(?:[\w.-]+):)?MPD(?:\s|>)", sample, re.I)
    )
    if is_dash and re.search(r"<(?:[\w.-]+:)?ContentProtection(?:\s|/?>)", sample, re.I):
        return False, "protected-dash"
    if "text/html" in content_type or re.match(r"<!doctype\s+html|<html(?:\s|>)", sample, re.I):
        return False, "html-response"
    if "application/json" in content_type or content_type.endswith("+json") or sample.startswith(("{", "[")):
        return False, "non-media-response"

    is_hls = "mpegurl" in content_type or sample.upper().startswith("#EXTM3U")
    is_media_type = (
        content_type.startswith(("video/", "audio/"))
        or "application/octet-stream" in content_type
    )
    if is_hls or is_dash or is_media_type:
        return True, "ok"
    return False, "unsupported-content-type"


def validate_catalog_streams(catalog, timeout=8, workers=8):
    """Filter unavailable sources from a catalog using bounded range requests."""
    tasks = []
    for package in catalog:
        for channel in package["channels"]:
            for stream in channel["streams"]:
                tasks.append((stream, channel["name"]))

    if not tasks:
        return catalog

    results = {}
    worker_count = max(1, min(int(workers), 16))
    with ThreadPoolExecutor(max_workers=worker_count) as executor:
        futures = {
            executor.submit(probe_stream, stream, timeout): (stream, channel_name)
            for stream, channel_name in tasks
        }
        for future in as_completed(futures):
            stream, channel_name = futures[future]
            results[id(stream)] = future.result()
            playable, reason = results[id(stream)]
            if not playable:
                source_name = clean_str(stream.get("name")) or "source"
                print(f"Warning: Skipping {channel_name} [{source_name}]: {reason}.")

    filtered_catalog = []
    kept = 0
    skipped = 0
    for package in catalog:
        channels = []
        for channel in package["channels"]:
            streams = []
            for stream in channel["streams"]:
                playable, _ = results[id(stream)]
                if playable:
                    streams.append(stream)
                    kept += 1
                else:
                    skipped += 1
            if streams:
                channels.append({**channel, "streams": streams})
        if channels:
            filtered_catalog.append({**package, "channels": channels})

    print(f"Stream check kept {kept} source(s) and skipped {skipped}.")
    return filtered_catalog


def format_m3u_entry(channel_id, display_name, logo, group_title, stream):
    """Format a single M3U entry block with optional DRM and header directives."""
    safe_id = sanitize_attr(channel_id)
    safe_name = sanitize_attr(display_name)
    safe_logo = sanitize_attr(logo)
    safe_group = sanitize_attr(group_title)

    lines = [
        f'#EXTINF:-1 tvg-ID="{safe_id}" tvg-name="{safe_name}" '
        f'tvg-logo="{safe_logo}" group-title="{safe_group}",{safe_name}'
    ]

    drm_scheme = clean_str(stream.get("drm_scheme")).lower()
    drm_license = clean_str(stream.get("drm_license_url"))
    if drm_scheme and drm_license:
        lines.append(f"#KODIPROP:inputstream.adaptive.license_type={drm_scheme}")
        lines.append(f"#KODIPROP:inputstream.adaptive.license_key={drm_license}")

    user_agent = clean_str(stream.get("user_agent"))
    if user_agent:
        lines.append(f"#EXTVLCOPT:http-user-agent={user_agent}")

    referrer = clean_str(stream.get("referrer"))
    if referrer:
        lines.append(f"#EXTVLCOPT:http-referrer={referrer}")

    lines.append(stream["url"])
    return "\n".join(lines) + "\n"


def build_m3u(catalog, single_source=False):
    """Build M3U content and stream/channel counters from normalized catalog."""
    lines = ["#EXTM3U\n"]
    total_streams = 0
    total_channels = 0

    for pkg in catalog:
        pkg_name = pkg["name"]
        for ch in pkg["channels"]:
            streams = ch["streams"][:1] if single_source else ch["streams"]
            if not streams:
                continue
            total_channels += 1
            for s in streams:
                display_name = ch["name"]
                if len(streams) > 1 and s["name"]:
                    display_name = f"{ch['name']} [{s['name']}]"
                lines.append(
                    format_m3u_entry(ch["id"], display_name, ch["logo"], pkg_name, s)
                )
                total_streams += 1

    return lines, total_streams, total_channels


def resolve_catalog(rc, args):
    """Fetch catalog using requested or auto-detected backend with cross-backend failover."""
    loaders = {
        "supabase": lambda: fetch_catalog_supabase(
            rc, include_inactive=args.include_inactive, timeout=args.timeout, retries=args.retries
        ),
        "pocketbase": lambda: fetch_catalog_pocketbase(
            rc, include_inactive=args.include_inactive, timeout=args.timeout, retries=args.retries
        ),
        "xtream": lambda: fetch_catalog_xtream(
            rc, timeout=args.timeout, retries=args.retries
        ),
    }

    if args.source != "auto":
        return args.source, loaders[args.source]()

    preferred = clean_str(rc.get("catalog_source")).lower()
    order = []
    if preferred in loaders:
        order.append(preferred)
    for fallback in ("supabase", "pocketbase", "xtream"):
        if fallback not in order:
            order.append(fallback)

    last_err = None
    for backend in order:
        if backend == "pocketbase" and not get_pocketbase_urls(rc):
            continue
        try:
            catalog = loaders[backend]()
            if catalog:
                return backend, catalog
        except Exception as exc:
            last_err = exc
            print(f"Warning: Backend '{backend}' failed ({exc}), trying next...")

    raise RuntimeError(f"All catalog backends failed: {last_err}")


def parse_args():
    default_out = os.path.join(
        os.path.dirname(os.path.abspath(__file__)), "primetv_playlist.m3u"
    )
    parser = argparse.ArgumentParser(
        description="Generate an M3U playlist from the PrimeTV OTT backend API."
    )
    parser.add_argument("-o", "--output", default=default_out, help="Output M3U file path")
    parser.add_argument(
        "--source",
        choices=["auto", "supabase", "xtream", "pocketbase"],
        default="auto",
        help="Backend source to use (default: auto from Remote Config with failover)",
    )
    parser.add_argument(
        "--single-source",
        action="store_true",
        help="Keep only the top-priority stream per channel",
    )
    parser.add_argument(
        "--include-inactive",
        action="store_true",
        help="Include inactive/deleted packages, channels, and sources (Supabase/PocketBase)",
    )
    parser.add_argument(
        "--live-events",
        action="store_true",
        help="Also fetch live sports events from Footfy when enabled",
    )
    parser.add_argument(
        "--check-streams",
        action="store_true",
        help="Probe each stream with a small Range request and skip errors, HTML, and protected DASH",
    )
    parser.add_argument(
        "--probe-timeout",
        type=float,
        default=8,
        help="Timeout in seconds for each stream probe (default: 8)",
    )
    parser.add_argument(
        "--probe-workers",
        type=int,
        default=8,
        help="Maximum concurrent stream probes (default: 8, max: 16)",
    )
    parser.add_argument(
        "--dump-config",
        action="store_true",
        help="Print live Firebase Remote Config entries and exit",
    )
    parser.add_argument("--timeout", type=int, default=25, help="HTTP timeout in seconds")
    parser.add_argument("--retries", type=int, default=3, help="HTTP retries per request")
    return parser.parse_args()


def main():
    args = parse_args()
    print("Starting PrimeTV OTT API to M3U generator...")

    try:
        rc = fetch_remote_config(timeout=args.timeout, retries=args.retries)
        print(f"Remote Config loaded ({len(rc)} keys, catalog_source={rc.get('catalog_source', 'N/A')}).")
    except Exception as exc:
        print(f"Warning: Remote Config unavailable ({exc}); using built-in fallback config.")
        rc = {}

    if args.dump_config:
        print(json.dumps(rc, indent=2, sort_keys=True, ensure_ascii=False))
        return

    backend, catalog = resolve_catalog(rc, args)

    if args.live_events and clean_str(rc.get("live_events_enabled")).lower() != "false":
        try:
            events = fetch_footfy_live_events(rc, timeout=args.timeout, retries=args.retries)
            if events:
                catalog.insert(0, {"name": "Live Events", "channels": events})
                print(f"Added {len(events)} Footfy live event(s).")
        except Exception as exc:
            print(f"Warning: Live Events fetch failed ({exc}).")

    if args.check_streams:
        catalog = validate_catalog_streams(
            catalog,
            timeout=max(0.5, args.probe_timeout),
            workers=args.probe_workers,
        )

    lines, total_streams, total_channels = build_m3u(catalog, single_source=args.single_source)
    if total_streams == 0:
        print("Error: 0 streams retrieved; keeping any existing output file untouched.")
        sys.exit(1)

    tmp_file = f"{args.output}.tmp"
    with open(tmp_file, "w", encoding="utf-8") as f:
        f.writelines(lines)
    os.replace(tmp_file, args.output)

    print(
        f"\nDone! [{backend}] Generated {args.output} "
        f"with {total_streams} streams across {total_channels} channels "
        f"in {len(catalog)} packages."
    )


if __name__ == "__main__":
    main()
