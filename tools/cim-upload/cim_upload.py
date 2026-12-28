#!/usr/bin/env python3
"""Send CIM XML files to the OMS and see what happened to them.

  python cim_upload.py selftest
  python cim_upload.py upload Jagjeetpur.xml --region haridwar --kind full --wait
  python cim_upload.py upload changes.xml --region haridwar --kind delta --remove 1290000005 --replace 1290000001 1290000009
  python cim_upload.py status 6f1c2a34-5b67-4c89-9d01-23456789abcd
  python cim_upload.py list

Needs Python 3.8 or later and nothing else. The full guide is docs/CIM_UPLOAD_API.md.

Settings come from environment variables, or from cim_upload.ini next to this script (or --config FILE):
  [oms]
  OMS_URL = https://192.168.10.50:8443
  CIM_KEY_ID = cim_...
  CIM_SECRET = ...
  CIM_CA_FILE = oms-ca.crt          (the certificate file you got from the OMS team; a relative path starts at the ini)
An environment variable wins over the file. The secret is never taken from the command line and never printed.

Exit codes: 0 done | 2 wrong command, settings or file (nothing was sent) | 3 the OMS refused the request
            4 the OMS could not be reached or stayed busy | 5 the upload ended as refused, failed or rejected
            6 --wait: the check was not finished in time (the upload itself is safe; ask again with "status")
"""
import argparse
import configparser
import email.utils
import hashlib
import hmac
import http.client
import json
import os
import re
import secrets
import socket
import ssl
import sys
import time
from urllib.parse import quote, urlsplit

VERSION = "1.0"
UPLOADS = "/api/cim/uploads"
EMPTY_SHA256 = hashlib.sha256(b"").hexdigest()
MAX_IDS = 200                     # removals and replacements together, same as the server
MAX_REQUEST_LINE = 14000          # the web server and Node.js accept 16 KB for the address and the headers
TRIES = 6
MAX_PAUSE_S = 120                 # told to wait longer than this (too many undecided uploads): stop and say so
TIMEOUT_S = 180
MRID = re.compile(r"[A-Za-z0-9_.|:-]{1,128}")
UPLOAD_ID = re.compile(r"[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}")
WORKING = ("waiting", "checking")
ENDED_BADLY = ("refused", "failed", "rejected")

