# Deploying & Hardening Warfork Ranked (`DEPLOY.md`)

Production deployment and security hardening runbook for an **Ubuntu / Debian Hub VPS** running Docker Compose + Caddy 2 behind **Cloudflare Proxy (Full Strict TLS)**.

---

## 1. Hub VPS OS Hardening & Docker Setup

Provision a clean Ubuntu/Debian VPS and harden the host before deploying containers:

1. **Create a non-root sudo user and enforce SSH key-only login:**

   ```bash
   adduser deploy
   usermod -aG sudo deploy
   mkdir -p /home/deploy/.ssh && chmod 700 /home/deploy/.ssh
   cp ~/.ssh/authorized_keys /home/deploy/.ssh/authorized_keys
   chown -R deploy:deploy /home/deploy/.ssh && chmod 600 /home/deploy/.ssh/authorized_keys
   ```

   Edit `/etc/ssh/sshd_config` (or `/etc/ssh/sshd_config.d/99-hardening.conf`):

   ```text
   PermitRootLogin no
   PasswordAuthentication no
   KbdInteractiveAuthentication no
   PubkeyAuthentication yes
   ```

   Validate and reload SSH (`sudo sshd -t && sudo systemctl reload ssh`).

2. **Enable unattended security updates and brute-force protection:**

   ```bash
   sudo apt-get update
   sudo apt-get install -y ca-certificates curl git ufw fail2ban unattended-upgrades
   sudo dpkg-reconfigure -plow unattended-upgrades
   sudo systemctl enable --now fail2ban
   ```

3. **Install Docker Engine & Compose plugin via Docker's official signed apt repository** (avoid unverified `curl | sh` installers):

   ```bash
   sudo install -m 0755 -d /etc/apt/keyrings
   sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
   sudo chmod a+r /etc/apt/keyrings/docker.asc
   echo \
     "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu \
     $(. /etc/os-release && echo "$VERSION_CODENAME") stable" | \
     sudo tee /etc/apt/sources.list.d/docker.list > /dev/null
   sudo apt-get update
   sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
   sudo usermod -aG docker "$USER"
   newgrp docker
   docker compose version
   ```

   *(Replace `ubuntu` with `debian` if running Debian.)*

4. **Lock the VPS firewall (`ufw` + `DOCKER-USER`) to SSH + Cloudflare Edge IPs on `443/tcp` only:**

   Keep port `80` closed (Cloudflare handles HTTP-to-HTTPS redirects at the edge).

   > **Important (Docker + UFW):** Docker publishes container ports (`443:443`) via `iptables` `PREROUTING`/`FORWARD` rules that **bypass UFW's `INPUT` chain**. You **must** also restrict the `DOCKER-USER` chain (or enable Cloudflare Authenticated Origin Pulls below) so direct non-Cloudflare hits to port `443` are dropped before reaching Caddy.

   ```bash
   sudo ufw default deny incoming
   sudo ufw default allow outgoing
   sudo ufw allow OpenSSH
   sudo ufw enable

   # Restrict Docker-published 443/tcp in DOCKER-USER to Cloudflare IPs only
   # Replace eth0 with your public interface (`ip route show default`)
   WAN_IF="$(ip route show default | awk '/default/ {print $5; exit}')"

   sudo iptables -F DOCKER-USER
   sudo iptables -A DOCKER-USER -i "$WAN_IF" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
   for ip in $(curl -fsSL https://www.cloudflare.com/ips-v4); do
     sudo iptables -A DOCKER-USER -i "$WAN_IF" -p tcp --dport 443 -s "$ip" -j RETURN
   done
   sudo iptables -A DOCKER-USER -i "$WAN_IF" -p tcp --dport 443 -j DROP
   sudo iptables -A DOCKER-USER -j RETURN

   sudo ip6tables -F DOCKER-USER
   sudo ip6tables -A DOCKER-USER -i "$WAN_IF" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
   for ip in $(curl -fsSL https://www.cloudflare.com/ips-v6); do
     sudo ip6tables -A DOCKER-USER -i "$WAN_IF" -p tcp --dport 443 -s "$ip" -j RETURN
   done
   sudo ip6tables -A DOCKER-USER -i "$WAN_IF" -p tcp --dport 443 -j DROP
   sudo ip6tables -A DOCKER-USER -j RETURN
   ```

   Persist these `DOCKER-USER` rules across reboots (e.g. via `iptables-persistent` / `netfilter-persistent save` or a systemd oneshot unit after `docker.service`). As defense-in-depth, `deploy/Caddyfile` also strips `CF-Connecting-IP` and `True-Client-IP` whenever the direct TCP peer (`remote_ip`) is not a Cloudflare IP.

   *(Consider restricting `OpenSSH` to your admin IP or VPN CIDR as well.)*

