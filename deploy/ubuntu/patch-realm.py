#!/usr/bin/env python3
"""Write infra/keycloak-realm.deploy.json: the shipped realm, with the oms-web login allowed to return to this server,
and the server login protection of infra/login-protection.json (brute-force lockout, password policy, no password
grants). The laptop dev realm (infra/keycloak-realm.json) keeps none of that. A Keycloak that already imported the
realm needs backend/scripts/setup-login-protection.mjs instead (the import only runs once).
Usage: patch-realm.py <host>"""
import json, sys
host = sys.argv[1]
src, dst = "infra/keycloak-realm.json", "infra/keycloak-realm.deploy.json"
realm = json.load(open(src, encoding="utf-8"))
protection = json.load(open("infra/login-protection.json", encoding="utf-8"))
realm.update(protection["realm"])
for c in realm["clients"]:
    if c["clientId"] in protection["noDirectGrantClients"]:
        c["directAccessGrantsEnabled"] = False
    if c["clientId"] == "oms-web":
        c["redirectUris"] = [f"https://{host}:8443/*", f"http://{host}:8080/*", "http://localhost:15173/*"]
        c["webOrigins"] = [f"https://{host}:8443", f"http://{host}:8080", "http://localhost:15173"]
# Authenticator code for every control-room role: a marker role inside each of them, checked by the OTP condition.
mfa = protection["controlRoomMfa"]
roles = realm.setdefault("roles", {}).setdefault("realm", [])
if not any(r["name"] == mfa["role"] for r in roles):
    roles.append({"name": mfa["role"], "description": "Login must give an authenticator code (control-room roles)",
                  "composite": False, "clientRole": False, "attributes": {}})
for r in roles:
    if r["name"] in mfa["roles"]:
        r["composite"] = True
        comp = r.setdefault("composites", {}).setdefault("realm", [])
        if mfa["role"] not in comp:
            comp.append(mfa["role"])
found = 0
for c in realm.get("authenticatorConfig", []):
    if c.get("config", {}).get("condUserRole") in (mfa["previousConditionRole"], mfa["role"]):
        c["config"]["condUserRole"] = mfa["role"]
        found += 1
if not found:
    sys.exit("patch-realm.py: no OTP role condition found in the realm; control-room MFA not set")
json.dump(realm, open(dst, "w", encoding="utf-8"), indent=2)
print(f"realm patched for {host} (with login protection)")