# Copied from backend/src/test-support/cimSignatureVectors.json: the server's own tests use the same numbers.
# The secret is made up.
VECTOR_SECRET = "dGVzdC1vbmx5LXNlY3JldC1ub3QtYS1yZWFsLWtleSE"
VECTORS = [
    {"name": "GET one upload, no query, empty body",
     "method": "GET", "path": "/api/cim/uploads/0b2f7d0a-6d0c-4a55-9b62-0f4f6f1f9f10",
     "params": {},
     "timestamp": "1798440000000", "nonce": "nonce-0000000000000001",
     "body": "",
     "sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
     "canonical_query": "",
     "signature": "8eace35fcde8a94eb8a26b590ebe6ccae5dc80715be0abc3693158d423b4e48c"},
    {"name": "GET list with limit",
     "method": "GET", "path": "/api/cim/uploads",
     "params": {"limit": "20"},
     "timestamp": "1798440000001", "nonce": "nonce-0000000000000002",
     "body": "",
     "sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
     "canonical_query": "limit=20",
     "signature": "fb24724d09a0d1eb2633adce76df79e0a46e95356ab39c7fdfe5c528fdc4cbf4"},
    {"name": "POST full file, parameters are sorted",
     "method": "POST", "path": "/api/cim/uploads",
     "params": {"region": "haridwar", "kind": "full", "file_name": "Jagjeetpur (new) 28-12.xml"},
     "timestamp": "1798440000002", "nonce": "nonce-0000000000000003",
     "body": "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\"></rdf:RDF>\n",
     "sha256": "8fe6a6978b9d1e911da410717067c58107ad363ef9f0a17cd290d4a7c6195531",
     "canonical_query": "file_name=Jagjeetpur%20%28new%29%2028-12.xml&kind=full&region=haridwar",
     "signature": "bd2b0e60c9a63630274eba85c4cb2d619aaf037fab1bf25b16129ad095e7a8c8"},
    {"name": "POST delta, comma, > and : are encoded, + is a space",
     "method": "POST", "path": "/api/cim/uploads",
     "params": {"region": "dehradun", "kind": "delta", "remove": "SW_1,PTR:2", "replace": "OLD:1>NEW:1,OLD_2>NEW_2", "file_name": "a b.xml"},
     "timestamp": "1798440000003", "nonce": "nonce_0000000000000004",
     "body": "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\"></rdf:RDF>\n",
     "sha256": "8fe6a6978b9d1e911da410717067c58107ad363ef9f0a17cd290d4a7c6195531",
     "canonical_query": "file_name=a%20b.xml&kind=delta&region=dehradun&remove=SW_1%2CPTR%3A2&replace=OLD%3A1%3ENEW%3A1%2COLD_2%3ENEW_2",
     "signature": "b76deaaeb509aad527516ebbcb250654450b22c3326abb0a24a4c9dac32b51fd"},
    {"name": "characters encodeURIComponent leaves alone: ! ' ( ) *, and ~ stays",
     "method": "POST", "path": "/api/cim/uploads",
     "params": {"file_name": "!'()*~-_.", "a": ""},
     "timestamp": "1798440000004", "nonce": "nonce_0000000000000005",
     "body": "x",
     "sha256": "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881",
     "canonical_query": "a=&file_name=%21%27%28%29%2A~-_.",
     "signature": "13234f4cd1dd0d1786a50498fdd67563f578a2aad670aae7128bfbe6073097e7"},
    {"name": "UTF-8 in names, values and body; upper case sorts before lower case",
     "method": "POST", "path": "/api/cim/uploads",
     "params": {"b": "\u0939\u0930\u093f\u0926\u094d\u0935\u093e\u0930", "B": "%&=+", "\uffee": "1", "\U0001f600": "2"},
     "timestamp": "1798440000005", "nonce": "nonce_0000000000000006",
     "body": "<a>\u0939\u0930\u093f\u0926\u094d\u0935\u093e\u0930</a>",
     "sha256": "f2414f128bb64168656c8bb72c154643413cbd92e0e3d68ccddb8c2310fe7261",
     "canonical_query": "B=%25%26%3D%2B&b=%E0%A4%B9%E0%A4%B0%E0%A4%BF%E0%A4%A6%E0%A5%8D%E0%A4%B5%E0%A4%BE%E0%A4%B0&%EF%BF%AE=1&%F0%9F%98%80=2",
     "signature": "76ea3a755db91685fe34ee16330208d3b781d218b7b50ac22f639954bbf47e63"},
]


class Problem(Exception):
    """An error with a message for the user and an exit code."""

    def __init__(self, message, code=2):
        super().__init__(message)
        self.code = code


# ---- Signing ----------------------------------------------------------------------------------------------------------

def canonical_query(params):
    """Sorted by name, everything except A-Z a-z 0-9 - . _ ~ percent-encoded. Also used as the query that is sent."""
    enc = lambda s: quote(str(s), safe="")  # noqa: E731
    return "&".join(enc(k) + "=" + enc(v) for k, v in sorted(params.items(), key=lambda kv: kv[0].encode("utf-8")))


def string_to_sign(method, path, params, timestamp, nonce, body_sha256):
    return "\n".join(["OMS1-HMAC-SHA256", method.upper(), path, canonical_query(params), str(timestamp), nonce, body_sha256])


def sign(secret, text):
    return hmac.new(secret.encode("utf-8"), text.encode("utf-8"), hashlib.sha256).hexdigest()


def signed_headers(cfg, method, path, params, body_sha256):
    timestamp, nonce = str(int(time.time() * 1000)), secrets.token_hex(16)
    return {
        "X-Key-Id": cfg["key_id"], "X-Timestamp": timestamp, "X-Nonce": nonce, "X-Content-SHA256": body_sha256,
        "X-Signature": sign(cfg["secret"], string_to_sign(method, path, params, timestamp, nonce, body_sha256)),
    }