---

## 2. Cloudflare DNS, Full (Strict) TLS & Origin Certificate

1. **DNS Records (`example.com`):**

   | Type | Name | Target | Proxy Status | Notes |
   | --- | --- | --- | --- | --- |
   | `A` | `@` (`example.com`) | `<HUB_VPS_IPv4>` | **Proxied (Orange Cloud)** | Hides hub VPS IP; enables WAF & DDoS protection |
   | `AAAA` | `@` (`example.com`) | `<HUB_VPS_IPv6>` | **Proxied (Orange Cloud)** | Optional if VPS has IPv6 |
   | `CNAME` | `files` (`files.example.com`) | `<R2 custom domain>` | **Proxied (Orange Cloud)** | Serves `.wfdz22` demos & `.pk3` maps |

2. **Cloudflare SSL/TLS & Security Settings:**
   - **SSL/TLS -> Overview:** Set mode to **Full (strict)**.
   - **SSL/TLS -> Edge Certificates:** Enable **Always Use HTTPS**, **Automatic HTTPS Rewrites**, **Minimum TLS Version: TLS 1.2**, and **HSTS** (`max-age=31536000; includeSubDomains`).
   - **Security -> WAF / Rate Limiting:** Enable Cloudflare Managed Free Ruleset + Bot Fight Mode, and add an edge rate-limit rule on `/api/v1/*` (e.g., 60 req/10s or 120 req/min per IP) as an outer layer in front of the app's built-in rate limiter.
   - **R2 Bucket Token:** Create a Cloudflare R2 API token scoped strictly to **Object Read & Write** on the single `<your-r2-bucket>` bucket only.

3. **Create & Install the Cloudflare Origin Certificate (15-year cert):**
   - In Cloudflare Dashboard -> **SSL/TLS -> Origin Server -> Create Certificate** (RSA 2048 or ECDSA, hostnames `example.com, *.example.com`, validity 15 years).
   - Save the certificate and private key on the hub VPS under `./secrets/` (gitignored):

   ```bash
   mkdir -p /opt/warfork-ranked/secrets
   chmod 700 /opt/warfork-ranked/secrets
   # Paste Origin Certificate PEM into secrets/cf-origin.pem
   # Paste Private Key PEM into secrets/cf-origin.key
   chmod 600 /opt/warfork-ranked/secrets/cf-origin.pem /opt/warfork-ranked/secrets/cf-origin.key
   ```

4. **Recommended: Enable Cloudflare Authenticated Origin Pulls (mTLS):**
   - In Cloudflare Dashboard -> **SSL/TLS -> Origin Server -> Authenticated Origin Pulls**, enable Authenticated Origin Pulls and download Cloudflare's Origin Pull CA certificate (`authenticated_origin_pull_ca.pem`) to `./secrets/cf-aop-ca.pem` (`chmod 600`).
   - Mount `./secrets/cf-aop-ca.pem:/run/secrets/cf-aop-ca.pem:ro` in the `caddy` service and add `client_auth` to Caddy's `tls` block:
     ```caddyfile
     tls {$CADDY_TLS_CERT:/run/secrets/cf-origin.pem} {$CADDY_TLS_KEY:/run/secrets/cf-origin.key} {
         client_auth {
             mode require_and_verify
             trusted_ca_cert_file /run/secrets/cf-aop-ca.pem
         }
     }
     ```
   - This cryptographically rejects any TLS connection to port `443` that did not originate from Cloudflare's edge, even if host firewall rules are misconfigured.

