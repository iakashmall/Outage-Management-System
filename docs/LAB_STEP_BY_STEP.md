# Lab step-by-step: Akash, Adeeb, Aish (written for people doing this for the first time)

Companion to `docs/LAB_TESTS_RUNBOOK.md` (rules, gates, test list, pass marks) and `deploy/redundancy/README.md`.
Written 23 Nov 2026 and checked against `deploy/ubuntu/DEPLOY.md`, `docker-compose.deploy.yml`, `deploy/redundancy/*`.
**None of it has been run yet**, so the first run also tests these instructions. Anything marked *(unverified)* is a
guess to confirm. Keep this file out of git. Give it to every Claude Code session together with the runbook.

**Rules for Claude Code reading this:** follow only the part for the person you are helping. Explain each command in plain
language before running it. Ask before anything that stops, deletes, promotes, powers off, or changes network/firewall/switch settings.
Never read or print `.env*` files, passwords or keys. Never touch 122.184.90.67. Do not commit or push. Stop and report anything unexpected.

---
## Part 0. Words you need
| Word | Meaning |
|---|---|
| **Host** | the real Windows Server machine (FEP1 = .30, WIN-5T63EBJ0652 = .20) |
| **VM** | a pretend computer (Ubuntu Linux) running inside the host under Hyper-V. The OMS runs in the VMs |
| **Docker / container** | a way to run a program with everything it needs in a sealed box. The OMS is about 7 containers |
| **Volume** | where a container keeps data that must survive a restart (the database lives in the volume `oms_pgdata`). **Deleting a volume deletes the data** |
| **Primary / standby** | Server A (primary) takes the writes. Server B (standby) holds a live, read-only copy of A's database |
| **Replication** | Postgres sending every change from A to B within seconds |
| **VIP** | one shared IP address (192.168.10.50) that always points at the working server. Everyone uses the VIP |
| **keepalived** | the program that moves the VIP to the server whose OMS is healthy |
| **Promote** | turning B's read-only copy into the real database. A person does this on purpose |
| **RTO / RPO** | how long the service was down / how much recent data was lost |

Addresses used everywhere below (**ping them first; if anything answers, pick other free ones and replace everywhere**):

| What | Address |
|---|---|
| Host A (FEP1) | 192.168.10.30 |
| Host B (WIN-5T63EBJ0652) | 192.168.10.20 |
| VM A | 192.168.10.31 |
| VM B | 192.168.10.21 |
| VIP | 192.168.10.50 |
| Gateway / DNS | 192.168.10.1 / 8.8.8.8 (as in the server reports) |
| Linux user on both VMs | `omsadmin` (you choose the password and write it on paper, not in chat) |

---
## Part 1. Skills everyone needs

### 1.1 Open PowerShell as Administrator (on the Windows hosts)
Start menu, type `PowerShell`, right-click, **Run as administrator**. Commands starting with `Get-`, `Set-`, `New-` are PowerShell.

### 1.2 Log in to a VM from your laptop
On your laptop open PowerShell or Git Bash: `ssh omsadmin@192.168.10.31` (VM A) or `ssh omsadmin@192.168.10.21` (VM B).
The first time it asks "continue connecting?": type `yes`. Then type the VM password (nothing shows while typing: normal).
`exit` leaves it. Anything shown as a Bash command below runs **inside the VM** unless it says "on the laptop".

### 1.3 Copy a file to a VM (from your laptop)
`scp C:\path\file.tgz omsadmin@192.168.10.31:~/` copies to the VM's home folder.

### 1.4 Edit a file in the VM
`nano .env` opens an editor. Type or paste. **Ctrl+O** then **Enter** saves. **Ctrl+X** leaves. Arrow keys move.
To check a file without showing secrets: `ls -l .env` (shows it exists and its size). **Do not `cat` .env and do not paste it into a chat.**

### 1.5 Passwords and keys
Make strong ones inside the VM: `openssl rand -hex 16` prints a 32-character password (letters and digits only, safe in `.env`).
You need these, **identical on both servers**: `OMS_DB_PASSWORD`, `OMS_KC_ADMIN_PASSWORD`, `OMS_REPL_PASSWORD`, and one `ENCRYPTION_KEY` (`openssl rand -hex 32`).
Generate them **once on VM A**, write them on a paper in the shared folder of the team or a password manager, and type them into VM B by hand.

### 1.6 The log file
Aish owns `lab-log.md`; everyone sends Aish a line for each action: `HH:MM:SS who: what I did: what I saw`. Use the **server clock of VM A** as the official time
(`date +%T` inside the VM). Before a destructive step, say it out loud in the group and wait for "go".

### 1.7 Screenshots
Windows: `Win+Shift+S`. Name them `T1-01-break.png`, `T1-02-promote.png` (test number, order, what). Put them in a shared folder.