# ---- Settings ---------------------------------------------------------------------------------------------------------

def load_settings(args):
    path = args.config or os.path.join(os.path.dirname(os.path.abspath(__file__)), "cim_upload.ini")
    ini = {}
    if os.path.isfile(path):
        parser = configparser.ConfigParser(interpolation=None)
        try:
            with open(path, encoding="utf-8-sig") as f:   # Notepad may put a BOM in front
                parser.read_file(f)
            ini = {k.upper(): v.strip() for k, v in parser["oms"].items()}
        except (configparser.Error, KeyError, UnicodeDecodeError):
            # the parser's own message can quote a line of the file, and that line may be the secret
            raise Problem("%s is not a valid settings file. It must start with a line [oms], then NAME = value lines." % path)
        if os.name == "posix" and os.stat(path).st_mode & 0o077:
            print("Warning: other users of this computer can read %s, and it holds the secret. Run: chmod 600 %s" % (path, path), file=sys.stderr)
    elif args.config:
        raise Problem("The settings file %s does not exist." % path)

    get = lambda name: (os.environ.get(name) or ini.get(name) or "").strip()  # noqa: E731
    missing = [n for n in ("OMS_URL", "CIM_KEY_ID", "CIM_SECRET") if not get(n)]
    if missing:
        raise Problem("Missing setting: %s. Set it as an environment variable or in %s." % (", ".join(missing), path))
    try:
        url = urlsplit(get("OMS_URL"))
        host, port = url.hostname, url.port
    except ValueError:
        host = None
    if not host or url.scheme not in ("https", "http") or url.path not in ("", "/") or url.query or url.username:
        raise Problem("OMS_URL must be only the address of the OMS, for example https://192.168.10.50:8443")
    if url.scheme == "http" and not args.allow_http:
        raise Problem("OMS_URL starts with http://, so nothing was sent. Over plain http anyone on the way can read the network file, the "
                      "key ID and the answers, and can change the answers you see (the secret itself is never sent). Use the https:// "
                      "address. Only for a test on a network you trust: add --allow-http.")
    ca = args.ca_file or get("CIM_CA_FILE")
    if ca and not args.ca_file and not os.environ.get("CIM_CA_FILE"):
        ca = os.path.join(os.path.dirname(os.path.abspath(path)), ca)
    return {"https": url.scheme == "https", "host": host, "port": port or (443 if url.scheme == "https" else 80),
            "key_id": get("CIM_KEY_ID"), "secret": get("CIM_SECRET"), "tls": tls_context(ca) if url.scheme == "https" else None}


def tls_context(ca_file):
    if not ca_file:
        return ssl.create_default_context()
    try:
        return ssl.create_default_context(cafile=ca_file)   # trusts only the certificates in this file
    except FileNotFoundError:
        raise Problem("The certificate file %s does not exist." % ca_file)
    except (ssl.SSLError, OSError) as e:
        raise Problem("%s cannot be used as a certificate file (a text file with -----BEGIN CERTIFICATE----- is needed): %s" % (ca_file, e))


# ---- Sending ----------------------------------------------------------------------------------------------------------

class LocalFile:
    """The file to send: hashed once, then streamed (also again on a retry), never loaded whole."""

    def __init__(self, path):
        try:
            self.f = open(path, "rb")
        except OSError as e:
            raise Problem("Cannot open %s: %s" % (path, e.strerror or e))
        self.path, digest, self.size = path, hashlib.sha256(), 0
        for chunk in iter(lambda: self.f.read(1 << 20), b""):
            digest.update(chunk)
            self.size += len(chunk)
        self.sha256 = digest.hexdigest()

    def chunks(self):
        self.f.seek(0)
        left = self.size
        while left:
            chunk = self.f.read(min(1 << 16, left))
            if not chunk:
                raise Problem("%s became shorter while it was being sent. Let the program that writes it finish, then try again." % self.path)
            left -= len(chunk)
            yield chunk


