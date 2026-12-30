# Full Guide: Hosting your Bot with Cloudflare Tunnels

This guide covers everything from buying a domain to making your local bot accessible via HTTPS.

**You may not need this.** By default the bot uses polling: it asks Telegram for updates itself and needs no domain, tunnel or open port. Set up a tunnel only for webhook mode or for the Mini App, which Telegram opens over public HTTPS.

---

## Phase 1: Domain Setup (Namecheap Example)

1. **Buy a Domain:**
   - Go to Namecheap (or any registrar) and purchase your domain (e.g., `yourdomain.com`).

2. **Verify your Email:**
   - **CRITICAL:** Check your inbox for an ICANN verification email. If you don't click the link, your domain will be suspended within 15 days, and nothing will work.

3. **Connect to Cloudflare:**
   - Create a free account at [Cloudflare](https://dash.cloudflare.com/).
   - Click "Add a Site" and enter your domain.
   - Cloudflare will give you two Nameservers (e.g., `ashley.ns.cloudflare.com`).
   - Go back to your registrar (Namecheap) → Domain List → Manage → Nameservers.
   - Select "Custom DNS" and paste the Cloudflare Nameservers.
   - Wait for the "Active" status in Cloudflare (usually 15-30 mins).

---

## Phase 2: Server Setup (Linux)

1. **Install cloudflared:**
   ```bash
   sudo apt install cloudflared
   # or download the binary manually for your architecture
   ```

2. **Authenticate:**
   ```bash
   cloudflared tunnel login
   ```
   Click the link, log in to Cloudflare, and select your domain.

3. **Create the Tunnel:**
   ```bash
   cloudflared tunnel create my-tunnel
   ```
   This generates a JSON credentials file on your server.

---

## Phase 3: Routing & Connectivity

1. **Create DNS Entry:**
   ```bash
   cloudflared tunnel route dns my-tunnel helyx.yourdomain.com
   ```
   > If you get a "Record already exists" error, go to Cloudflare Dashboard → DNS → Records and delete the existing CNAME for `helyx` first.

   > Publish only the paths Telegram needs. Everything else on this port, `/mcp` first of all, is meant for your own machine.

2. **Configure Zero Trust (The "Bridge"):**
   - Go to [Zero Trust Dashboard](https://one.dash.cloudflare.com/) → Networks → Tunnels.
   - Click your tunnel → Configure → Public Hostname.
   - Click **Add a public hostname**:
     - Subdomain: `helyx`
     - Domain: `yourdomain.com`
     - Path: `^/telegram/webhook$`
     - Type: `HTTP`
     - URL: `localhost:3847`
   - Click Save.
   - **Only if you use the Mini App or the dashboard:** add the same hostname again with the path `^/(webapp|api)(/|$)`. Both require a Telegram login.
   - Leave no entry with an empty path. The tunnel's last rule should answer 404 (the default).

---

## Phase 4: Final Launch

1. **Docker Preparation:**
   Ensure your `docker-compose.yml` has the port mapped:
   ```yaml
   ports:
     - "127.0.0.1:3847:3847"
   ```
   Keep the `127.0.0.1`: without it the port is open to your whole network, tunnel or not.

2. **Start the Tunnel:**
   ```bash
   # Run manually:
   cloudflared tunnel run my-tunnel

   # Or install as a system service:
   sudo cloudflared service install <YOUR_TOKEN>
   ```

---

## Phase 5: Enable Webhook in the Bot

Once the tunnel is active, switch the bot from polling to webhook:

1. **Update `.env`:**
   ```env
   TELEGRAM_TRANSPORT=webhook
   TELEGRAM_WEBHOOK_URL=https://helyx.yourdomain.com/telegram/webhook
   TELEGRAM_WEBHOOK_SECRET=<random-secret-string>
   ```

   Generate a secret:
   ```bash
   python3 -c "import secrets; print(secrets.token_urlsafe(32))"
   ```

2. **Rebuild the bot:**
   ```bash
   helyx bot-restart
   # or: docker compose up -d --build bot
   ```

3. **Verify:**
   ```bash
   # Check logs for "webhook registered at ..."
   helyx bot-logs

   # Check webhook status via Telegram API
   curl -s https://api.telegram.org/bot<TOKEN>/getWebhookInfo | jq .
   ```

---

## Test your Setup

```bash
# On the server itself
curl http://localhost:3847/health

# From anywhere: /mcp must NOT be reachable. Expect 404 (or 403).
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://helyx.yourdomain.com/mcp
```

The first command should print:
```json
{"status":"ok","db":"connected","uptime":...,"sessions":...}
```

Send a message to your bot in Telegram — it should respond through the webhook.

---

## Going back to polling

Do this **before** you remove the hostname or stop the tunnel. In webhook mode Telegram has no other way to reach the bot, so it goes silent as soon as the address stops working.

1. Set `TELEGRAM_TRANSPORT=polling` in `.env`.
2. Run `docker compose up -d bot`. The bot removes the webhook when it starts polling.
3. Check that `helyx bot-logs` shows `is running (polling)`, then remove the hostname.
