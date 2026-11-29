# Ghost Vault security model

Ghost Vault is intended for a trusted home or private LAN. It is not designed to be exposed directly to the public internet.

## Host and browser access

- The Docker container runs an always-on host control panel on port `6061` and starts the Vault service on port `6060` only when the host selects **Turn on Vault**.
- The recommended Docker run and Compose configuration bind the control panel to host loopback (`127.0.0.1:6061`). Do not publish that port to the LAN or internet.
- The Vault dashboard is reachable from the private LAN while it is running. A host-generated 8-digit access code is required to create a signed browser session.
- Access codes rotate whenever the Vault starts. Browser sessions are signed with a random key stored in the persistent data volume and expire after seven days. Protect the entire volume; it includes that signing key.
- The dashboard uses same-origin checks, an HttpOnly SameSite=Lax cookie where supported, and a signed tab-scoped Authorization token as a fallback for mobile browsers that do not retain cookies for local IP addresses. Failed access-code attempts are rate-limited; successful family devices do not consume the failed-attempt allowance, including when Docker Desktop presents clients behind one gateway address.

## Data and transport

- The SQLite database, content-addressed blobs, host network configuration and dashboard-session key live under the persistent data directory (`/app/data` in Docker).
- Turning off the Vault stops its HTTP/WebSocket process and checkpoints SQLite. It does not delete the named Docker volume.
- LAN HTTP and WebSocket traffic is not encrypted with TLS. Use a trusted private network; do not pair devices or share the access code on public or guest Wi-Fi.
- File content is not application-encrypted at rest. Use operating-system account permissions and full-disk encryption where appropriate.
- Guest sharing uses bearer URLs. Anyone who obtains a share URL can access the content covered by that link while it remains active. Share links only with intended recipients.
- Docker's bridge networking does not reliably forward UDP broadcast on every platform. Browser access is over the published TCP port and does not depend on UDP discovery.

## Operational precautions

- Do not publish Vault port `6060` to the internet.
- Back up the entire `ghost-vault-data` volume, not only `vault.db`; the content blobs are stored separately.
- Do not run `docker volume rm ghost-vault-data` or `docker compose down -v` unless you intend to delete all stored vault data.
- This project has not undergone an independent security audit. The controls above are practical protections for a trusted LAN, not a security certification.
