#!/usr/bin/env python3
"""Checks a running CIM upload API from outside, in about a minute. Uses the settings of cim_upload.py (cim_upload.ini).

    python api_check.py                 [--config FILE] [--ca-file FILE] [--allow-http]

It sends wrong requests that must be refused, and test-files/1-good.xml, a made-up substation that must wait for approval.
It never approves anything, so the live network does not change. Afterwards REJECT "1-good.xml" in OMS > CIM approvals.
"""
import argparse
import hashlib
import http.client
import json
import os
import secrets
import sys
import time

import cim_upload as cim

HERE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "test-files")
fails = 0


def send(cfg, method, path, params=None, body=b"", headers=None, sent_params=None, sent_body=None, drop=False):
    """One signed call. sent_params and sent_body go out instead of what was signed; headers win over the signed ones."""
    signed = {} if drop else cim.signed_headers(cfg, method, path, params or {}, hashlib.sha256(body).hexdigest())
    if method == "POST":
        signed["Content-Type"] = "application/xml"
    signed.update(headers or {})
    query = cim.canonical_query(sent_params if sent_params is not None else params or {})
    if cfg["https"]:
        con = http.client.HTTPSConnection(cfg["host"], cfg["port"], timeout=60, context=cfg["tls"])
    else:
        con = http.client.HTTPConnection(cfg["host"], cfg["port"], timeout=60)
    try:
        try:
            con.request(method, path + ("?" + query if query else ""), body=(sent_body or body) if method == "POST" else None, headers=signed)
        except (BrokenPipeError, ConnectionError, cim.ssl.SSLError):
            pass   # the OMS closed early (a file that is too large); its answer may still be there
        reply = con.getresponse()
        text = reply.read().decode("utf-8", "replace")
    except (http.client.HTTPException, OSError) as e:
        return 0, {"error": "no answer: %s" % e}
    finally:
        con.close()
    try:
        return reply.status, json.loads(text)
    except ValueError:
        return reply.status, {"error": " ".join(text.split())[:100]}


def check(name, want, got, note=""):
    global fails
    status, body = got
    ok = status == want
    fails += not ok
    print("[%s] %-52s HTTP %s%s" % ("PASS" if ok else "FAIL", name, status, "" if ok else ", expected %s" % want))
    if body.get("error") or note:
        print("       %s" % (note or body["error"]))
    return ok


def wait(cfg, upload_id):
    for _ in range(60):
        status, body = send(cfg, "GET", cim.UPLOADS + "/" + upload_id)
        if status == 200 and body["status"] not in cim.WORKING:
            return body
        time.sleep(1)
    return {"status": "still waiting after a minute", "status_message": "is the worker running?"}


def result(name, want, view):
    global fails
    ok = view["status"] in want
    fails += not ok
    print("[%s] %-52s %s" % ("PASS" if ok else "FAIL", name, view["status"]))
    print("       %s" % view.get("status_message"))


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--config")
    parser.add_argument("--ca-file")
    parser.add_argument("--allow-http", action="store_true")
    try:
        cfg = cim.load_settings(parser.parse_args())
    except cim.Problem as e:
        print(e, file=sys.stderr)
        return 2
    up, good_params = cim.UPLOADS, {"region": "dehradun", "kind": "full", "file_name": "1-good.xml"}
    files = {n: open(os.path.join(HERE, n), "rb").read() for n in ("1-good.xml", "2-same-id-twice.xml", "3-not-cim.xml")}

    print("Login and signature")
    if not check("list my uploads", 200, send(cfg, "GET", up, {"limit": "5"})):
        print("\nThe right key does not work, so the other checks would say nothing. Check address, key, secret and clock.")
        return 1
    check("no signature headers", 401, send(cfg, "GET", up, drop=True))
    check("wrong secret", 401, send(dict(cfg, secret="wrong" * 9), "GET", up))
    check("unknown key", 401, send(dict(cfg, key_id="cim_000000000000"), "GET", up))
    check("parameter changed after signing", 401, send(cfg, "GET", up, {"limit": "5"}, sent_params={"limit": "50"}))
    old = str(int(time.time() * 1000) - 10 * 60 * 1000)
    nonce = secrets.token_hex(16)
    empty = hashlib.sha256(b"").hexdigest()
    check("request that is 10 minutes old", 401, send(cfg, "GET", up, headers={
        "X-Timestamp": old, "X-Nonce": nonce, "X-Signature": cim.sign(cfg["secret"], cim.string_to_sign("GET", up, {}, old, nonce, empty))}))
    copied = cim.signed_headers(cfg, "GET", up, {}, empty)
    check("a request, first time", 200, send(cfg, "GET", up, headers=copied))
    check("the same request copied and sent again", 401, send(cfg, "GET", up, headers=copied))
    check("upload that does not exist", 404, send(cfg, "GET", up + "/00000000-0000-4000-8000-000000000000"))

    print("\nWrong uploads")
    good = files["1-good.xml"]
    check("unknown region", 400, send(cfg, "POST", up, dict(good_params, region="delhi"), good))
    check("file changed after signing", 400, send(cfg, "POST", up, good_params, good, sent_body=good.replace(b"42.5", b"99.9")))
    check("not a CIM file", 400, send(cfg, "POST", up, good_params, files["3-not-cim.xml"]))
    check("wrong Content-Type", 415, send(cfg, "POST", up, good_params, good, headers={"Content-Type": "text/plain"}))
    check("file with a DOCTYPE", 400, send(cfg, "POST", up, good_params, good.replace(b"<rdf:RDF", b"<!DOCTYPE x><rdf:RDF", 1)))
    check("file of 31 MB", 413, send(cfg, "POST", up, good_params, b"x" * (31 * 1024 * 1024)))

    print("\nReal way of a file")
    twice = send(cfg, "POST", up, dict(good_params, file_name="2-same-id-twice.xml"), files["2-same-id-twice.xml"])
    if check("a faulty CIM file is received", 202, twice, note="upload ID %s" % twice[1].get("id")):
        result("... and refused with the reason", ("refused",), wait(cfg, twice[1]["id"]))
    first = send(cfg, "POST", up, good_params, good)
    if first[0] == 409:
        print("[STOP] 1-good.xml of an earlier run still waits for a decision (upload ID %s). Reject it in CIM approvals, then run again." % first[1].get("id"))
        return 1
    if check("a good CIM file is received", 202, first, note="upload ID %s" % first[1].get("id")):
        view = wait(cfg, first[1]["id"])
        result("... and waits for approval", ("pending_approval",), view)
        s = view.get("summary") or {}
        print("       added %s, changed %s, replaced %s, removed %s" % tuple(s.get(k) for k in ("added", "changed", "replaced", "removed")))
        check("the same file again while it waits", 409, send(cfg, "POST", up, good_params, good))
        print("\nNow REJECT 1-good.xml in OMS > CIM approvals, then: python cim_upload.py status %s" % first[1]["id"])
    print("\n%s" % ("All checks passed." if not fails else "%d check(s) FAILED." % fails))
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
