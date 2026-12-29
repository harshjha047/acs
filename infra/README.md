# Infra

One compose project (`acs`) for both the VPS and local dev.

| Service | Exposure |
|---|---|
| genieacs-cwmp | `7547` public (preferred CWMP path), and via Caddy on `ACS_DOMAIN` (80/443) |
| cpe-sim | profile `sim`; genieacs-sim using the ACS credentials |
| genieacs-nbi / fs / ui, mongo | `127.0.0.1` only |
| api, dashboard, caddy | profile `prod`; Caddy serves `API_DOMAIN` (`/api/*` → api, rest → dashboard) |

## VPS: first deploy (migrating from the hand-built `/opt/acs`)

    sudo git clone https://github.com/harshjha047/acs.git /opt/acs/repo && sudo chown -R deploy:deploy /opt/acs/repo
    cd /opt/acs/repo/infra
    cp /opt/acs/.env .env
    cat >> .env <<EOF
    COMPOSE_PROFILES=prod
    JWT_SECRET=$(openssl rand -hex 64)
    WIFI_ENC_KEY=$(openssl rand -hex 32)
    API_DOMAIN=tr069-api.thediv.in
    ACS_DOMAIN=acs.thediv.in
    ACME_EMAIL=info@thediv.in
    ADMIN_EMAIL=info@thediv.in
    ADMIN_PASSWORD=<min 12 chars>
    EOF
    chmod 600 .env

    docker stop cpe-sim
    (cd /opt/acs && docker compose down)
    docker compose up -d --build
    docker start cpe-sim
    docker compose exec api node scripts/seedAdmin.js

Volumes (`acs_mongo-data`, `acs_caddy-data`) are reused because the project name stays `acs`.
After this works, delete the old `/opt/acs/docker-compose.yml`, `Caddyfile` and `genieacs/` to avoid running the wrong stack.

## VPS: update

    cd /opt/acs/repo && git pull && cd infra && docker compose up -d --build

## Checks

    docker compose ps
    curl -s https://tr069-api.thediv.in/api/health      # {"ok":true}
    curl -s -o /dev/null -w "%{http_code}\n" https://acs.thediv.in/   # 405

## Local dev

    cp .env.example .env   # set COMPOSE_PROFILES= and GENIEACS_UI_PORT=3001
    docker compose -f docker-compose.yml -f docker-compose.local.yml up -d --build   # Mongo without auth
    cd ../backend && cp .env.example .env && npm i && npm run seed && npm run dev
    cd ../dashboard && NEXT_PUBLIC_API_URL=http://localhost:4000/api npm run dev

Simulator: add `sim` to `COMPOSE_PROFILES` (e.g. `COMPOSE_PROFILES=sim`).

## One-time extras (VPS)

    cd /opt/acs/repo/infra
    head -c 50M /dev/zero > speedtest/50MB.bin
    docker run --rm --network acs_default -e NBI_URL=http://genieacs-nbi:7557 -v "$PWD":/w node:24-alpine node /w/seedProvision.js
    docker compose up -d

- `speedtest/50MB.bin`: file the router downloads for the TR-143 speed test (`http://ACS_DOMAIN/speedtest/50MB.bin`).
- Upload test: the router PUTs `UPLOAD_TEST_BYTES` (default 10 MB) to `http://ACS_DOMAIN/speedtest/upload/<token>`; Caddy forwards it to the API, which discards it. The token is derived from `JWT_SECRET` (override with `UPLOAD_TOKEN`); wrong tokens get 404, bodies over 200 MB get 413.
- System health (`/system`, noc/admin) reads `BACKUP_DIR` read-only at `/backups` in the api container; the backup cron must write `mongo-*.archive.gz` there.
- `seedProvision.js` (re-run after each update): installs provisions/presets `inform` (300 s periodic inform on `0 BOOTSTRAP` / `1 BOOT`), `fullscan` (full tree read on `0 BOOTSTRAP`), `acs-refresh` (light refresh every periodic inform) and `diagnostics` (fetches ping, download, upload and traceroute results on `8 DIAGNOSTICS COMPLETE`). Never name a provision `refresh`, `value`, `tag`, `reboot`, `reset`, `download` or `instances`: a user provision with a built-in's name replaces it, and every NBI task (`refreshObject`, `getParameterValues`) then runs the wrong script. The script refuses those names and deletes the old `refresh` provision/preset.