---
## Part 2. Plan and handoffs
| Day | Akash | Adeeb | Aish |
|---|---|---|---|
| 1 | Gates on FEP1 (G2, G3, G4, G10), updates, restart | Gates on .20 (G1, G3, G5, G7), find the dev-app owner | Gates G8, G9; make the shared folder, `lab-log.md`; prepare the laptop (Part 5) |
| 2 morning | Hyper-V, switch, VM A, Ubuntu, Docker | Hyper-V, switch, VM B, Ubuntu, Docker | Download Ubuntu ISO (to both hosts), probe scripts ready |
| 2 afternoon | OMS on VM A (A6-A12) | wait, then standby (B5-B9) | check VM A, VM B ping each other; check replication (Part 6) |
| 3 | T4, T7 | T2, T5 | probes, log, evidence |
| 4 | T1, T3 | T1, T8, failback | T9, probes, log |
| 5-6 | support | support | T6 soak, report |

**Handoff points (nobody continues until these are true):**
1. *VM A and VM B both reachable by SSH and can ping each other.*
2. *OMS works on A at `https://192.168.10.50:8443` (after keepalived).*
3. *Replication shows `streaming` (Aish confirms with screenshot).*
4. *Probes are running (Aish) and a backup was taken (Akash).* Only then does a test start.

---
## Part 3. Day 1: gates (read the runbook section 3 first)
Do each gate, write the result in the shared `lab-log.md`. Do not continue past a failed gate.

**Adeeb (host .20):**
1. G1: `Get-Process -Id 1784 | Select-Object Name, Path` then find the person who uses it. Ask: "May we stop it and may this machine be restarted
   (Hyper-V needs one restart)?" Get it in writing (message). Port check later: `netstat -ano | findstr ":4000 :8080"` must show nothing from that app once stopped.