class Reply:
    def __init__(self, response):
        self.status = response.status
        self.headers = response.headers
        try:
            self.body = json.loads(response.read().decode("utf-8"))
        except ValueError:
            self.body = {}
        if not isinstance(self.body, dict):
            self.body = {}

    @property
    def error(self):
        return str(self.body.get("error") or "").strip()

    @property
    def retry_after(self):
        value = self.headers.get("Retry-After") or ""
        return int(value) if value.isdigit() else None


def send_once(cfg, method, path, params, upload):
    """One signed request. A retry must come through here again: every request needs its own time and nonce."""
    headers = signed_headers(cfg, method, path, params, upload.sha256 if upload else EMPTY_SHA256)
    headers.update({"Accept": "application/json", "User-Agent": "oms-cim-upload/" + VERSION, "Connection": "close"})
    if upload:
        headers.update({"Content-Type": "application/xml", "Content-Length": str(upload.size)})
    kind = http.client.HTTPSConnection if cfg["https"] else http.client.HTTPConnection
    conn = kind(cfg["host"], cfg["port"], timeout=TIMEOUT_S, **({"context": cfg["tls"]} if cfg["https"] else {}))
    target = path + ("?" + canonical_query(params) if params else "")
    try:
        try:
            conn.request(method, target, body=upload.chunks() if upload else None, headers=headers)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, ssl.SSLEOFError):
            pass   # the server may have answered (a refusal) before it read the whole file: look for that answer
        return Reply(conn.getresponse())
    finally:
        conn.close()


def call(cfg, method, path, params=None, upload=None):
    """Sends with retries. Returns (reply, reply_was_lost): reply_was_lost = an earlier try may have reached the OMS."""
    params, lost = params or {}, False
    if len(path) + len(canonical_query(params)) > MAX_REQUEST_LINE:
        raise Problem("The list of removals and replacements is too long for one request. Split it over several uploads, or send a full file.")
    for attempt in range(1, TRIES + 1):
        pause = 2 ** attempt
        try:
            reply = send_once(cfg, method, path, params, upload)
        except ssl.SSLCertVerificationError as e:
            raise Problem("The certificate of %s could not be verified, so nothing was sent (%s).\nThe OMS uses its own certificate authority: set "
                          "CIM_CA_FILE (or --ca-file) to the certificate file you got from the OMS team, and use exactly the address "
                          "they gave you. If it worked before, ask the OMS team whether the certificate was changed." % (cfg["host"], e.verify_message or e), 4)
        except ssl.SSLError as e:
            what, lost = "a secure connection failed: %s" % (e.reason or e), True
        except socket.gaierror:
            what = "the name %s was not found" % cfg["host"]
        except ConnectionRefusedError:
            what = "nothing answers at %s port %s" % (cfg["host"], cfg["port"])
        except (OSError, http.client.HTTPException) as e:
            what, lost = "the connection was lost: %s" % (e or type(e).__name__), True
        else:
            # 502 and 504 come from the web server in front when the OMS behind it restarts or does not answer in time
            if reply.status in (502, 504):
                what, lost = "the OMS behind the web server did not answer (HTTP %d)" % reply.status, True
            elif reply.status in (429, 503) and reply.retry_after is not None and reply.retry_after <= MAX_PAUSE_S:
                what, pause = reply.error or "the OMS is busy", max(1, reply.retry_after)
            elif reply.status == 503 and reply.retry_after is None and "not set up" not in reply.error:
                what = reply.error or "the OMS is not available"
            else:
                return reply, lost
        if attempt == TRIES:
            raise Problem("Gave up after %d tries: %s." % (TRIES, what.rstrip(".")) + (
                "\nThe last upload may still have arrived. Run \"list\" to see, or simply run the same upload again: a file that is still being handled is not taken twice."
                if upload and lost else "") + (
                "\nThe file is %.1f MB. The OMS normally accepts at most 30 MB and closes the connection on a larger one." % (upload.size / 1048576)
                if upload and lost and upload.size > 30 * 1048576 else ""), 4)
        print("%s. Trying again in %d s (%d of %d)." % (what[:1].upper() + what[1:].rstrip("."), pause, attempt + 1, TRIES), file=sys.stderr)
        time.sleep(pause)


