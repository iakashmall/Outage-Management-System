# Handoff: deploy the newest `master` (28 Dec 2026)

For Aishanya and her Claude Code. Start here. This page gives the order; the commands are in the linked documents.

**Goal:** both app servers run the newest `master`, which includes the new CIM upload API (#111), and Komal can test that API.

| | |
|---|---|
| App server A / B | 192.168.10.30 / 122.184.90.67 |
| Database server | 192.168.10.20, shared by both |
| Main guide | `docs/DEPLOY_CIM_UPLOAD.md`: follow it from section 0 to 7 |
| Also needed if not done yet | `docs/SECURITY_FIXES_DEPLOY_2026_12_18.md` |
| Afterwards | Komal follows `docs/CIM_API_TEST_KOMAL.md` |
| Time | about 45 minutes, plus the security steps if they are still open |

## Rules for Claude

1. **Look first, change later.** Section 1 of the main guide is read-only. Show Aishanya the result before the first change.
2. **Ask Aishanya before each of these:** changing the database or Keycloak, restarting containers, a rollback.
3. **Stop and ask** if a check gives another result than the guide says. Do not work around it.
4. **Never** run `docker compose down -v`, `docker volume rm`, `docker system prune`, or restore a database backup on your own. Leave the HRMS containers alone.
5. **Never show a secret:** do not print `.env` or `backend/.env.deploy`. The encryption key goes from server to server as in section 3 of the main guide.
6. **Aishanya creates the API keys in their own terminal, not through Claude** (step 7), because the command prints the secret.
7. Report what you saw, and say plainly what you did not check.

## Steps in order

| # | Where | What | Guide | Done when |
|---|---|---|---|---|
| 1 | A, B, DB | See what runs now, and which earlier changes are not live yet | main, 1 | the list of what comes along is known |
| 2 | DB | `replicator` login removed and firewall checked, if still open | security, 0 | the count is `0` |
| 3 | DB, A, B | Backup, copy it to another machine, tag the running images on both servers | main, 2 | two dump files, three `pre-cim` images per server |
| 4 | A, B | `CIM_KEY_ENCRYPTION_KEY`, **the same value on both** | main, 3 | the two fingerprints are equal |
| 5 | A | Pull `master`, build, start, check | main, 4 and 5 | all checks of section 5 pass |
| 5b | A | Keycloak login protection, once, if still open | security, 3b | a second dry run says "already" |
| 6 | B | The same as step 5 | main, 4 and 5 | all checks pass on B too |
| 7 | A | Two API keys: one for Komal's test, one for the GIS team | below | both stored in the password manager |
| 8 | A, B | Certificate file `oms-ca.crt` with both certificates | main, 7 | `grep -c` prints `2` |
| 9 | - | Give Komal their package | below | Komal's `list` command works |
| 10 | phones | New crew app from `master`, if the security fixes went live now | security, 3c | live messages arrive on a phone |

There is no migration to run by hand for the CIM API: the new version creates its five tables when it starts. If step 1 shows that network
tables are missing or that `dehradun` has rows without a scope, do what section 1 of the main guide says **before** step 5.

The worker's memory limit goes from 1 GB to 2 GB. Nothing changes in the live network until somebody approves a file.

## Step 7: the keys

In Aishanya's own terminal on A, with the `dc` helper from section 0 of the main guide:
```bash
dc exec -T oms-backend node src/infra/cimKeys.js create --name "Komal test" --expires 2027-01-31
dc exec -T oms-backend node src/infra/cimKeys.js create --name "GIS team" --expires 2027-12-31
```
Each secret is shown once. Put it into the password manager at once, then `clear`. **Do not give the GIS team their key before Komal's test has passed.**

## Step 9: the package for Komal

- the address `https://<OMS_HOST>:8443`
- `oms-ca.crt`
- key ID and secret of "Komal test", through the password manager or personally, not by chat or e-mail
- a login with the role `system_admin` or `dms_operator`, to see *CIM approvals*
- `docs/CIM_API_TEST_KOMAL.md`, `docs/CIM_UPLOAD_API.md` and the folder `tools/cim-upload`
- Komal's computer must reach TCP 8443

When Komal is finished, switch the test key off:
```bash
dc exec -T oms-backend node src/infra/cimKeys.js list
dc exec -T oms-backend node src/infra/cimKeys.js revoke cim_...        # the key named "Komal test"
```

## If it goes wrong

Rollback is images only, no database restore: main guide, section 9. Trouble with the API: the table in section 11.

## Report back to Akash

- commit running on A and on B (`git log -1 --format=%h`)
- results of section 5 on both servers
- which earlier changes went live together with this one (#101 to #110)
- what was skipped, and why
- whether Komal has the package

## Not tested before this deploy

- Approving through the screen after a real Keycloak login (tested with a stand-in login)
- Two complete app servers behind the real load balancer
- The Postman collection in Postman itself
- The Hindi text, which needs a native reader

Komal's test covers the first and the third.