## ACS authentication (`cwmp.auth`)

Every CPE must send `CWMP_USER` / `CWMP_PASS` (set in `.env`). Devices without them are rejected before they are registered.

    docker rm -f cpe-sim                                   # old hand-run simulator
    # .env: COMPOSE_PROFILES=prod,sim  + CWMP_USER / CWMP_PASS (alphanumeric, 16+)
    docker compose up -d --build
    docker compose exec api node scripts/setCwmpAuth.js
    docker compose restart genieacs-cwmp
    docker compose logs --since 10m genieacs-cwmp | grep -iE "auth|inform" | tail

Rollback: `docker compose exec api node scripts/setCwmpAuth.js --off && docker compose restart genieacs-cwmp`

OUI allow-list (rejects any device whose Inform OUI isn't listed, even with valid credentials): set `CWMP_OUIS=00177C,202BC1` in `.env`, `docker compose up -d api`, then rerun `setCwmpAuth.js` and restart `genieacs-cwmp`. `--oui A,B` overrides the env. Add new vendors' OUIs **before** the OLT pushes the ACS URL to them.

CPE ACS URL, in order of preference:

| URL | Auth | Notes |
|---|---|---|
| `https://acs.thediv.in/` | Basic over TLS | needs CPE TLS support |
| `http://acs.thediv.in:7547/` | Digest | direct to GenieACS |
| `http://acs.thediv.in/` | — | via Caddy over plain HTTP; Digest nonces are bound to the TCP connection, so auth fails here. Avoid once `cwmp.auth` is on |

## Backups

    sudo mkdir -p /opt/acs/backups && sudo chown deploy /opt/acs/backups
    ./backup.sh
    crontab -e   # 30 2 * * * /opt/acs/repo/infra/backup.sh >> /opt/acs/backups/backup.log 2>&1

Off-box: set `BACKUP_RSYNC_TARGET=user@host:/path/` (key-based SSH). Restore:

    docker compose exec -T mongo mongorestore --archive --gzip --drop -u "$MONGO_USER" -p "$MONGO_PASS" --authenticationDatabase admin < /opt/acs/backups/<file>

## CPE quirks (`cwmp.gpnNextLevel`, `cwmp.maxCommitIterations`)

Per-OUI GenieACS tuning lives in `backend/scripts/tuneCwmp.js` (`QUIRKS`). Not applied by default. The incomplete Realtek tree turned out to be the `refresh` provision name clash, not GPN behaviour; use only if a model is proven to need it.

    docker compose exec api node scripts/tuneCwmp.js        # --off to remove
    docker compose restart genieacs-cwmp

## CWMP debug capture (temporary)

    # docker-compose.override.yml
    services:
      genieacs-cwmp:
        environment:
          GENIEACS_DEBUG_FILE: /tmp/cwmp-debug.yaml
    docker compose up -d genieacs-cwmp
    docker compose exec api node scripts/tuneCwmp.js --debug 00177C
    # reproduce (e.g. Fetch everything), then:
    docker compose cp genieacs-cwmp:/tmp/cwmp-debug.yaml ./cwmp-debug.yaml
    docker compose exec api node scripts/tuneCwmp.js --debug off
    rm docker-compose.override.yml && docker compose up -d genieacs-cwmp

The file contains every SOAP message, including PPPoE usernames; delete it after use.

## Off-box backups (Google Drive via rclone)

`backup.sh` dumps Mongo to `BACKUP_DIR` (kept `BACKUP_KEEP_DAYS`, default 3), copies it to `BACKUP_RCLONE_TARGET` (kept `BACKUP_REMOTE_KEEP_DAYS`, default 90) and touches `BACKUP_DIR/.offbox-ok` (shown on `/system`). Backups contain device configs with plaintext secrets, so the target is an rclone `crypt` remote over a Drive remote (scope `drive.file`). Keep the crypt passwords outside the VPS too: without them the backups cannot be restored.

Restore: `rclone copy gdrive-crypt:mongo-<date>.archive.gz /tmp/ && docker compose exec -T mongo mongorestore --archive --gzip --drop -u "$MONGO_USER" -p "$MONGO_PASS" --authenticationDatabase admin < /tmp/mongo-<date>.archive.gz`

## Provisioning (templates, pre-registration, bulk)
- Template (admin, Provisioning page): main SSID per band (pattern tokens `{serial4} {serial6} {mac4} {mac6} {account} {phone4}`; 5 GHz defaults to `<SSID>-5G`), password keep/generate, extra parameters, tags. ACS URL/credentials/inform settings are refused (the `inform` preset owns them).
- Zero-touch = pre-registration (noc/admin) by serial or label WAN MAC. The monitor (60 s) matches it after the device registers, links the customer, adds tags and queues one `setParameterValues`. A template on a router the ACS already knows (also a removed one) needs an admin; the link and tags still work for NOC. Values of extra parameters are shown only to roles with `secret.view`; the audit log, timeline and device record name the parameter and say `(set)`. Behind CGNAT it runs at the next inform; state goes pending → queued → applied/failed (GenieACS fault or 24 h).
- "Apply to every new device" only for templates that do not touch Wi-Fi, and only for devices first seen after it was switched on. Do not enable it before the OLT pushes the ACS URL fleet-wide unless the network team approves the parameters.
- Bulk (device list checkboxes): tag/untag (noc/admin), apply template (admin, SSID pattern must contain a token), reboot (admin, ≤ 50). Each device gets its own audit entry with a shared `bulkId`.
- First live test: pre-register the simulator (`202BC1-BM632w-000001`) or a spare ONT, never a customer ONU without approval.

## Firmware (Batch 6)
- CPEs download images from `http://$ACS_DOMAIN/fw/<file>` (Caddy → genieacs-fs). `GENIEACS_FS_URL_PREFIX` is set in compose.
- Optional settings in `.env`: `FIRMWARE_MAX_MB` (256), `FIRMWARE_WINDOW_TZ` (Asia/Kolkata), `FIRMWARE_MAX_SEND` (20/min), `FIRMWARE_MAX_ACTIVE` (5 routers updating at once), `FIRMWARE_APPLY_TIMEOUT_MIN` (60), `FIRMWARE_PICKUP_TIMEOUT_H` (24).
- Enable a model: `docker compose exec api node scripts/setProfile.js "<Mfr>" "<Class>" --firmware on`.
- Procedure and recovery: `docs/Firmware-Runbook.md`.

## Security (Batch 7)

- Permissions: `backend/lib/permissions.js` (role → permission map). Agents are read-only on devices (plus notes and customer links); refresh, diagnostics and Wi-Fi need `noc`. Grant extras without code: `PERMS_GRANT=agent:diagnostics.run`.
- 2FA (TOTP) is required for `MFA_REQUIRED_ROLES` (default `noc,admin`). Users without it are sent to **My account** to enrol; the API answers 403 `mfaSetupRequired` until they do. Secrets are AES-256-GCM encrypted with `MFA_ENC_KEY` (falls back to `JWT_SECRET`).
- Saved Wi-Fi passwords (pre-registrations and the last template sent to a router) are AES-256-GCM encrypted with `WIFI_ENC_KEY`. The API does not start if it is missing, short, or the same as another secret. Keep a copy in the password manager; if it is lost or changed, saved passwords cannot be read. GenieACS keeps its own copy of what it sends to routers, which this does not cover.
  - Update from a version without it: add `WIFI_ENC_KEY` to `.env`, deploy, then `docker compose exec api node scripts/encryptWifi.js` (counts only) and again with `--apply`. Old records keep working before and after.
  - Go back to a version without it, in this order: `docker compose stop api`, then `docker compose run --rm --no-deps api node scripts/encryptWifi.js --undo`, then start the old version. The old version would send an encrypted value to a router as if it were the password.
- Lost phone / locked-out admin: `docker compose exec api node scripts/resetMfa.js <email>` (clears 2FA + lock, signs out all sessions).
- Sessions: tokens carry `tv` (token version). Password change, role change, disable, 2FA reset, "Sign out everywhere" and `seedAdmin.js` bump it, ending existing sessions.
- Sign-in: 10 attempts / 15 min per IP; per account, 5 free failures then a lock of 1, 2, 4 … 60 min. Every attempt is in `loginevents` (180 d), shown on **Users → Sign-in activity**. Admins can unlock.
- CI runs `npm audit --omit=dev --audit-level=high`; Dependabot opens weekly update PRs.