ADVICE = {
    400: "Correct the command or the file, then send it again.",
    401: "Check CIM_KEY_ID and CIM_SECRET, and that this computer's clock is right. The OMS team can tell you whether the key was revoked or has expired.",
    404: "Check the ID. A key sees only its own uploads.",
    413: "The file is larger than the OMS accepts. Send one file per substation.",
    415: "This is not an OMS CIM upload address, or the script is too old.",
    429: "The message above says which limit was reached. Undecided uploads: ask the OMS team to approve or reject them. Stored files: do not send the same file repeatedly; ask the OMS team.",
    503: "Ask the OMS team.",
}


def refused(reply, secs=0):
    lines = ["The OMS refused the request (HTTP %d): %s" % (reply.status, reply.error or "no further details")]
    if 300 <= reply.status < 400:
        lines.append("OMS_URL is probably wrong: this address answers with a redirect to another one.")
    elif reply.status >= 500 and reply.status != 503:
        lines.append("This is a problem in the OMS, not in your file. Give the OMS team the request ID below.")
    elif reply.status in ADVICE and not (reply.status == 401 and "X-" in reply.error):   # a header problem explains itself
        lines.append(ADVICE[reply.status])
    if reply.status == 401:
        try:
            ahead = time.time() - email.utils.parsedate_to_datetime(reply.headers["Date"]).timestamp()
            if abs(ahead) > 240:
                lines.append("This computer's clock is about %d minutes %s the OMS. Set the clock (Windows: Settings > Time & language > Date & time > Sync now)." % (round(abs(ahead) / 60), "ahead of" if ahead > 0 else "behind"))
            elif secs > 240:
                lines.append("Sending took %d minutes, and a request is valid for 5 minutes. Use a faster connection." % round(secs / 60))
        except (TypeError, ValueError):
            pass
    if reply.body.get("requestId"):
        lines.append("Request ID: %s" % reply.body["requestId"])
    return Problem("\n".join(lines), 3)


# ---- Output -----------------------------------------------------------------------------------------------------------

def show(view, as_json=False):
    if as_json:
        print(json.dumps(view, indent=2))
        return
    line = lambda label, value: print("  %-14s %s" % (label, value)) if value not in (None, "", [], {}) else None  # noqa: E731
    print("%s: %s" % (str(view.get("status")).upper(), view.get("status_message")))
    line("id", view.get("id"))
    line("file", "%s (%s, %s, %s bytes)" % (view.get("file_name") or "-", view.get("region"), view.get("kind"), view.get("bytes")))
    line("substation", view.get("substation"))
    line("removals", ", ".join(view.get("removals") or []))
    line("replacements", ", ".join("%s -> %s" % kv for kv in (view.get("replacements") or {}).items()))
    for label in ("received_at", "checked_at", "decided_at", "applied_at"):
        line(label.replace("_at", ""), view.get(label))
    s = view.get("summary") or {}
    if s:
        line("compared", ", ".join("%s %s" % (s.get(k, 0), k) for k in ("added", "changed", "replaced", "removed", "unchanged")))
        if s.get("clears_values"):
            line("look at this", "%s item(s) would lose a value that exists today. Was a field left out of the file?" % s["clears_values"])
    for w in view.get("warnings") or []:
        line("warning", w if isinstance(w, str) else json.dumps(w))
    for b in view.get("blockers") or []:
        line("blocked by", b.get("message") if isinstance(b, dict) else b)


# ---- Commands ---------------------------------------------------------------------------------------------------------

