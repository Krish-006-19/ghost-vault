# Ghost Vault host/client upgrade

## Runtime model

Ghost Vault now runs as one Docker container with two processes:

1. **Host Control Panel** — always-on, host-only management UI on port `6061`.
2. **Vault service** — child process started by the control panel on port `6060`; it stops when the host selects **Turn off Vault**.

The host PC is the server and data owner. Phones and other PCs use a browser to access the dashboard. They do not need Docker, Node.js or a separate Ghost Vault instance.

## Container storage

The Docker image declares `/app/data` as a volume. The recommended commands attach a named volume called `ghost-vault-data`. SQLite, CAS blobs, host network configuration and the dashboard-session key are stored there. Stopping the Vault process, restarting the controller container or replacing the image does not delete the named volume, provided the same volume is reattached.

## Browser access

- The control panel starts the Vault and opens the host dashboard in a new browser tab.
- An 8-digit access code is generated for every Vault start.
- A QR code contains the host PC's Wi-Fi address, public port and access code.
- Browser clients exchange the access code for a signed session. The server sets an HttpOnly SameSite=Lax cookie and also returns the signed token for a tab-scoped Authorization header fallback when mobile browsers do not retain cookies for local IP addresses.
- The browser signing key is persisted in the data volume, so already-authorised browsers survive ordinary Vault stop/start cycles. The 8-digit code still rotates for new devices.
- Host control and Vault dashboard are separate ports. Only the host control port is bound to loopback by the supplied Docker commands.

## Multi-platform support

The Dockerfile uses a Node 22 Debian image. The GitHub Actions workflow builds `linux/amd64` and `linux/arm64` images, supporting Docker Desktop on Windows/macOS and Docker Engine on Linux. Windows and macOS run the Linux container through Docker Desktop; the application itself does not depend on a host-specific filesystem path or shell.

## Mobile access fix and verification in this revision (0.1.2)

- Added a signed Authorization-token fallback alongside the HttpOnly cookie. Dashboard API calls attach the tab-scoped token, so mobile access does not depend on cookie persistence for a private LAN IP address.
- QR links automatically prefill and submit the access code. The browser URL is cleaned after successful login.
- Dashboard auth validates either the HttpOnly cookie or a signed bearer token; invalid, expired and cross-vault tokens are rejected.
- The React dashboard stores the fallback token in `sessionStorage`, scoped to the current browser tab.
- The UI retries a status request if an older unauthorised request returns after login has completed.
- The navigation now says **Storage nodes** rather than **Peer Mesh**, and explicitly explains that phones/laptops are browser users, not replica peers.
- Added a retry for stale in-flight 401 status responses during the PIN exchange, preventing the login dialog from reopening after a successful connection.
- Access attempts count failed codes rather than successful connections. This avoids locking out family devices that appear behind one Docker gateway address.
- The UI labels storage peers separately from browser clients. Phones and laptops do not appear in the storage peer list.
- Self-contained mobile-auth tests passed: signed-cookie generation/verification, cookie attributes, IPv4/IPv6 origin validation, wrong-origin rejection, and dashboard-session authorization.
- TypeScript/TSX syntax transpilation passed for all 20 source/test files; `control.js` passes Node syntax checking.

Full TypeScript typechecking, the complete integration suite and the Docker image build were not re-run in this environment: installing the archive's dependencies timed out, and Docker Engine is not installed here. Run `npm ci`, `npm test`, `npm run build`, then rebuild the Docker image before deploying this revision.

## Important limitations

- LAN transport is HTTP/WebSocket without TLS.
- The application does not encrypt file contents at rest.
- UDP broadcast discovery may not cross Docker Desktop bridge networking; browser clients connect using the host's Wi-Fi address and TCP port.
- This is not an independent security audit or production certification. Test it on the target home network before storing irreplaceable files.