---

## 3. Clone Repository, Secrets & `.env`

```bash
git clone https://github.com/<your-org>/warfork-ranked.git /opt/warfork-ranked
cd /opt/warfork-ranked
cp .env.example .env
chmod 600 .env
```

Generate separate passwords for the migration superuser role and each least-privilege service role (`web`, `admin`, `player`, `worker`, `clip-renderer`, and optional `bot`):

```bash
openssl rand -hex 24  # -> POSTGRES_PASSWORD (migrate only)
openssl rand -hex 24  # -> POSTGRES_WEB_PASSWORD
openssl rand -hex 24  # -> POSTGRES_ADMIN_PASSWORD
openssl rand -hex 24  # -> POSTGRES_PLAYER_PASSWORD
openssl rand -hex 24  # -> POSTGRES_WORKER_PASSWORD
openssl rand -hex 24  # -> POSTGRES_CLIP_RENDERER_PASSWORD
```

Edit `.env` with production values:

- `POSTGRES_PASSWORD=<strong-owner-password>` *(used only by `migrate`, never by `web`, `worker`, `clip-renderer`, or `bot`)*
- `POSTGRES_WEB_USER=warfork_web`, `POSTGRES_WEB_PASSWORD=<strong-readonly-web-password>`
- `POSTGRES_ADMIN_USER=warfork_admin`, `POSTGRES_ADMIN_PASSWORD=<strong-admin-password>`
- `POSTGRES_PLAYER_USER=warfork_player`, `POSTGRES_PLAYER_PASSWORD=<strong-player-password>`
- `POSTGRES_WORKER_USER=warfork_worker`, `POSTGRES_WORKER_PASSWORD=<strong-worker-password>`
- `POSTGRES_CLIP_RENDERER_USER=warfork_clip_renderer`, `POSTGRES_CLIP_RENDERER_PASSWORD=<strong-clip-renderer-password>`
- `PUBLIC_SITE_DOMAIN=example.com`
- `PUBLIC_SITE_URL=https://example.com`
- `TRUST_CLOUDFLARE_PROXY=true`
- `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME`, `R2_PUBLIC_BASE_URL`
- Primary server values: `GAME_SERVER_SLUG`, `GAME_SERVER_NAME`, `GAME_SERVER_HOST`, `GAME_SERVER_UDP_PORT`, `GAME_SERVER_REGION`
- SFTP settings:
  - `SFTP_USERNAME=warfork`
  - `SFTP_BASE_PATH=/home/warfork/.local/share/warfork-2.1/basewf`
  - `SFTP_PRIVATE_KEY_PATH=/run/secrets/sftp_id_ed25519`
  - `SFTP_PASSWORD=` (leave blank)
  - `SFTP_STRICT_HOST_KEY=true`
  - `SFTP_ALLOW_PASSWORD_AUTH=false`
  - `SFTP_HOST_KEY_FINGERPRINT=SHA256:...` (see Section 4 below)

### Dedicated SFTP SSH Key (Key-Only, Required in Production)