def upload_params(args):
    remove, replace = args.remove or [], args.replace or []
    if (remove or replace) and args.kind != "delta":
        raise Problem("--remove and --replace need --kind delta. With --kind full, items that are not in the file are removed anyway.")
    if len(replace) % 2:
        raise Problem("--replace needs pairs: --replace OLD NEW [OLD NEW ...]")
    if len(remove) + len(replace) // 2 > MAX_IDS:
        raise Problem("At most %d removals and replacements in one upload. For more, send a full file." % MAX_IDS)
    for value in remove + replace + ([args.substation] if args.substation else []):
        if not MRID.fullmatch(value):
            raise Problem("%r is not a valid ID (letters, digits and _ . | : - only)." % value)
    pairs = list(zip(replace[::2], replace[1::2]))
    named = remove + replace
    if len(set(named)) != len(named):
        raise Problem("An ID is given twice in --remove / --replace.")
    name = re.sub(r"[^A-Za-z0-9_. ()-]", "_", os.path.basename(args.file))[-150:]
    params = {"region": args.region, "kind": args.kind, "file_name": name}
    if args.substation:
        params["substation"] = args.substation
    if remove:
        params["remove"] = ",".join(remove)
    if pairs:
        params["replace"] = ",".join("%s>%s" % p for p in pairs)
    return params


def cmd_upload(cfg, args):
    params = upload_params(args)
    f = LocalFile(args.file)
    if not f.size:
        raise Problem("%s is empty." % args.file)
    if f.size > args.max_mb * 1024 * 1024:
        raise Problem("%s is %.1f MB; the OMS accepts at most %g MB. Send one file per substation." % (args.file, f.size / 1048576, args.max_mb))
    f.f.seek(0)
    head = f.f.read(65536)
    if head[:2] in (b"\xff\xfe", b"\xfe\xff"):
        raise Problem("%s is saved as UTF-16. Export it as UTF-8." % args.file)
    if b"RDF" not in head:
        raise Problem("%s does not look like a CIM RDF/XML file (no rdf:RDF element at the start)." % args.file)
    print("Sending %s (%.1f MB) to %s ..." % (args.file, f.size / 1048576, cfg["host"]), file=sys.stderr)
    started = time.time()
    reply, lost = call(cfg, "POST", UPLOADS, params, f)
    known = reply.body.get("id")
    if reply.status == 409 and known and UPLOAD_ID.fullmatch(str(known)):
        if not lost:
            raise Problem("This file was already sent and is still being handled, so it was not taken again: %s\nUpload ID: %s\nSee it with: python %s status %s"
                          % (reply.error, known, os.path.basename(sys.argv[0]), known), 3)
        print("The OMS already has this file; only its answer was lost.", file=sys.stderr)
        view = get_view(cfg, known)
    elif reply.status == 202:
        view = reply.body
        if view.get("sha256") != f.sha256:
            raise Problem("The OMS confirmed a different file than the one sent (checksum %s, expected %s). Tell the OMS team." % (view.get("sha256"), f.sha256), 3)
    else:
        raise refused(reply, time.time() - started)
    if args.wait:
        view = wait_for_check(cfg, view, args)
    show(view, args.json)
    return 5 if view.get("status") in ENDED_BADLY else 0


def wait_for_check(cfg, view, args):
    print("Upload ID %s. Waiting for the check (Ctrl+C is safe, the upload goes on) ..." % view["id"], file=sys.stderr)
    end = time.time() + args.wait_minutes * 60
    while view.get("status") in WORKING:
        if time.time() > end:
            show(view, args.json)
            raise Problem("The check was not finished after %g minutes. The upload is safe; ask later with \"status\"." % args.wait_minutes, 6)
        time.sleep(3)
        view = get_view(cfg, view["id"])
    return view


def get_view(cfg, upload_id):
    reply, _ = call(cfg, "GET", "%s/%s" % (UPLOADS, upload_id))
    if reply.status != 200:
        raise refused(reply)
    return reply.body


def cmd_status(cfg, args):
    upload_id = args.id.strip().lower()
    if not UPLOAD_ID.fullmatch(upload_id):
        raise Problem("%r is not an upload ID. It looks like 6f1c2a34-5b67-4c89-9d01-23456789abcd." % args.id)
    view = get_view(cfg, upload_id)
    show(view, args.json)
    return 5 if view.get("status") in ENDED_BADLY else 0


