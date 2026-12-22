"""A content-addressed, resumable cache for the public country extract."""
import hashlib
import os
from pathlib import Path
import re
import shutil
from urllib.parse import urljoin, urlsplit

import requests

URL = "https://download.geofabrik.de/asia/nepal-latest.osm.pbf"
LIMIT = 900_000_000


def get(url, headers):
    for _ in range(5):
        parsed = urlsplit(url)
        if parsed.scheme != "https" or parsed.netloc != "download.geofabrik.de":
            raise ValueError("Unexpected mirror")
        response = requests.get(url, stream=True, allow_redirects=False, timeout=(10, 60),
                                headers={"User-Agent": "SatkarHMS/2.2 Nepal map updater",
                                         "Accept-Encoding": "identity", **headers})
        if not response.is_redirect:
            return response
        url = urljoin(url, response.headers["Location"])
        response.close()
    raise ValueError("Too many redirects")


def checksum():
    with get(URL + ".md5", {}) as r:
        r.raise_for_status()
        value = r.raw.read(256).decode("ascii").split()[0]
        if not re.fullmatch("[0-9a-f]{32}", value):
            raise ValueError("Bad published MD5")
        return value


def verify(path, expected):
    # MD5 is the publisher's transfer checksum. Use SHA-256 for version identity.
    md5, sha = hashlib.md5(usedforsecurity=False), hashlib.sha256()
    with path.open("rb") as f:
        while block := f.read(1024 * 1024):
            md5.update(block)
            sha.update(block)
    if md5.hexdigest() != expected:
        raise ValueError("Geofabrik checksum mismatch")
    return sha.hexdigest()


def acquire(cache: Path, expected):
    cache.mkdir(parents=True, exist_ok=True)
    path = cache / (expected + ".osm.pbf")
    if path.exists():
        return path, verify(path, expected)
    part = path.with_suffix(".part")
    offset = part.stat().st_size if part.exists() else 0
    if offset and offset <= LIMIT:
        try:
            sha = verify(part, expected)
            os.replace(part, path)
            return path, sha
        except ValueError:
            pass
    with get(URL, {"Range": f"bytes={offset}-"} if offset else {}) as r:
        if r.status_code == 416:
            part.unlink(missing_ok=True)
            raise ValueError("Partial file rejected, next run starts fresh")
        r.raise_for_status()
        if r.status_code == 206:
            match = re.fullmatch(r"bytes (\d+)-(\d+)/(\d+)", r.headers.get("Content-Range", ""))
            if not match or int(match[1]) != offset:
                raise ValueError("Unexpected range")
            total = int(match[3])
        elif r.status_code == 200:
            offset = 0
            total = int(r.headers.get("Content-Length", LIMIT))
        else:
            raise ValueError("Unexpected HTTP response")
        if total > LIMIT or shutil.disk_usage(cache).free < total - offset + 128_000_000:
            raise ValueError("Insufficient space or oversized extract")
        with part.open("ab" if offset else "wb") as f:
            for chunk in r.iter_content(1024 * 256):
                if f.tell() + len(chunk) > LIMIT:
                    raise ValueError("Response too large")
                f.write(chunk)
            f.flush()
            os.fsync(f.fileno())
    try:
        sha = verify(part, expected)
    except ValueError:
        part.unlink()
        raise
    os.replace(part, path)
    return path, sha
