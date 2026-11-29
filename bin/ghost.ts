#!/usr/bin/env node
import { spawn } from "node:child_process";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { initDatabase, getVaultMeta } from "../server/db.ts"

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const command = args[0] || "help";

function printBanner() {
  console.log(`
  👻 GHOST VAULT — Single-Host Local-First Family Vault
  One host PC stores files · Phones and laptops connect through a browser
  `);
}

async function main() {
  switch (command) {
    case "init": {
      printBanner();
      initDatabase();
      const meta = getVaultMeta();
      console.log(`✅ Initialized new household vault:`);
      console.log(`   Vault Name:        ${meta.vaultName}`);
      console.log(`   Vault ID:          ${meta.vaultId}`);
      console.log(`   Host Device:       ${meta.peerName}`);
      console.log(`\nNext step: Run 'ghost wake' to start the vault daemon.`);
      break;
    }

    case "wake":
    case "start": {
      printBanner();
      console.log(`🚀 Starting Ghost Vault daemon...`);
      // Start server using tsx
      const serverPath = path.resolve(__dirname, "../server/index.ts");
      const child = spawn("npx", ["tsx", serverPath], {
        stdio: "inherit",
        shell: true,
        env: { ...process.env }
      });

      child.on("exit", code => {
        process.exit(code || 0);
      });
      break;
    }

    case "status": {
      printBanner();
      // Query running daemon if active, else read database
      try {
        const meta = getVaultMeta();
        const req = http.get(`http://127.0.0.1:${meta.httpPort}/api/status`, res => {
          let data = "";
          res.on("data", chunk => data += chunk);
          res.on("end", () => {
            try {
              const status = JSON.parse(data);
              console.log(`🟢 Daemon Status: ONLINE (Port ${status.port})`);
              console.log(`   Vault Name:      ${status.vault.vaultName}`);
              console.log(`   LAN Addresses:   ${status.addresses.join(", ") || "127.0.0.1"}`);
              console.log(`   Stored files:    ${status.durabilitySummary?.totalFiles ?? "Unknown"}`);
              console.log(`   Web Dashboard:   http://localhost:${status.port}`);
            } catch {
              printOfflineStatus(meta);
            }
          });
        });
        req.on("error", () => {
          const meta = getVaultMeta();
          printOfflineStatus(meta);
        });
      } catch {
        console.log("No vault initialized. Run 'ghost init' first.");
      }
      break;
    }

    case "stop": {
      printBanner();
      console.log(`🛑 Stopping Ghost Vault...`);
      console.log(`To stop the local vault, press Ctrl+C in the terminal running 'ghost wake', or stop the background service.`);
      break;
    }

    case "help":
    default: {
      printBanner();
      console.log(`Usage: ghost <command> [options]\n`);
      console.log(`Commands:`);
      console.log(`  init       Initialize the host PC's persistent vault`);
      console.log(`  wake       Start the vault service and Web dashboard`);
      console.log(`  stop       Stop the running vault daemon`);
      console.log(`  status     Display host and vault status`);
      console.log(`  help       Show this help message`);
      break;
    }
  }
}

function printOfflineStatus(meta: any) {
  console.log(`⚪ Daemon Status: OFFLINE (Run 'ghost wake' to start)`);
  console.log(`   Host Device:     ${meta.peerName}`);
  console.log(`   Vault Name:      ${meta.vaultName}`);
  console.log(`   Web Dashboard:   http://localhost:${meta.httpPort}`);
}

main().catch(err => {
  console.error("Error executing ghost CLI:", err);
  process.exit(1);
});