def cmd_list(cfg, args):
    reply, _ = call(cfg, "GET", UPLOADS, {"limit": args.limit})
    if reply.status != 200:
        raise refused(reply)
    rows = reply.body.get("uploads") or []
    if args.json:
        print(json.dumps(rows, indent=2))
        return 0
    if not rows:
        print("No uploads yet.")
    for v in rows:
        print("%s  %s  %-16s  %-8s  %-5s  %s" % (v.get("id"), str(v.get("received_at"))[:19], v.get("status"), v.get("region"), v.get("kind"), v.get("file_name") or "-"))
    return 0


def cmd_selftest():
    bad = 0
    for v in VECTORS:
        text = string_to_sign(v["method"], v["path"], v["params"], v["timestamp"], v["nonce"], v["sha256"])
        ok = canonical_query(v["params"]) == v["canonical_query"] and v["sha256"] == hashlib.sha256(v["body"].encode("utf-8")).hexdigest() and sign(VECTOR_SECRET, text) == v["signature"]
        bad += not ok
        print("%-4s %s" % ("ok" if ok else "BAD", v["name"]))
    print("The signing code is %s (%d checked)." % ("correct" if not bad else "WRONG: do not use this copy", len(VECTORS)))
    return 1 if bad else 0


def main(argv=None):
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(errors="replace")   # a name the Windows console cannot show must not stop the script
    common = argparse.ArgumentParser(add_help=False, allow_abbrev=False)
    common.add_argument("--config", metavar="FILE", help="settings file (default: cim_upload.ini next to this script)")
    common.add_argument("--ca-file", metavar="FILE", help="certificate file of the OMS (or the setting CIM_CA_FILE)")
    common.add_argument("--allow-http", action="store_true", help="allow an http:// address: the file can be read on the way, tests only")
    common.add_argument("--json", action="store_true", help="print the answer as JSON, for other programs")

    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter, allow_abbrev=False)
    sub = parser.add_subparsers(dest="command", metavar="upload | status | list | selftest")
    sub.required = True
    up = sub.add_parser("upload", parents=[common], allow_abbrev=False, help="send a CIM XML file")
    up.add_argument("file")
    up.add_argument("--region", required=True, choices=["haridwar", "dehradun"])
    up.add_argument("--kind", required=True, choices=["full", "delta"],
                    help="full: the complete file of a substation, items missing from it are removed. delta: only the changed and new items")
    up.add_argument("--substation", metavar="ID", help="mRID of the substation, when the file itself cannot tell")
    up.add_argument("--remove", nargs="+", action="extend", metavar="ID", help="delta only: items to remove")
    up.add_argument("--replace", nargs="+", action="extend", metavar="ID", help="delta only: pairs OLD NEW; the new item must be in the file")
    up.add_argument("--wait", action="store_true", help="wait until the file was compared with the live network (approval comes later, by a person)")
    up.add_argument("--wait-minutes", type=float, default=30, metavar="N", help="how long --wait waits (default 30)")
    up.add_argument("--max-mb", type=float, default=30, metavar="N", help="size limit of the OMS (default 30)")
    st = sub.add_parser("status", parents=[common], allow_abbrev=False, help="show one upload")
    st.add_argument("id")
    ls = sub.add_parser("list", parents=[common], allow_abbrev=False, help="show your latest uploads")
    ls.add_argument("--limit", type=int, default=20, metavar="N")
    sub.add_parser("selftest", allow_abbrev=False, help="check the signing code; sends nothing")

    args = parser.parse_args(argv)
    try:
        if args.command == "selftest":
            return cmd_selftest()
        return {"upload": cmd_upload, "status": cmd_status, "list": cmd_list}[args.command](load_settings(args), args)
    except Problem as e:
        print(e, file=sys.stderr)
        return e.code
    except KeyboardInterrupt:
        print("Stopped.", file=sys.stderr)
        return 130


if __name__ == "__main__":
    sys.exit(main())