2. G3: `slmgr /dli` then `slmgr /xpr`. Write the days left. Fewer than 30: stop and tell the group.
3. G5: `Get-CimInstance Win32_OperatingSystem | Select-Object FreePhysicalMemory, TotalVisibleMemorySize` (numbers are in KB). Free RAM must be at least
   VM RAM + 1 GB: for a 4 GB VM you need about 5 GB free (5,242,880 KB). If not: close what is not needed (do not stop other people's apps); if still not enough, tell the group: more RAM is the fix.
4. G7: `Get-PSDrive C, D` and look at free space (at least 120 GB free **on the drive you will put the VM on**, D: on this host).

**Akash (host FEP1):**
1. G2: `Get-Process -Id 4568 | Select-Object Name, Path`. Also `netstat -ano | findstr 61260`. Show the output to the manager/IT. Do not install the OMS until someone says it is normal.
2. G3: `slmgr /dli` and `slmgr /xpr`. 30+ days left.
3. G4: Settings > Windows Update > install everything > restart. Repeat until it says "up to date". Then **pause updates for 35 days** (Windows Update, Pause). Write the date.
4. G10: ask the manager for a written OK to power off FEP1 during test T3.

**Aish (both):**
1. G8: from your laptop: `ping 192.168.10.31`, `ping 192.168.10.21`, `ping 192.168.10.50`: all three must say "Request timed out / unreachable". Any reply: pick another free address.
2. G9: on each host `w32tm /resync` then `Get-Date -Format "HH:mm:ss.fff"` at the same moment; within 1 second.
3. Create `lab-log.md` and the shared folder for screenshots.

---
## Part 4. Day 2 morning: Hyper-V and the VM (Akash on FEP1, Adeeb on .20, same steps)
Do this **at the keyboard (or console)**, not over Remote Desktop or AnyDesk: the network drops for a few seconds when the switch is created. On .20 this will cut anyone connected over AnyDesk or RDP: warn them.

1. **Check Hyper-V can run:** `systeminfo | findstr /C:"Virtualization Enabled"` must say `Yes`. If `No`, restart into the BIOS and enable Intel VT-x. Ask for help.
2. **Install Hyper-V and restart** (saves your work first): 
   ```powershell
   Install-WindowsFeature -Name Hyper-V -IncludeManagementTools -Restart
   ```
   After the restart open PowerShell as Administrator again.
   *(Host .20 already shows "HypervisorPresent True" and has Docker/WSL. Do not touch its Docker or WSL. If the install fails there, stop and tell the group.)*
3. **Make the external virtual switch** (it lets the VM have its own IP on the office network):
   ```powershell
   Get-NetAdapter                      # note the Name of the connected adapter (Status Up), e.g. "Ethernet 3"
   Get-VMSwitch                        # on .20: if an EXTERNAL switch already exists, reuse its name instead of creating a new one
   New-VMSwitch -Name "LAN" -NetAdapterName "<the adapter name>" -AllowManagementOS $true
   ```
   Check: `Get-VMSwitch` lists `LAN` as `External`, and the host still pings 192.168.10.1.
4. **Ubuntu ISO:** Aish downloads *Ubuntu Server 24.04 LTS* (ubuntu.com/download/server) and copies it to `C:\ISO\` on FEP1 and `D:\ISO\` on .20.
5. **Create the VM** (change `C:` to `D:` and `oms-vm-a` to `oms-vm-b` on host .20; VM RAM `4GB` if RAM is tight, `10GB` only if RAM was added):
   ```powershell
   $n = "oms-vm-a"; $root = "C:\VMs"
   New-VM -Name $n -Generation 2 -MemoryStartupBytes 4GB -Path $root -NewVHDPath "$root\$n\disk.vhdx" -NewVHDSizeBytes 100GB -SwitchName "LAN"
   Set-VMMemory -VMName $n -DynamicMemoryEnabled $false
   Set-VMProcessor -VMName $n -Count 4
   Set-VMFirmware -VMName $n -EnableSecureBoot On -SecureBootTemplate MicrosoftUEFICertificateAuthority
   Add-VMDvdDrive -VMName $n -Path "C:\ISO\ubuntu-24.04-live-server-amd64.iso"   # use the real file name
   Set-VMFirmware -VMName $n -FirstBootDevice (Get-VMDvdDrive -VMName $n)
   Set-VM -Name $n -AutomaticStartAction Nothing -AutomaticStopAction ShutDown
   Start-VM $n
   vmconnect.exe localhost $n
   ```
   Check: a window opens and the Ubuntu installer starts. If it says "Secure boot failed", the template line did not apply: run it again with the VM stopped.
6. **Ubuntu installer (in that window; keys: arrows, Enter, Tab):**
   1. Language English, keyboard default, "Ubuntu Server (not minimized)".
   2. **Network:** select the Ethernet line > Edit IPv4 > **Manual**: Subnet `192.168.10.0/24`, Address `192.168.10.31` (A) or `192.168.10.21` (B), Gateway `192.168.10.1`, Name servers `8.8.8.8`. Save.
   3. Proxy blank. Mirror default. Storage: use the whole disk, defaults.
   4. Profile: your name; server name `oms-a` (or `oms-b`); username `omsadmin`; a password you will keep on paper.
   5. **Tick "Install OpenSSH server".** Do not tick extra snaps.
   6. Wait for "Reboot now", press Enter. If it asks to remove the install medium press Enter again.
   Check: the VM shows a login prompt. From your laptop `ping 192.168.10.31` answers and `ssh omsadmin@192.168.10.31` works.
7. **Inside the VM (ssh in) prepare Linux:**
   ```bash
   sudo apt update && sudo apt -y upgrade
   sudo apt -y install curl git python3 keepalived openssl
   curl -fsSL https://get.docker.com | sudo sh
   sudo usermod -aG docker $USER
   exit
   ```
   Log in again (`ssh ...`), then check:
   ```bash
   docker run --rm hello-world           # says "Hello from Docker!"
   docker compose version                # prints a version
   timedatectl                           # "System clock synchronized: yes"; the time zone should be the same on A and B
   ip -br addr                           # note the network interface name (e.g. eth0) for keepalived later
   ```
8. **On the host:** confirm the VM will not start by itself: `Get-VM oms-vm-a | Select Name, AutomaticStartAction` shows `Nothing`.
9. **Ping between VMs:** from VM A `ping -c 3 192.168.10.21`; from VM B `ping -c 3 192.168.10.31`. Handoff 1 done.

---
## Part 5. Prepare the code (Aish on her laptop, Day 1 or 2)
Both servers must run the **same version**. Use `master` (this is what will go to production).
```bash
# Git Bash on the laptop, in the OMS project folder
git switch master && git pull
git rev-parse --short HEAD                       # write this commit id in lab-log.md; it must be the same for A and B
git ls-files > /tmp/oms-files.txt                # the tracked files
find deploy/redundancy -type f >> /tmp/oms-files.txt     # these files are not committed yet, so add them
tar -czf oms-lab.tgz -T /tmp/oms-files.txt
ls -l oms-lab.tgz
```
Copy it to both VMs, then unpack:
```bash
scp oms-lab.tgz omsadmin@192.168.10.31:~/        # on the laptop (repeat with 192.168.10.21)
# on each VM:
mkdir -p ~/OMS-deploy && tar -xzf ~/oms-lab.tgz -C ~/OMS-deploy && cd ~/OMS-deploy && ls
```
Check: `ls` shows `docker-compose.deploy.yml`, `deploy`, `backend`, `frontend`, `infra`.
Do the next parts **from `~/OMS-deploy`** on each VM.

---
## Part 6. Day 2 afternoon: put the OMS on Server A (Akash, on VM A)
### A6. Make the settings
```bash
cd ~/OMS-deploy
mkdir -p deploy/map-tunnel/keys                      # the compose file expects this folder
openssl rand -hex 16                                 # run 3 times: DB password, Keycloak admin password, replication password. Write them down.
openssl rand -hex 32                                 # the ENCRYPTION_KEY. Write it down.
nano .env
```
Type these lines (replace the three `<...>` yourself; no spaces around `=`):
```
OMS_DB_PASSWORD=<password 1>
OMS_KC_ADMIN_PASSWORD=<password 2>
OMS_REPL_PASSWORD=<password 3>
OMS_HOST=192.168.10.50
OMS_SELF_IP=192.168.10.31
OMS_PEER_IP=192.168.10.21
COMPOSE_FILE=docker-compose.deploy.yml:deploy/redundancy/docker-compose.primary.yml
```
Save. Then `chmod 600 .env`. Then the encryption key file:
```bash
nano backend/.env.deploy        # one line: ENCRYPTION_KEY=<the 64-character key>
chmod 600 backend/.env.deploy
python3 deploy/ubuntu/patch-realm.py 192.168.10.50      # makes infra/keycloak-realm.deploy.json (prints "realm patched for ...")
```
Check: `ls -l .env backend/.env.deploy infra/keycloak-realm.deploy.json` shows all three. **Never run `docker compose` before `.env` has the `COMPOSE_FILE` line.**

### A7. Start the OMS (first build takes 5-15 minutes)
```bash
docker compose up -d --build
docker compose ps
```
Check: every service says `Up` (postgres `healthy`). Keycloak needs about a minute. If a service keeps restarting: `docker compose logs --tail 50 <service>` and tell the group.
Wait for login server: `until curl -fs http://127.0.0.1:18080/realms/oms-upcl >/dev/null; do sleep 5; done; echo ready`.

### A8. Load the demo data
```bash
docker compose run --rm -e PG_STATEMENT_TIMEOUT_MS= oms-backend node src/infra/seed.js
docker compose logs oms-backend oms-worker | grep '\[schema\]'      # a "[schema] migrated" line from one, "is current" from the other
docker compose exec postgres psql -U oms -d oms -tAc "SELECT data_type FROM information_schema.columns WHERE table_name='complaints' AND column_name='phone'"   # bytea
```
Optional but recommended (the map graph and trace features): `bash deploy/ubuntu/load-topology.sh` (dry-run: read the output, expected counts are in `deploy/ubuntu/DEPLOY.md`), then `bash deploy/ubuntu/load-topology.sh --write`, then `docker compose restart oms-backend`.

### A9. Give the VIP to A (keepalived on VM A)
```bash
sudo install -o root -g root -m 755 deploy/redundancy/keepalived/check_oms.sh /etc/keepalived/check_oms.sh
sudo cp deploy/redundancy/keepalived/keepalived.conf.template /etc/keepalived/keepalived.conf
sudo nano /etc/keepalived/keepalived.conf
```
Replace every `<...>`; the finished A file has: `router_id OMS_A`, `interface eth0` (use the name from `ip -br addr`), `priority 150`,
`unicast_src_ip 192.168.10.31`, `unicast_peer { 192.168.10.21 }`, `auth_pass` = a made-up 8-character word (**the same on B**),
`virtual_ipaddress { 192.168.10.50/24 dev eth0 }`. Keep `virtual_router_id 51` unless IT says it is used.
```bash
sudo systemctl enable --now keepalived
sleep 10; ip -br addr             # the VIP 192.168.10.50 is listed on the interface
sudo systemctl status keepalived --no-pager | head -15
```
Check: from your laptop `curl -k https://192.168.10.50:8443` answers, and `curl http://192.168.10.50:4000/api/health/ready` answers.

### A10. Check the app in a browser (use the VIP only)
Open `https://192.168.10.50:8443` (certificate warning: Advanced > Proceed). Log in with a demo user from `infra/keycloak-realm.json` (e.g. `test.operator`:
open the file in an editor on your laptop and read its users/passwords). Open the dashboard and the map; create one incident. Screenshot.

### A11. Prepare the replication (on VM A)
```bash
bash deploy/redundancy/setup-primary.sh
```
Each step prints `ok`/`added`, and it ends with `Done.` If it prints `NO:` or an error, stop and tell the group (do not edit Postgres by hand).

### A12. Copy the files B needs (from VM A)
```bash
docker run --rm -v oms_caddydata:/d -v "$PWD":/b alpine tar czf /b/caddydata.tgz -C /d .      # saves the HTTPS certificate
ls -l caddydata.tgz
```
Then **from VM B** (Adeeb, next part) you will `scp` these two files from VM A: `~/OMS-deploy/caddydata.tgz` and `~/OMS-deploy/backend/.env.deploy`.

---
## Part 7. Day 2 afternoon: put the standby on Server B (Adeeb, on VM B)
Wait until Akash says "A12 done".
### B5. Settings (the same passwords and key as A, typed by hand)
```bash
cd ~/OMS-deploy && mkdir -p deploy/map-tunnel/keys
nano .env
```
```
OMS_DB_PASSWORD=<same as A>
OMS_KC_ADMIN_PASSWORD=<same as A>
OMS_REPL_PASSWORD=<same as A>
OMS_HOST=192.168.10.50
OMS_SELF_IP=192.168.10.21
OMS_PEER_IP=192.168.10.31
COMPOSE_FILE=docker-compose.deploy.yml:deploy/redundancy/docker-compose.standby.yml
```
(no `COMPOSE_PROFILES` line on the standby.) Then:
```bash
chmod 600 .env
scp omsadmin@192.168.10.31:~/OMS-deploy/backend/.env.deploy backend/.env.deploy     # the same ENCRYPTION_KEY
chmod 600 backend/.env.deploy
python3 deploy/ubuntu/patch-realm.py 192.168.10.50                                   # same VIP, so identical to A
scp omsadmin@192.168.10.31:~/OMS-deploy/caddydata.tgz .
docker volume create oms_caddydata
docker run --rm -v oms_caddydata:/d -v "$PWD":/b alpine tar xzf /b/caddydata.tgz -C /d
```
### B6. Build the app images now (so a failover does not wait for a build)
```bash
docker compose --profile app build
docker compose --profile app pull --ignore-buildable
```
### B7. Start only Postgres (it copies A: a few minutes)
```bash
docker compose up -d postgres
docker compose logs -f postgres        # wait for "clone complete" then "started streaming WAL" (Ctrl+C leaves the log; it keeps running)
docker compose ps                      # only postgres is Up: that is correct
```
If it says `REFUSING TO START`, the volume already had data: stop and tell the group (do not delete anything).
If the clone cannot connect: check `ping 192.168.10.31`, that Akash ran A11, and that `OMS_REPL_PASSWORD` is identical.

### B8. keepalived on VM B
Same as A9 but `router_id OMS_B`, `priority 100`, `unicast_src_ip 192.168.10.21`, `unicast_peer { 192.168.10.31 }`, **same `auth_pass`**, same VIP lines.
```bash
sudo install -o root -g root -m 755 deploy/redundancy/keepalived/check_oms.sh /etc/keepalived/check_oms.sh
sudo cp deploy/redundancy/keepalived/keepalived.conf.template /etc/keepalived/keepalived.conf
sudo nano /etc/keepalived/keepalived.conf
sudo systemctl enable --now keepalived
sleep 10; ip -br addr             # the VIP must NOT be listed on B (its app is not running: correct)
```
### B9. Prove the copy is live (with Aish)
On VM A:
```bash
docker compose exec postgres psql -U oms -d oms -c "SELECT client_addr, state, replay_lag FROM pg_stat_replication"
```
Check: one row, `192.168.10.21`, `state = streaming`. Then create a new incident at `https://192.168.10.50:8443` and on VM B:
```bash
docker compose exec postgres psql -U oms -d oms -c "SELECT id, opened_at FROM incidents ORDER BY opened_at DESC LIMIT 3"
docker compose exec postgres psql -U oms -d oms -tAc "SELECT pg_is_in_recovery()"       # t = it is a read-only copy: correct
```
The new incident is there within seconds. **Screenshot both** (Aish). Handoffs 2 and 3 done.

---
## Part 8. Aish: probes and the lab load (before every test)
### 8.1 Health probe (RTO), on your laptop in Git Bash, in the project folder
```bash
bash deploy/redundancy/probe-health.sh 192.168.10.50 | tee probe-health-<test>.log
```
It prints `UP`; later `DOWN (was UP for n s)` and `UP (was DOWN for n s)`: the second number is the downtime. Leave it running. Ctrl+C to stop.
### 8.2 Data-loss probe (RPO), on **VM B**, in `~/OMS-deploy`
```bash
bash deploy/redundancy/probe-writer.sh | tee probe-writer-<test>.log
```
It prints a `run id` and then `OK 1`, `OK 2`... every second. Write down the run id. It needs A running and A11 done (it logs in to A's Postgres from B).
### 8.3 Backup before every test (Akash, on VM A)
```bash
bash deploy/ubuntu/backup-db.sh
ls -lh ~/oms-backups
scp ~/oms-backups/oms_*.dump <your laptop user>@<laptop ip>:...      # or copy it with WinSCP; a backup only on A is lost with A
```
### 8.4 The lab load sender (Akash with Claude Code, Day 2 evening)
Paste this to Claude Code: *"Write backend/scripts/loadtest/lab-load.mjs (not committed). It sends N SCADA fault events a second (default 5) to
POST http://192.168.10.50:4000/api/scada/fault and 1 complaint a second, with unique ids, using a Bearer token for a Keycloak test user with role `scada_operator`
(look in infra/keycloak-realm.json for users and roles; get the token from http://192.168.10.50:18080/realms/oms-upcl/protocol/openid-connect/token; if direct grants are
not allowed tell me). Retry only on 429 and 5xx, at most 60 s per request. Append every acknowledged request (id, time, status) to ledger.csv. Print a line every 10 s. Never print the token or password; read them from environment variables I type in."*
Run it from the laptop: `node backend/scripts/loadtest/lab-load.mjs --rate 5`.

---
## Part 9. Tests (each person's exact actions). Before **every** test
1. Probes running (8.1, 8.2). 2. Backup taken (8.3). 3. `lab-load.mjs` running (8.4) unless the test says otherwise. 4. Aish says "go" and starts timing.
Everyone writes the time in the log for each action. After each test: save logs and screenshots with the test id.

### T2. Backup and restore (Day 3, Adeeb with Akash)
1. Akash: `time bash deploy/ubuntu/backup-db.sh` on VM A; write the time and `ls -lh ~/oms-backups`.
2. Adeeb: make a **new scratch database** (not the live one) on VM A and restore into it:
   ```bash
   PG=$(docker compose ps -q postgres)
   docker exec -i "$PG" psql -U oms -d postgres -c 'CREATE DATABASE oms_restore_test'
   docker exec -i "$PG" psql -U oms -d oms_restore_test -c 'CREATE EXTENSION IF NOT EXISTS timescaledb' -c 'SELECT timescaledb_pre_restore()'
   time docker exec -i "$PG" pg_restore -U oms -d oms_restore_test --no-owner < ~/oms-backups/oms_<date>.dump
   docker exec -i "$PG" psql -U oms -d oms_restore_test -c 'SELECT timescaledb_post_restore()'
   ```
3. Compare counts: `docker exec -i "$PG" psql -U oms -d oms -tAc "SELECT count(*) FROM incidents"` and the same with `-d oms_restore_test`. Same for `complaints`.
4. Clean up: `docker exec -i "$PG" psql -U oms -d postgres -c 'DROP DATABASE oms_restore_test'` (this drops only the scratch database; check the name twice).
**Pass:** counts equal. Record: backup time, restore time, dump size.

### T5. Sharing requests between two APIs (Day 3, Adeeb builds, Aish checks)
Ask Claude Code to create, **as new untracked files**, `docker-compose.lab-lb.yml` (a second backend container `oms-backend-2`, same image and env as `oms-backend`, no published port 4000) and
`Caddyfile.lab` (reverse proxy on port 8081 with two upstreams, `health_uri /api/health/ready`, `lb_policy round_robin`, a response header showing which upstream answered; cookie-sticky for `/socket.io/*`). Show the files to the group before use.
Run them beside the normal stack (`docker compose -f docker-compose.deploy.yml -f docker-compose.lab-lb.yml up -d` plus a separate Caddy container on 8081: never edit `Caddyfile`).
1. Aish: from the laptop send 20 requests to `http://192.168.10.31:8081/api/health` and count the answering upstream: about 10 and 10. Screenshot.
2. Adeeb: `docker stop oms-oms-backend-2` (check the exact name with `docker ps`). Aish: repeat: all 20 from the first. Then `docker start` it: they split again within 10 s.
3. Remove the lab files from the run when finished (`down` only the lab containers by name).
**Pass:** the three results. Only do this if RAM allows (the second backend needs about 768 MB).

### T4. Crash an API and a worker during load (Day 3, Akash)
1. Start the load (8.4). Aish writes the time.
2. Akash crashes the backend on purpose (a `docker stop` would count as intended and it would stay down):
   ```bash
   docker compose ps -q oms-backend
   sudo kill -9 $(docker inspect -f '{{.State.Pid}}' $(docker compose ps -q oms-backend))
   ```
   Docker restarts it. Aish reads the downtime in the health probe. Wait until `docker compose ps` shows it Up and healthy.
3. Crash the worker the same way with `oms-worker`. Watch the queue: `docker compose exec postgres psql -U oms -d oms -tAc "SELECT count(*) FROM intake_queue"` grows then returns to 0.
4. Stop the load, wait until the queue is 0, and audit (Akash):
   ```bash
   docker compose exec postgres psql -U oms -d oms -tAc "SELECT count(*), count(DISTINCT qid) FROM complaints"        # two equal numbers
   docker compose exec postgres psql -U oms -d oms -tAc "SELECT count(*) FROM intake_queue"                           # 0
   docker compose exec postgres psql -U oms -d oms -tAc "SELECT count(*) FROM intake_dead_letter"                      # 0
   ```
   Also compare the number of lines in `ledger.csv` with the alarms received (Claude Code can write the query; table `alarms`).
**Pass:** services return by themselves; nothing lost, nothing doubled. (If a table or column name differs, ask Claude Code to adjust the query.)

### T7. Upgrade and rollback (Day 3, Akash with Adeeb)
Read `deploy/ubuntu/DEPLOY.md` section "First start of this version": it has the exact backup, image tagging and rollback commands. Rehearse them:
1. Backup (8.3). Tag the current images as the doc says (`docker tag oms-oms-backend:latest oms-oms-backend:pre-update`, same for `oms-oms-web`).
2. Deploy the newer version: put the other commit's files in a **new** folder `~/OMS-deploy-new`, copy `.env` and `backend/.env.deploy`, and `docker compose up -d --build` there (same project name `oms`). Aish times the health probe's `DOWN`.
3. Check `docker compose logs oms-backend oms-worker | grep '\[schema\]'`.
4. Roll back exactly as the doc's step 4 says (restore the dump, retag the images, start the previous folder). Time it. Check the app works.
**Pass:** downtime and rollback time written down; no lines missing from `ledger.csv` except those the doc says are lost by restoring the backup.

### T1. Failover (Day 4, **everyone**; Akash breaks, Adeeb promotes, Aish times)
1. Aish: probes running; load running (8.4); records "T1 start".
2. Akash (VM A): `docker compose stop postgres`. Aish writes the time (this is the break time).
3. Adeeb (VM B): confirm A really is down:
   ```bash
   ping -c 3 192.168.10.31
   curl -m 3 http://192.168.10.31:4000/api/health/ready        # fails (Postgres is stopped)
   docker compose exec postgres psql -U oms -d oms -tAc "SELECT pg_is_in_recovery()"        # still t
   ```
   Wait 30 seconds and check again. For this test A's VM is still on, so Akash confirms `docker compose ps` on A shows Postgres stopped.
   **Whole team says "go" before step 4.** Never promote while A's Postgres might still take writes.
4. Aish: Ctrl+C `probe-writer`; write the **last OK number**.
5. Adeeb: promote B:
   ```bash
   docker compose exec postgres psql -U oms -d oms -c "SELECT pg_promote()"
   docker compose exec postgres psql -U oms -d oms -tAc "SELECT pg_is_in_recovery()"        # must say f
   docker compose --profile app up -d
   ```
6. Everyone: wait until keepalived moves the VIP: on VM B `ip -br addr` lists 192.168.10.50, and probe-health prints `UP (was DOWN for n s)`. Aish writes the time.
7. Aish measures: **RTO** = break time to the first `UP`. **RPO**: on B `docker compose exec postgres psql -U oms -d oms -tAc "SELECT max(seq) FROM redundancy_probe WHERE run = '<run id>'"`; lost seconds = last OK number minus that. Screenshot all.
8. Adeeb: make the app start by itself on B from now on: add `COMPOSE_PROFILES=app` to B's `.env`.
9. Akash: on VM A **stop its OMS completely**: `docker compose down` (**never `-v`**) so nobody can write to the old data. Keep the load sender pointed at the VIP.
10. Do T8 now, then failback.
**Pass:** RTO <= 15 minutes, RPO <= 1 hour; report the real numbers and the count of acknowledged requests missing from the ledger.

### T8. Checks after a failover (Adeeb and Aish, right after T1/T3)
Through `https://192.168.10.50:8443`: login works (note whether you had to log in again); yesterday's incidents are there; create a new incident; open a complaint and check the phone number shows
(the same `ENCRYPTION_KEY`); no certificate warning beyond the normal self-signed one; the crew app/API at `http://192.168.10.50:4000/api/health` answers; the map loads (OpenStreetMap fallback is expected).
Tick each in the log with a screenshot.

### Failback (after T1 and after T3): rebuild A as a copy of B (Akash and Adeeb, `deploy/redundancy/README.md` Part 3)
1. Adeeb (VM B, now primary): `bash deploy/redundancy/setup-primary.sh` (allows A's IP, makes the slot). It must end `Done.`
2. Akash (VM A): keep a backup of A's old data, then remove only A's **old database volume**, and set A's `.env` `COMPOSE_FILE` line to the **standby** file (and remove any `COMPOSE_PROFILES`):
   ```bash
   docker compose down                              # stops A's OMS (no -v)
   docker compose up -d postgres && bash deploy/ubuntu/backup-db.sh && docker compose stop postgres    # backup of the OLD data
   docker compose rm -f postgres
   docker volume rm oms_pgdata                      # ONLY after the backup above worked: A's OLD database
   nano .env                                        # COMPOSE_FILE=docker-compose.deploy.yml:deploy/redundancy/docker-compose.standby.yml
   docker compose up -d postgres && docker compose logs -f postgres      # "clone complete", then streaming
   ```
3. Adeeb (VM B): check `pg_stat_replication` shows A's IP `streaming`. Now B is primary, A is standby (this is a valid state; the VIP stays on B).
4. To go back to A as primary later, do the planned switch in README Part 3 step 3. Time how long failback took.

### T3. Power cut (Day 4; only with G10 approval; Akash and a second person at the machine)
**Never cut host .20.**
- **T3a (failover):** with probes and load running, **pull the power cable of host FEP1 (.30)** (or hold its power button). Aish notes the time. Then do T1 steps 3-10 and T8 (A is really off: confirm with ping). Then failback. Before failback switch FEP1 on, start VM A in Hyper-V Manager (right-click Start) and **immediately** run `docker compose down` on VM A (Docker restarts the old OMS by itself and it must not take writes).
- **T3b (A comes back, no failover):** after A is a healthy primary again (so complete one failback and switch back to A as primary, or repeat on a fresh pair), cut FEP1's power and **do not promote**. After 3 minutes switch it on, start VM A manually, and measure from "VM started" until `https://192.168.10.50:8443` works and the health probe says `UP`, with no one touching containers.
  Check Postgres recovered (`docker compose logs postgres | grep -i "recovery"`) and the audit in T4 step 4 passes.
**Pass:** T3a as T1; T3b: it comes back by itself, no loss beyond the last seconds. Write the recovery time.

### T9. Network cut between the servers (Day 4, Aish; A is primary)
A must be the primary with B streaming (after the failbacks). **Rule: nobody promotes B during this test.**
1. On host FEP1 (PowerShell admin): `Disconnect-VMNetworkAdapter -VMName oms-vm-a`. Aish writes the time.
2. Adeeb (VM B): `docker compose exec postgres psql -U oms -d oms -tAc "SELECT pg_is_in_recovery()"` stays `t`. Do **not** promote.
3. After 60 seconds: `Connect-VMNetworkAdapter -VMName oms-vm-a`. Wait 1 minute.
4. Check: on A `SELECT client_addr, state, replay_lag FROM pg_stat_replication` shows B `streaming` again; compare the newest incident on both. Look at what the health probe showed.
**Pass:** replication recovers by itself; no second primary. Write the rule for the manager: who may promote, and how to confirm the old primary is really off.

---
## Part 10. T6 soak (Days 5-6, Aish): 24 to 48 hours, low load
With A primary and B streaming and the load at 5 events/s:
1. Every hour (set a phone alarm) on each VM, copy the output into `soak-log.md`:
   ```bash
   date; docker stats --no-stream; df -h /; free -m
   docker ps --format '{{.Names}} {{.Status}}'                       # any "Restarting" or low uptime = a restart happened
   docker compose exec postgres psql -U oms -d oms -tAc "SELECT pg_size_pretty(pg_database_size('oms')), (SELECT count(*) FROM intake_queue)"
   ```
   On A also `SELECT client_addr, state, replay_lag FROM pg_stat_replication`.
2. Look for: memory that only grows, disk or log growth, containers restarting, queue depth not near 0, replay lag growing.
**Pass:** memory flat, no unexplained restarts, queue near 0, disk growth explained.

---
## Part 11. The report (Aish writes, all review)
One table, one row per test (T1-T9): what we broke; times; measured RTO / RPO / downtime; pass or fail; evidence file names.
Then: what was manual and what a real setup would automate (promotion, failback); the "Known limits" from `deploy/redundancy/README.md`;
the commit id; the VM sizes and reduced memory limits; and this sentence: *"These servers have about 8 GB RAM; this test proves behaviour, not capacity.
Capacity (3,000 events/s) needs a separate test on production-class hardware."*

---
## Part 12. When something goes wrong
| What you see | Likely reason | What to do |
|---|---|---|
| `docker compose` says "set OMS_DB_PASSWORD" | `.env` missing or you are in the wrong folder | `cd ~/OMS-deploy`, check `ls -l .env` |
| Standby says `REFUSING TO START` | the volume already has data | stop; tell the group; never delete a volume to "fix" it |
| Standby cannot clone | A11 not done, wrong replication password, A unreachable | `ping`, rerun `setup-primary.sh` on A (safe to repeat), compare passwords |
| VIP missing on A | OMS not healthy or keepalived config | `curl http://127.0.0.1:4000/api/health/ready`, `sudo systemctl status keepalived`, `sudo journalctl -u keepalived -n 30` |
| VIP shows on both | the two VMs cannot see each other, or different `auth_pass` | check ping and the config on both |
| Login redirects to a wrong address | the realm was patched for another address | rerun `patch-realm.py 192.168.10.50`, then recreate Keycloak |
| Out of memory, containers killed | not enough RAM | stop the soak, tell the group; more RAM or lower limits (runbook 4.3) |
| Host .20's other user complains | their dev app was stopped | stop; talk to the owner; do not continue |
| Disk above 90% | VM disk or host drive | stop and tell the group |
| Anything you do not understand | | **stop and ask in the group; do not try random commands** |
