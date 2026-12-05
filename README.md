# Vaulter

**One computer hosts the family vault. Phones and other computers connect through their browser.** The Docker image starts a small host control panel first. The vault service itself starts only when the host clicks **Turn on Vault**.

## The intended setup

- **Host PC:** runs Docker and stores the family's data in a persistent Docker volume.
- **Host Control Panel:** stays available at `http://localhost:6061` on the host PC. It has two main actions: **Turn on Vault** and **Turn off Vault**.
- **Vault dashboard:** runs at `http://localhost:6060` on the host PC, and at `http://HOST-PC-WIFI-IP:6060` from phones and other computers on the same Wi-Fi.
- **Family devices:** use a browser only. They do not need Docker, Node.js, or a separate Ghost Vault installation.

The dashboard is protected by an 8-digit access code shown in the host Control Panel. A QR code contains both the LAN URL and the code, so a phone can scan and connect automatically. Login exchanges the code for a signed seven-day browser session. The preferred credential is an HttpOnly, SameSite=Lax cookie; a tab-scoped signed Authorization token is also returned for mobile browsers that do not retain cookies for local IP-address origins. Existing browsers remain connected across ordinary Vault stop/start cycles while their signed session is valid. The access code rotates on each start.

Turning off the Vault stops its HTTP/WebSocket service. Clients lose the connection and port 6060 stops serving the dashboard. The Control Panel on port 6061 stays available so the host can turn it on again. **Closing a browser tab alone does not stop the Vault**; use the Turn off button when you want to disconnect everyone.

## Run the published Docker image

Install Docker Desktop on Windows/macOS, or Docker Engine on Linux. Then replace `YOUR_DOCKERHUB_USERNAME` with the account that publishes your Ghost Vault image.

> **Updating an existing installation:** this ZIP contains the mobile PIN login fix in version `0.1.2`. Rebuild the image from this folder before replacing your container. Merely restarting the old container or running `docker pull` will not install these source changes unless you have published the new image to Docker Hub. Keep and reattach the existing `ghost-vault-data` volume.

### Build and replace locally (Windows / macOS / Linux)

Run these commands from the extracted project directory (each line is a separate command and works in PowerShell, Command Prompt, zsh or bash):

```text
docker build -t ghost-vault:0.1.2 .
docker stop ghost-vault
docker rm ghost-vault
docker run -d --name ghost-vault --init --restart unless-stopped -p 127.0.0.1:6061:6061 -p 6060:6060 -p 41234:41234/udp -v ghost-vault-data:/app/data ghost-vault:0.1.2
```

The stop/remove commands do not delete the named volume. **Do not remove `ghost-vault-data`.** If your existing deployment uses a non-default host port or a differently named volume, reuse those exact values when recreating the container.

### Windows PowerShell

```powershell
docker volume create ghost-vault-data
docker pull YOUR_DOCKERHUB_USERNAME/ghost-vault:latest
docker run -d --name ghost-vault --init --restart unless-stopped `
  -p 127.0.0.1:6061:6061 `
  -p 6060:6060 `
  -p 41234:41234/udp `
  -v ghost-vault-data:/app/data `
  YOUR_DOCKERHUB_USERNAME/ghost-vault:latest
```

### macOS / Linux terminal

```bash
docker volume create ghost-vault-data
docker pull YOUR_DOCKERHUB_USERNAME/ghost-vault:latest
docker run -d --name ghost-vault --init --restart unless-stopped \
  -p 127.0.0.1:6061:6061 \
  -p 6060:6060 \
  -p 41234:41234/udp \
  -v ghost-vault-data:/app/data \
  YOUR_DOCKERHUB_USERNAME/ghost-vault:latest