Generate a dedicated Ed25519 keypair for the worker (with empty passphrase for unattended container restarts, restricted on the game node to `warfork`'s IP/SFTP):

```bash
ssh-keygen -t ed25519 -N "" -C "warfork-ranked-worker" -f /opt/warfork-ranked/secrets/sftp_id_ed25519
chmod 600 /opt/warfork-ranked/secrets/sftp_id_ed25519
chmod 644 /opt/warfork-ranked/secrets/sftp_id_ed25519.pub
# Pre-create the optional SSH restart key file so Docker Compose never creates a directory at this mount path
touch /opt/warfork-ranked/secrets/restart_id_ed25519
chmod 600 /opt/warfork-ranked/secrets/restart_id_ed25519
```

---

## 4. Game Node Hardening & SSH Host-Key Pinning

Keep game servers dedicated strictly to Warfork (never co-locate the hub web/DB stack on game nodes):

1. **Dedicated non-root `warfork` user:** Run `wf_server.x86_64` as `warfork` so match logs and demos live under `/home/warfork/.local/share/warfork-2.1/basewf`.
2. **Key-only SSH/SFTP:** Append `secrets/sftp_id_ed25519.pub` to `/home/warfork/.ssh/authorized_keys` (`chmod 600`), disable password login (`PasswordAuthentication no`), and disable root SSH (`PermitRootLogin no`). For community-hosted nodes in the future, consider `ForceCommand internal-sftp` (or restricting the SSH key to `internal-sftp` / `Match User warfork`) and chrooting or isolating access strictly to the Warfork `basewf` directory.
3. **Restrict SSH/SFTP to the Hub VPS IP:** On each game node's firewall (`ufw`), keep `44400/udp` open to players and allow `22/tcp` **only** from `<HUB_VPS_IP>`:

   ```bash
   sudo ufw allow 44400/udp
   sudo ufw allow from <HUB_VPS_IP> to any port 22 proto tcp
   sudo ufw enable
   ```

4. **Capture & pin each game node's SSH host-key SHA-256 fingerprint** (run from the Hub VPS so you verify the real key before first connection):

   ```bash
   ssh-keyscan -t ed25519 <GAME_SERVER_HOST> | ssh-keygen -lf - -E sha256
   ```

   Copy the `SHA256:...` token into `.env` (`SFTP_HOST_KEY_FINGERPRINT=SHA256:...`) for the primary seed, or pin per server via `servers upsert --sftp-host-key-fingerprint=SHA256:...`. In production (`SFTP_STRICT_HOST_KEY=true`), the worker refuses any SFTP connection whose server host key is unpinned or mismatches.

---

## 5. Install `duel_ranked`, Compile-Check & Verify SteamID64 Anti-Spoofing

Stage the server-side `duel_ranked` / `dm_ranked` gametype files and `wf_ranked_veto_v1.pk3` on a build host:

```bash
pnpm gametype:package
```

### Automated AngelScript Compile Check (Game Node or Linux CI)

Before rolling out gametype edits to live servers (and on Linux CI whenever `gametypes/` changes), run the isolated compile check against `wf_server.x86_64`:

```bash
# On a game node (or Linux CI with WF_SERVER_BIN pointing to wf_server.x86_64):
WF_SERVER_BIN=/home/warfork/server/wf_server.x86_64 bash scripts/compile-check.sh
```

`scripts/compile-check.sh` stages `duel_ranked` and `dm_ranked` into a temporary `HOME` (`mktemp -d`), boots throwaway server checks on spare port `${WF_CHECK_PORT:-44490}` with `sv_public 0`, `sv_http 0`, `sv_useSteamAuth 0`, and `sv_ip6 ""` (<=20s total), and fails non-zero if any AngelScript compile error/warning or missing initialization banner occurs.

### Stage Files & Harden `server.cfg`

Upload the staged `progs` directory and `wf_ranked_veto_v1.pk3` to each game node's non-root `basewf/` directory (or shared `/home/warfork/server/basewf/` on dual-instance nodes):

```bash
scp -r dist/gametype/duel_ranked/progs dist/gametype/duel_ranked/wf_ranked_veto_v1.pk3 warfork@your.gameserver.ip:/home/warfork/.local/share/warfork-2.1/basewf/
```

Configure `server.cfg` (see [`configs/server/ranked_duel_server.cfg`](configs/server/ranked_duel_server.cfg) for the canonical reference template):

```cfg
set sv_ip6 ""
set sv_pure "1"
set sv_useSteamAuth "1"
set g_autorecord "1"
set g_autorecord_maxdemos "200"
set wf_ranked_server_slug "eu-duel-1"
set wf_ranked_steamid_key "steam_id"
set g_gametype "duel_ranked"
set g_disable_vote_gametype "1"
set g_disable_vote_numbots "1"
set g_disable_vote_maxteamplayers "1"
set g_inactivity_maxtime "180"
set wf_ranked_veto_ui "1"
set wf_ranked_veto_postmatch_vote "0"
```

- `sv_ip6 ""`: Prevents dual-stack clients from hitting IPv6 FastDL `Pure check failed` drops caused by `SV_Web_AllowGameClientAddress`.
- `g_disable_vote_numbots "1"` / `g_disable_vote_maxteamplayers "1"`: Blocks engine-hang callvote exploits.
- `wf_ranked_veto_ui "1"`: Enables the clickable RML veto overlay (`wf_ranked_veto_v1.pk3`), with full fallback to `!ban`/`!pick` chat & console commands (`0` disables the RML overlay push).
- `wf_ranked_veto_postmatch_vote "0"`: Keeps optional Bo1 post-match map vote disabled unless explicitly enabled (`1`).

Reload the map (`map wfdm12`), confirm `[warfork-ranked] Match logger active (serverSlug=eu-duel-1, variant=duel_ranked)`, and **complete the mandatory live SteamID64 anti-spoofing test** documented in [`gametypes/warfork_ranked/README.md`](gametypes/warfork_ranked/README.md) (`setu steam_id 76561198000000099`) before opening ranked play to the public.

### FastDL `.pk3` Client Verification (Throwaway Port)

Before pushing `wf_ranked_veto_v1.pk3` to live players, verify FastDL download and `sv_pure "1"` compliance on a throwaway server instance (`sv_public 0`) on a spare port (for example `44490/udp` + FastDL `44494/tcp`):

```bash
# Temporarily allow 44490/udp and 44494/tcp from your test IP if firewalled, then start a throwaway server:
HOME=/tmp/wf-fastdl-test /home/warfork/server/wf_server.x86_64 \
  +set fs_basepath /home/warfork/server \
  +set fs_usehomedir 1 \
  +set net_port 44490 \
  +set sv_http 1 \
  +set sv_http_port 44494 \
  +set sv_public 0 \
  +set sv_pure 1 \
  +set sv_ip6 "" \
  +set sv_useSteamAuth 1 \
  +set g_gametype duel_ranked \
  +set wf_ranked_veto_ui 1 \
  +map wfdm12
```

1. On a Warfork client without `wf_ranked_veto_v1.pk3` in its local `basewf/`, connect via `/connect <node_ip>:44490`.
2. Confirm the client downloads `wf_ranked_veto_v1.pk3` cleanly over IPv4 FastDL without `Pure check failed` or missing-file disconnects.
3. Trigger a veto (`callvote veto ban_first bo3`), verify the RML overlay opens, test clicking bans/picks and pressing `Enter`/`T`/`Y` to chat, and confirm `!ban` / `!pick` fallback still works if the overlay is closed.
4. Tear down the throwaway process, remove `/tmp/wf-fastdl-test`, and close the temporary firewall rule.

### Manual Live-Server Rollout Checklist (EU & NA Nodes)

Roll out node-by-node only when arenas are idle (zero active matches):

- **Single-instance node (`eu-duel-1` — `warfork-server.service`):**
  1. Run `bash scripts/compile-check.sh` on the node (or CI) before copying files.
  2. Copy `progs/` and `wf_ranked_veto_v1.pk3` into `/home/warfork/.local/share/warfork-2.1/basewf/`.
  3. Update `server.cfg` with `sv_ip6 ""`, `g_disable_vote_numbots "1"`, `g_disable_vote_maxteamplayers "1"`, `wf_ranked_veto_ui "1"`, `wf_ranked_veto_postmatch_vote "0"`.
  4. Update `/opt/warfork-ranked-sidecar/warfork_ranked_sidecar.py` if sidecar changes were deployed, then restart `warfork-ranked-sidecar` and `warfork-server`.
  5. Verify `wfconsole.log` shows `Gametype 'Duel' initialized` and `[warfork-ranked] Match logger active`.
- **Dual-instance nodes (`eu-lon-duel-1/2`, `na-east-duel-1/2`, `na-east-duel-3/4` — `warfork-server@duel-1` & `warfork-server@duel-2`):**
  1. Run `bash scripts/compile-check.sh` against `/home/warfork/server/wf_server.x86_64`.
  2. Stage shared `progs/` and `wf_ranked_veto_v1.pk3` into `/home/warfork/server/basewf/` (or per-instance `basewf/` as configured).
  3. Update both `duel-1` and `duel-2` `server.cfg` files with the hardened cvars (`sv_ip6 ""`, `g_disable_vote_numbots "1"`, `g_disable_vote_maxteamplayers "1"`, `wf_ranked_veto_ui "1"`, `wf_ranked_veto_postmatch_vote "0"`).
  4. Update `/opt/warfork-ranked-sidecar/warfork_ranked_sidecar.py` if needed and restart `warfork-ranked-sidecar`, `warfork-server@duel-1`, and `warfork-server@duel-2`.
  5. Tail `wfconsole.log` on both instances and `journalctl -u warfork-ranked-sidecar -n 30` to confirm clean startup and ratings/client-settings sync.

---

## 6. Launch & Verify the Production Stack

Build with `--pull` (to pick up latest Alpine security updates) and start `postgres`, `migrate`, `web`, `worker`, and `caddy`:

```bash
cd /opt/warfork-ranked
docker compose -f docker-compose.prod.yml build --pull
docker compose -f docker-compose.prod.yml up -d
```

Verify containers, migrations/read-only role provisioning, and HTTPS health:

```bash
docker compose -f docker-compose.prod.yml ps
docker compose -f docker-compose.prod.yml logs migrate
docker compose -f docker-compose.prod.yml logs --tail=50 web worker caddy
curl -fsS -I https://example.com/api/v1/health
```

Expected response: HTTP `200`, `{"status":"ok","database":"connected",...}`, `Content-Security-Policy`, `Strict-Transport-Security`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`.

### Local Smoke Testing (Without Caddy/TLS or SFTP Secrets)

```bash
POSTGRES_PASSWORD=smoke_pg POSTGRES_WEB_PASSWORD=smoke_web \
  docker compose -p warfork-ranked-smoke \
  -f docker-compose.prod.yml \
  -f docker-compose.local-stack.yml \
  up -d --build

curl -fsS http://127.0.0.1:4321/api/v1/health

docker compose -p warfork-ranked-smoke \
  -f docker-compose.prod.yml \
  -f docker-compose.local-stack.yml \
  down -v
```

---

## 7. Operations & Multi-Region Server Management

```bash
# Preferred: run migrations, seed, and all DB role-provisioning scripts idempotently
docker compose -f docker-compose.prod.yml run --rm migrate

# Or run individual migration / seed / role-provisioning steps via the migrate service
# (migrate carries POSTGRES_*_PASSWORD for all least-privilege roles; only migrate connects as superuser)
docker compose -f docker-compose.prod.yml run --rm --entrypoint /usr/local/bin/worker-entrypoint.sh migrate db:migrate
docker compose -f docker-compose.prod.yml run --rm --entrypoint /usr/local/bin/worker-entrypoint.sh migrate db:seed
docker compose -f docker-compose.prod.yml run --rm --entrypoint /usr/local/bin/worker-entrypoint.sh migrate db:ensure-ro-role
docker compose -f docker-compose.prod.yml run --rm --entrypoint /usr/local/bin/worker-entrypoint.sh migrate db:ensure-admin-role
docker compose -f docker-compose.prod.yml run --rm --entrypoint /usr/local/bin/worker-entrypoint.sh migrate db:ensure-player-role
docker compose -f docker-compose.prod.yml run --rm --entrypoint /usr/local/bin/worker-entrypoint.sh migrate db:ensure-bot-role
docker compose -f docker-compose.prod.yml run --rm --entrypoint /usr/local/bin/worker-entrypoint.sh migrate db:ensure-worker-role
docker compose -f docker-compose.prod.yml run --rm --entrypoint /usr/local/bin/worker-entrypoint.sh migrate db:ensure-clip-renderer-role

# Deterministic full OpenSkill rating replay
docker compose -f docker-compose.prod.yml run --rm worker rating:recalculate --gametype=duel

# One-shot live UDP status poll & read-only SFTP dry-run
docker compose -f docker-compose.prod.yml run --rm worker worker:poll-udp
docker compose -f docker-compose.prod.yml run --rm worker worker:sftp-dry-run

# Register/update a node with pinned SSH host-key fingerprint
docker compose -f docker-compose.prod.yml run --rm worker servers upsert \
  --slug=na-east-duel-1 \
  --name="Warfork Ranked NA-East Duel #1" \
  --host=203.0.113.20 \
  --region=na-east \
  --sftp-username=warfork \
  --sftp-base-path=/home/warfork/.local/share/warfork-2.1/basewf \
  --sftp-host-key-fingerprint=SHA256:<base64-fingerprint>

# Sync multi-region fleet from servers.json
docker compose -f docker-compose.prod.yml run --rm \
  -v ./servers.json:/app/servers.json:ro \
  worker servers sync --file=/app/servers.json --deactivate-missing
```

### Updating to a New Release

```bash
cd /opt/warfork-ranked
git pull --ff-only
docker compose -f docker-compose.prod.yml build --pull
docker compose -f docker-compose.prod.yml up -d
```

### Phase 4 Discord Pickup, Queue & Stats Bot (`bot`)

`docker-compose.prod.yml` includes the hardened `bot` service (`warfork-ranked-bot:latest`, `read_only: true`, `cap_drop: [ALL]`, `mem_limit: 256m`, `warfork_bot` least-privilege PostgreSQL role, zero exposed host ports).

1. Add the bot credentials to `.env`:
   - `POSTGRES_BOT_USER=warfork_bot`
   - `POSTGRES_BOT_PASSWORD=$(openssl rand -hex 24)`
   - `BOT_INTERNAL_API_TOKEN=$(openssl rand -hex 32)` (shared only between `worker` and `bot`)
   - `DISCORD_BOT_TOKEN=<your-discord-bot-token>`
   - `DISCORD_CLIENT_ID=<your-discord-application-client-id>`
2. Register global slash commands (or set `DISCORD_GUILD_ID` for instant single-server dev registration):
   ```bash
   docker compose -f docker-compose.prod.yml run --rm --no-TTY bot node apps/bot/dist/registerCommands.js </dev/null
   ```
3. Start or update the stack:
   ```bash
   docker compose -f docker-compose.prod.yml build --pull
   docker compose -f docker-compose.prod.yml up -d
   docker compose -f docker-compose.prod.yml logs --tail=30 bot
   ```

### Optional First-Party Analytics (Bearlytics)

`docker-compose.prod.yml` includes an optional `bearlytics` service under the `analytics` profile (`ghcr.io/hermanmartinus/bearlytics:latest`), proxied first-party by Caddy under `/analytics/*` (`/analytics/admin/*` blocked).

To enable it without exposing Bearlytics' initial superuser registration endpoint:

1. Add `COMPOSE_PROFILES=analytics`, `BEARLYTICS_SECRET_KEY=$(openssl rand -hex 32)`, and `BEARLYTICS_SALT_SECRET=$(openssl rand -hex 32)` to `.env`.
2. Start **only** `bearlytics` before reloading Caddy (`docker compose -f docker-compose.prod.yml up -d --no-deps bearlytics`), then create the initial superuser and `Website` record via `docker compose -f docker-compose.prod.yml exec bearlytics python manage.py shell` (or `createsuperuser`).
3. Set `ANALYTICS_SITE_ID=<website_id>` (and optionally `ANALYTICS_SCRIPT_PATH=/analytics/script.js`) in `.env`, then run `docker compose -f docker-compose.prod.yml build --pull && docker compose -f docker-compose.prod.yml up -d`.
4. Back up the `bearlytics_data` Docker volume (`/app/data/analytics.db`) alongside your PostgreSQL backups.

---

## 8. Hardened Daily PostgreSQL Backups (`pg_dump`)

Create a private backup directory (`0700`) and daily cron job retaining 14 days of gzipped SQL dumps (`0600` permissions via `umask 077`, failing loudly on `pg_dump` errors via `set -o pipefail`):

```bash
sudo mkdir -p /var/backups/warfork-ranked
sudo chown "$USER":"$USER" /var/backups/warfork-ranked
sudo chmod 700 /var/backups/warfork-ranked
```

Add to `crontab -e`:

```cron
SHELL=/bin/bash
30 3 * * * umask 077 && set -euo pipefail && cd /opt/warfork-ranked && set -a && source ./.env && set +a && docker compose -f docker-compose.prod.yml exec -T postgres pg_dump -U "$POSTGRES_USER" "$POSTGRES_DB" | gzip > /var/backups/warfork-ranked/warfork_ranked_$(date +\%Y-\%m-\%d).sql.gz && find /var/backups/warfork-ranked -name 'warfork_ranked_*.sql.gz' -mtime +14 -delete
```

---

## 9. Pre-Launch Security Verification Checklist

- [ ] `example.com` and `files.example.com` are **Proxied (Orange Cloud)** in Cloudflare with **Full (Strict)** TLS.
- [ ] `./secrets/cf-origin.pem`, `./secrets/cf-origin.key`, `./secrets/sftp_id_ed25519`, and `.env` all have `chmod 600` (`secrets/` `chmod 700`).
- [ ] Hub VPS `DOCKER-USER` iptables/ip6tables rules (and/or Cloudflare Authenticated Origin Pulls) drop direct non-Cloudflare hits to `443/tcp`, and port `80` is closed.
- [ ] Game node UFW restricts `22/tcp` **only** to `<HUB_VPS_IP>` and runs Warfork as non-root user `warfork`.
- [ ] Every active SFTP server has a pinned `SHA256:...` host key fingerprint in PostgreSQL / `.env`.
- [ ] Live Warfork `setu steam_id 76561198000000099` anti-spoofing test passed on `sv_useSteamAuth "1"`.
- [ ] `web` connects as `warfork_web` (`SELECT`-only), `worker` as `warfork_worker` (non-superuser), and `clip-renderer` as `warfork_clip_renderer` (non-superuser) — only `migrate` uses `POSTGRES_USER`.
- [ ] Security headers & rate limiting verified against `https://example.com/api/v1/leaderboard`.

---

## 10. Trust Model & Server Operator Assumptions

- **Registered Game Servers Are Trusted Match Authorities:** Any server registered in `servers` with active SFTP polling or a valid Bearer API token (`api_token_hash`) can emit match logs for any SteamID64, and the hub worker will rate those matches into that server's region pool. Register **only** operator-controlled or vetted community servers, rotate/revoke tokens immediately if a game node is compromised (`pnpm servers:revoke-token <slug>`), and keep SFTP host-key pinning enabled (`SFTP_STRICT_HOST_KEY=true`).
- **Engine-Enforced SteamID64 Authenticity:** Match identity depends on the Warfork dedicated server enforcing `sv_useSteamAuth "1"` and locking the `steam_id` userinfo key against client `setu steam_id ...` spoofing. Always run the live anti-spoofing test documented in `gametypes/warfork_ranked/README.md` after upgrading the Warfork server binary.
- **Unverified UDP Live Roster:** Warfork's connectionless UDP `getstatus` protocol returns player nicknames only (no SteamID64), so live server rosters on `/servers` and `/api/v1/servers` are treated as unverified nicknames and never linked to SteamID64 profiles.