```

The image is published for `linux/amd64` and `linux/arm64`. Docker Desktop runs the Linux container on Windows and macOS (including Apple Silicon); the same image also runs on Linux.

### Docker Compose (optional)

The repository includes the same configuration in `docker-compose.yml` and `docker-compose.linux.yml`. Copy `.env.example` to `.env`, edit `DOCKER_IMAGE` to your published Docker Hub image, then run:

**Windows PowerShell**

```powershell
Copy-Item .env.example .env
notepad .env
docker compose up -d
```

**macOS / Linux**

```bash
cp .env.example .env
${EDITOR:-nano} .env
docker compose up -d
```

Compose creates and reuses the `ghost-vault-data` named volume automatically. Use `docker compose down` to stop/remove the container without deleting the volume. Do not add `-v` unless you intend to erase the vault.

## Turn on the Vault

1. On the host PC, open **`http://localhost:6061`**.
2. Click **Turn on Vault**. The control panel starts the Vault process and opens the dashboard in a new browser tab.
3. The host Control Panel displays an 8-digit access code for this Vault session.
4. The Vault dashboard is now available to family devices on the same private Wi-Fi network.

## Connect a phone or another PC

1. Open `http://localhost:6061` on the host computer.
2. Keep the host and family devices on the same private Wi-Fi/LAN.
3. Click **Turn on Vault**. Ghost Vault displays the host LAN address and generates the QR code automatically when an address is available.
4. Scan the QR code with the phone camera. It opens the Vault on TCP port 6060 and includes the current session access code.
5. The host LAN address is detected automatically and shown as read-only. The QR code is generated only from that detected host address and the configured published Vault port. Use **Refresh connection QR** only to regenerate the code.

### Docker deployments: host LAN helper

**Windows:** after starting the existing Docker container with port `127.0.0.1:6061:6061` published, open PowerShell and run:

```powershell
irm https://raw.githubusercontent.com/Krish-006-19/vaulter/main/scripts/start-vaulter-lan.ps1 | iex
```

**macOS and Linux (Ubuntu included):** open Terminal on the computer hosting Docker and run:

```bash
curl -fsSL https://raw.githubusercontent.com/Krish-006-19/vaulter/main/scripts/start-vaulter-lan.sh | sh
```

Both launchers check the local controller, detect the host operating system and CPU architecture, download the matching helper from the latest GitHub Release, verify its SHA-256 against `SHA256SUMS`, and start it. Users do not need Go installed. Keep the terminal open while using Vaulter. The launchers do not recreate or modify the Docker container or its data volume. Press Ctrl+C to stop only the helper.



Docker containers cannot enumerate the host computer's physical Wi-Fi/Ethernet adapters. For Docker Desktop on Windows/macOS or Docker Engine on Linux, run the small host-side LAN helper on the same computer that runs Docker. It detects the host's active private IPv4 address and registers it with the local-only control panel at `127.0.0.1:6061`.

**Download the prebuilt helper:** open [Vaulter Releases](https://github.com/Krish-006-19/vaulter/releases/latest) and download the asset for your host OS and CPU architecture. End users do not need Go installed.

| Host OS | x64 | ARM64 |
|---|---|---|
| Windows | `vaulter-lan-agent-windows-amd64.exe` | `vaulter-lan-agent-windows-arm64.exe` |
| macOS | `vaulter-lan-agent-darwin-amd64` | `vaulter-lan-agent-darwin-arm64` |
| Linux | `vaulter-lan-agent-linux-amd64` | `vaulter-lan-agent-linux-arm64` |

The release also includes `SHA256SUMS` so downloaded binaries can be verified. Run the matching binary on the Docker host and keep it running while you use Vaulter. It re-checks the active route every 2 seconds by default, follows Wi-Fi/Ethernet/router address changes, and clears the displayed address when no usable LAN interface is active. The helper sends a heartbeat on each check; the control panel hides a cached LAN address and disables QR generation if no heartbeat arrives for 12 seconds. It requires no administrator/root privileges, opens no listening port, does not proxy Vault traffic, and does not change firewall settings. Keep the helper terminal open; `--once` is only for a short diagnostic because its address lease expires after 12 seconds. Custom polling intervals are limited to 1–5 seconds.

**First release / maintainer action:** if the Releases page has no release yet, open [Actions → Build Vaulter LAN helper](https://github.com/Krish-006-19/vaulter/actions/workflows/lan-agent.yml), select the `main` branch, leave `publish_release` enabled, and run the workflow. It tests the helper, builds all six binaries, and creates a helper-only release tagged `lan-agent-v<package-version>` (for example, `lan-agent-v0.1.3`). This separate tag avoids implying that a matching Docker image was published. Future full-product `v*` tags also publish the helper binaries automatically.

For a native (non-Docker) installation, the controller detects private IPv4 addresses directly; the helper is not needed. Without the helper in Docker mode, the Vault itself still works: open `http://HOST-LAN-IP:6060` manually and enter the access code shown in the host control panel. Automatic address display and QR generation remain unavailable until the helper registers the host address.

### If another device cannot connect

- The phone and host must be on the same private LAN. Guest Wi-Fi or router/AP client isolation can block device-to-device traffic.
- Allow inbound TCP port 6060 for Docker Desktop/Ghost Vault on the host's **Private** network profile. The Control Panel port 6061 must remain host-only.
- On Linux, Docker configures firewall rules for published ports. UFW may not behave as expected with Docker-published ports; review the active Docker firewall backend rather than assuming a generic UFW rule is sufficient.
- QR generation only proves that Ghost Vault has an address to advertise. It does not prove that the host firewall or router permits another device to reach that address.

## Turn off the Vault

Click **Turn off Vault** in the host Control Panel. Ghost Vault stops accepting dashboard and sync connections, closes its services, and checkpoints SQLite before exiting. The host Control Panel remains running on port 6061.

## Data persistence — important

All vault data and security identity material are stored under `/app/data` inside the container and mounted to the named Docker volume `ghost-vault-data`. This includes the SQLite database, content-addressed files, host network setting and the browser-session signing key. Keep this volume private and include it in protected backups.

- Turning the Vault off does **not** delete the data.
- Restarting the container does **not** delete the data. The supervisor starts with the Vault off; click Turn on again.
- Pulling a newer image and replacing the container does **not** delete a named volume, provided you attach the same volume to the replacement container.
- **Do not run `docker volume rm ghost-vault-data` or `docker compose down -v` unless you intend to permanently delete the vault.**

### Move an existing local vault into the Docker volume

If you already have data in the project's `.ghost-vault-data` folder, stop the old Ghost Vault process first. Create the named volume, then copy the entire folder into it before starting the Docker container for the first time.

**Windows PowerShell**

```powershell
docker volume create ghost-vault-data
docker run --rm -v ghost-vault-data:/data -v "${PWD}/.ghost-vault-data:/source:ro" alpine sh -c "cp -a /source/. /data/ && chown -R 1000:1000 /data"
```

**macOS / Linux**

```bash
docker volume create ghost-vault-data
docker run --rm -v ghost-vault-data:/data -v "$(pwd)/.ghost-vault-data:/source:ro" alpine sh -c 'cp -a /source/. /data/ && chown -R 1000:1000 /data'
```

Copy the whole data directory, not only `vault.db`; file contents are stored in the `cas` subdirectory. The final `chown` sets the volume owner to the container's non-root `node` user (UID 1000). Do this only once into a new/empty named volume. Keep a backup of the source folder until the new Vault has been checked.

Useful commands:

```bash
docker logs -f ghost-vault       # Control panel and Vault logs
docker stop ghost-vault          # Stops the entire container, including Control Panel
docker start ghost-vault         # Restarts Control Panel (Vault starts OFF)
docker rm ghost-vault            # Removes the container, not the named volume
docker volume inspect ghost-vault-data
```

To update an existing `docker run` deployment, pull the new image, stop and remove the old container, then recreate it with the exact same `-v ghost-vault-data:/app/data` mapping and port mappings. Removing the container does not remove the named volume.

## Port mapping

| Host port | Container port | Purpose | Exposure |
|---:|---:|---|---|
| 6061 | 6061 | Host Control Panel | Host PC only (`127.0.0.1`) |
| 6060 | 6060 | Vault dashboard and API | LAN, while Vault is on |
| 41234/UDP | 41234/UDP | Discovery for other Ghost Vault storage hosts | Optional LAN discovery |

If port 6060 is already in use, map another host port (for example `-p 6062:6060`) and also set `-e VAULT_PUBLIC_PORT=6062`; the QR code and guest-share links will then use that external port. If you change the control panel host port, update its mapping accordingly.

Allow the Vault TCP port 6060 through the host firewall only on your trusted private/home network. Do not expose it to the public internet. The Control Panel port must remain bound to `127.0.0.1`. The LAN helper only detects and registers the host address; it does not change firewall policy.

## Build and publish to Docker Hub

The GitHub Actions workflow `.github/workflows/docker-publish.yml` builds a multi-platform image for `linux/amd64` and `linux/arm64` when a `v*` tag is pushed. Configure these repository secrets:

- `DOCKERHUB_USERNAME`
- `DOCKERHUB_TOKEN`

Then tag and push a release:

```bash
git tag v0.2.0
git push origin v0.2.0
```

Consumers then run `docker pull YOUR_DOCKERHUB_USERNAME/ghost-vault:latest`.

## Run the host controller without Docker

Prerequisites: Node.js 22.18+ and npm 10+. This runs the same Turn on / Turn off experience directly on the host PC. Its default data folder is `.ghost-vault-data` beside the project.

```bash
npm ci
npm run verify:sqlite
npm run build
npm start
```

Open `http://localhost:6061`. The controller starts with the Vault off. Click **Turn on Vault** to launch the dashboard at `http://localhost:6060`; the Vault access code appears in the controller. To use phones, allow TCP port 6060 through the host firewall and use the QR-code flow in the control panel. Stop with **Turn off Vault**; data remains in `.ghost-vault-data`.

For development only, `npm run dev` runs the Vite frontend and server separately. `npm run start:vault` runs the Vault process directly without the host controller.

## Security notes and limitations

- The Control Panel controls the host service and is intentionally bound to host loopback. Do not publish port 6061 to the LAN.
- The LAN access code is regenerated whenever the Vault starts. Treat it as a password and share it only with trusted people on your private home network.
- Browser sessions are signed with a 32-byte key stored in the persistent volume and expire after seven days. Existing browsers remain authorised across ordinary Vault stop/start cycles. The primary credential is an HttpOnly cookie; a signed token in the current tab's session storage is used as a mobile compatibility fallback. Protect the volume because it contains the signing key.
- LAN HTTP/WebSocket traffic is not protected by TLS. Anyone with network access who can capture traffic may be able to observe it. Use a trusted home network; do not use public Wi-Fi.
- Content is not application-encrypted at rest. Use OS/disk encryption and back up the entire Docker volume.
- Docker Desktop's bridge networking does not reliably forward UDP broadcast discovery. Browser access from phones and PCs uses the host's mapped TCP port and does not depend on UDP discovery.
- The storage peer topology features are for separately running Ghost Vault hosts; normal family browser clients do not appear as storage peers or hold replicas.

See [SECURITY.md](SECURITY.md) for the threat model and [UPGRADE_NOTES.md](UPGRADE_NOTES.md) for implementation notes.


### Mobile PIN troubleshooting

If the mobile browser remains on “Connecting…”, the login request now times out after 12 seconds with a network-specific message. While testing, keep the host Control Panel open and inspect its Activity Log: `[ACCESS] Browser PIN request received` means the request reached the Vault process; `accepted` means the PIN was correct and a browser session was issued. If neither appears, verify the phone and host are on the same Wi-Fi, open the host's LAN address on TCP port 6060, and allow inbound TCP 6060 in the host firewall.


## LAN helper development

The cross-platform helper source and tests are in `lan-agent/`. Run `go test ./...` from that directory. The `.github/workflows/lan-agent.yml` workflow builds Windows, macOS and Linux binaries for amd64 and arm64 and attaches them to tagged GitHub Releases.
