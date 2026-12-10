# Ease API

Ease API uses FastAPI and PostgreSQL. It verifies email ownership to create an account or start a session, and gives signed-in users access to three OpenRouter translation tiers. The extension calls the deployed API from its service worker when the user chooses an online engine. **Precision** maps to the `premium` API tier.

## Deploy on Coolify

1. Add a **Docker Compose** resource to the project for your server. Select this repository and the `main` branch. Set the base directory to `/` and the Compose location to `/compose.yaml`.
2. Set the required environment variables on the resource. Use [`../.env.example`](../.env.example) as a reference when setting values.

   | Variable | Value |
   | --- | --- |
   | `POSTGRES_PASSWORD` | A generated database password. `openssl rand -hex 32` generates a suitable value. |
   | `SESSION_SECRET` | A separate generated secret of at least 32 characters. |
   | `WORKSPACE_SYNC_SECRET` | A dedicated generated secret of at least 32 characters. Keep it with the database backup so restored workspaces can be opened. Local deployments fall back to `SESSION_SECRET`. |
   | `OPENROUTER_API_KEY` | An OpenRouter key dedicated to Ease. Set an initial credit limit on the key in OpenRouter. |
   | `GOOGLE_CLIENT_IDS` | Optional compatibility for clients that already signed in with Google. Use the public OAuth client ID from `manifest.json` or a comma-separated list of registered IDs. |
   | `CORS_ORIGINS` | Optional until the extension is connected. Use `chrome-extension://` followed by the stable ID shown under `chrome://extensions`. For multiple builds, list each full origin separated by a comma. |

3. Point an API subdomain to the Coolify server. In the resource, assign that HTTPS domain to the `api` service on container port `8000`, for example `https://api.example.com:8000` in Coolify's domain field. Keep `db` on the private Compose network.
4. Deploy the resource. Request `https://api.example.com/healthz` and check for `{"status":"ok"}`. The API applies PostgreSQL migrations on startup. The named `postgres-data` volume holds the data across redeploys. Keep that volume when updating, and back up the database before restoring or moving it.

The initial limits are **0.5 vCPU and 512 MiB per container** for both the API and PostgreSQL. The API starts with one worker. The Docker Compose file sets the resource limits for the installation.

## Management console

The operator console is served at **`/admin`** on the Ease API host. The overview shows the shared AI quota, daily usage by tier, registered accounts, and recent activity by service. The users view supports search by name, email or extension version, language filtering, and account details. Version and language appear when a device has reported them.

Set the origin and one password option on the API service in Coolify to enable the panel.

| Variable | Value |
| --- | --- |
| `ADMIN_ORIGIN` | Exact API HTTPS origin, for example `https://api.example.com`. Use a loopback HTTP origin only for a local development instance. |
| `ADMIN_PASSWORD` | A dedicated administrator password of 16 to 256 characters, saved as a runtime secret. Enter this password in the sign-in form. |
| `ADMIN_PASSWORD_HASH` | Optional hash of the administrator password. If this variable is configured, the server uses it to check the entered password. |

```sh
docker compose run --rm --no-deps api python -m ease_api.admin_auth
```

Run the command above if you choose the hash option. It prompts for the password without echoing it. Redeploy the API and enter your password at the configured origin's `/admin` route. The administrator session expires after eight hours. Changing the configured credential invalidates older sessions.

The settings view applies changes to daily quotas, simultaneous AI requests, maximum input and output lengths, and model IDs. PostgreSQL keeps the overrides and their revision history. **Server defaults** stages the environment defaults for review before saving. In-progress requests finish using their current configuration. The next requests pick up the saved values. The user-facing translation input in the current extension accepts up to 4,000 characters.

The chart uses the existing quota counters, including requests reserved before a provider failure. Service activity records counts, response durations, and outcomes in hourly groups for 32 days. New activity is written about every 30 seconds. The console displays integration configuration separately from observed traffic. Credentials stay in the API environment, and these metrics contain no prompt, email, or workspace content.

### API spending

Open **API costs** at `/admin#costs` for the confirmed USD spend today and this UTC calendar month, a daily translation and assistant breakdown, and a forecast once three days of recorded data are available. Model costs include failed and fallback attempts that incurred a charge. The user directory can sort by month-to-date spend. Each account shows its daily cost, monthly cost, request count, and spend by service.

The API saves OpenRouter’s reported `usage.cost` for each provider attempt. Each attempt keeps its request and generation identifiers, model, token counts, result status, and cost. When a response ends without a receipt, the API can look up the generation asynchronously. Unconfirmed costs stay visible in the report. Tracking starts with migration `009_api_costs.sql`. For earlier periods, use OpenRouter’s Activity export filtered to the Ease API key.

Set a monthly USD budget in **Settings** to see in-panel alerts at 70% and 90%. The optional stop applies to new paid attempts, including a fallback, and preserves in-flight responses. It checks confirmed cost and reservations in PostgreSQL before sending to OpenRouter. Reservations use the listed model prices, the request size, and the maximum output length. The reported charge settles the reservation. An unresolved reservation counts toward the enforced budget for its billing month. A zero budget turns off budget enforcement and alerts. Translation on the device is available independently.

## Configure account verification emails

In **Ease API → Environment Variables** in Coolify, configure a transactional SMTP sender with a verified address. Store the SMTP credentials as runtime secrets in Coolify. Allow outbound TCP to the selected SMTP port and redeploy the API. Confirm delivery by signing in from the extension with a test address.

| Variable | Value |
| --- | --- |
| `AUTH_SMTP_HOST` | SMTP hostname supplied by the email provider |
| `AUTH_SMTP_FROM` | Verified sender address for Ease |
| `AUTH_SMTP_PORT` | `587` for STARTTLS, or `465` for implicit TLS |
| `AUTH_SMTP_SECURITY` | `starttls` or `ssl` to match the port |
| `AUTH_SMTP_USER`, `AUTH_SMTP_PASSWORD` | Provider-issued SMTP username and password. Leave both empty if using an authenticated network relay. |

Codes expire after 10 minutes and allow up to five guesses. The API enforces a one-minute resend delay and hourly delivery limits. Codes are stored as keyed digests and challenge records expire from the database after one day. The browser keeps a device credential for up to 30 days and uses it to renew the 30-minute Ease access session. Signing out revokes the device session when the server is reachable.

The first successful verification creates an account or links to an existing account with the same verified email address. A unique match keeps the previous account ID, quota records, and workspace. An ambiguous legacy email needs manual recovery. Keep the existing database volume and workspace secret on upgrade.

The private PostgreSQL view `ease_user_directory` lists registered accounts with email, name when available, interface language, extension version, creation date, email verification, last sign-in, and latest activity. The language and version update at email verification and session renewal. Earlier accounts get these fields when they verify their email.

```sql
SELECT email, locale, extension_version, email_verified_at, last_sign_in_at, last_seen_at
FROM ease_user_directory
ORDER BY last_seen_at DESC;
```

## Configure email connections

Mail connects separately from the Ease account. The extension fetches inbox headers directly from Google's Gmail API or Microsoft Graph. The broker handles OAuth code exchange and token renewal and does not store provider credentials or messages in PostgreSQL. Each provider is enabled independently when its credentials and the shared settings are supplied.

1. Set `MAIL_OAUTH_ORIGIN` to your public HTTPS API origin without a trailing slash and `MAIL_EXTENSION_IDS` to the comma-separated extension IDs shown on `chrome://extensions`. For a production OAuth consent screen, use a domain you control.
2. For Gmail, enable the Gmail API in Google Cloud. Create an OAuth client of type **Web application** and add `<MAIL_OAUTH_ORIGIN>/v1/mail/oauth/gmail/callback` as an authorized redirect URI. Configure `https://www.googleapis.com/auth/gmail.readonly` and `https://www.googleapis.com/auth/gmail.send` and add test accounts if the consent screen is in testing. Set `MAIL_GOOGLE_CLIENT_ID` and `MAIL_GOOGLE_CLIENT_SECRET` in Coolify.
3. For Outlook, register a Microsoft Entra application that supports work/school and personal Microsoft accounts. Add a **Web** redirect URI of `<MAIL_OAUTH_ORIGIN>/v1/mail/oauth/outlook/callback`. Grant delegated Microsoft Graph `Mail.Read`, `Mail.Send` and `User.Read` permissions. The OAuth flow requests `offline_access` to refresh the inbox after the browser restarts. Set `MAIL_MICROSOFT_CLIENT_ID` and `MAIL_MICROSOFT_CLIENT_SECRET` in Coolify, using the secret value.
4. Redeploy and check `/v1/mail/config?extension=<extension-id>`. A configured provider returns `true` for an allowed extension ID. Verify consent and fetching in Chrome. OAuth callback queries contain short-lived authorization codes, so configure any upstream access logging to omit the query for both callback paths. Uvicorn omits these requests from its access log.

To enable marking messages as read, add Gmail’s `https://www.googleapis.com/auth/gmail.modify` or Microsoft Graph’s delegated `Mail.ReadWrite` permission. Ease requests it when the user opts in. Clients with unverified or restricted OAuth consent can be limited to approved test users. For Gmail testing, refresh-token expiration depends on the OAuth consent-screen publishing status.

### IMAP connections

The iCloud and Yahoo presets use their public IMAP hosts with provider-issued application passwords. Other providers can use an IMAP hostname and password on implicit TLS (993) or STARTTLS (143). The server only connects to publicly routable addresses pinned to the lookup result and checks the certificate against the requested hostname. Providers that require an OAuth-only, POP-only, or private-network connection require a different connector.

Allow outbound TCP 993 and 143 from the Ease API container. The API reads the inbox in read-only mode and returns recent From and Subject headers, timestamps, read status, and the unread total. It keeps request credentials and the snapshot in memory for the request, with no database storage. The extension stores IMAP credentials and snapshots on the device. Keep reverse-proxy request-body logging disabled for `/v1/mail/imap/sync`.

The reader fetches the preferred HTML or plain-text MIME part on demand through `/v1/mail/imap/message`. Inbox opens can set the IMAP `\\Seen` flag by UID. Sent discovery uses the IMAP `\\Sent` role and falls back to common mailbox names. IMAP accounts can submit via `/v1/mail/smtp/send` with SMTP STARTTLS on 587 or implicit TLS on 465. After SMTP accepts a message, Ease checks for a server-side copy by Message-ID before appending a copy to Sent. Allow outbound TCP on the used SMTP port and keep request-body logging disabled on both routes.

IMAP pagination uses the previous page’s UID and mailbox validity. `/v1/mail/imap/attachment` downloads only the selected MIME part, with a 5 MiB decoded limit. SMTP accepts up to 2 MiB of decoded attachments in total. The SMTP request-body limit is 3 MiB to accommodate Base64 and message fields. Disable proxy request-body logging on the attachment and Trash routes as well. IMAP Trash uses the server’s mailbox role when available and never expunges unrelated messages.

## Translation tiers and limits

| Tier | Default OpenRouter model | Override |
| --- | --- | --- |
| `economy` | `google/gemma-4-31b-it` | `OPENROUTER_MODEL_ECONOMY` |
| `standard` | `google/gemini-2.5-flash-lite` | `OPENROUTER_MODEL_STANDARD` |
| `premium` | `openai/gpt-5.6-luna` | `OPENROUTER_MODEL_PREMIUM` |

Change the tier models and limits through the backend environment, then redeploy. The defaults are 30 requests per user per day, 200 total per day, 4,000 input characters, and 3,000 output tokens. A valid request reserves quota before the provider call and counts even if the provider fails. The daily counters reset at midnight UTC.

PostgreSQL stores account metadata, daily aggregate request counts, and provider attempt costs. Translation text and results are processed in memory. The OpenRouter key stays in the server configuration.

## Markets data

`GET /v1/markets/catalogue?q=BTC%2FTMN` looks up pairs on demand. Use the returned market ID with `GET /v1/markets/quotes?symbols=...` or `GET /v1/markets/history?symbol=...`. Quote requests take up to 50 IDs, and omitting the filter returns the original starter set for earlier extensions. The endpoints are available to guests and share bounded caches.

`GET /v1/markets/icon?symbol=wlx%3AGRAM%2FTMN` returns a small raster icon for supported assets, with a 64 KiB limit. Ease caches the result by provider and base asset on the server and in the browser.

Ease derives FX crosses from daily EUR reference rates. CoinGecko quotes are batched and cached for ten minutes. Crypto-to-crypto crosses without a direct quote divide compatible USD prices. Wallex’s public market snapshot is cached for two minutes. Its timestamp records when Ease retrieved the snapshot, and history uses the venue’s hourly closing prices. If needed for testing, set a server-side `COINGECKO_DEMO_API_KEY`. Confirm the data display license for a public release. [ECB reference rates](https://www.ecb.europa.eu/stats/policy_and_exchange_rates/euro_reference_exchange_rates/html/index.en.html) · [CoinGecko API terms](https://www.coingecko.com/en/api_terms) · [Wallex markets API](https://api.wallex.ir/v1/markets)

## API contract

| Method and path | Request and result |
| --- | --- |
| `GET /healthz` | Public database readiness result. |
| `POST /v1/auth/email/start` | Send `email`, `locale`, and `extension_version`. Returns a `challenge_id`, `expires_in`, and `retry_after` in seconds. A `429` response includes `Retry-After`. |
| `POST /v1/auth/email/verify` | Send `challenge_id`, the six-digit `code` as text, `locale`, and `extension_version`. Returns the verified user, a device refresh token, and the short-lived access token. |
| `POST /v1/auth/email/refresh` | Send `refresh_token`, `locale`, and `extension_version` to renew the Ease access token. |
| `POST /v1/auth/email/logout` | Send `refresh_token`, `locale`, and `extension_version` to revoke the device session. |
| `POST /v1/auth/google` | Compatibility for Google-authenticated clients. Send `access_token` when `GOOGLE_CLIENT_IDS` is configured. |
| `GET /v1/me` | Send the Ease access token in the `Authorization: Bearer` header to read the current account. |
| `GET /v1/translation-tiers` | Send the Ease access token to get the tier IDs and active models. |
| `POST /v1/translate` | Send the Ease access token and `{"text":"Hello, {name}","source":"en","target":"fa","tier":"standard"}` as JSON. The response contains `text`, `tier`, and `model`. `source` defaults to `auto` and `tier` defaults to `standard`. |

Include `"notes_language":"fa"` to request learning notes in Persian. For an eligible short word or phrase, the response can include `learning.usage`, `learning.example`, `learning.example_translation`, `learning.example_language`, and `learning.source_language`. The example is in the target language by default. If the notes language is the target language, the example is in the source language. The translation and notes use the same provider request.

## Home assistant

`POST /v1/assistant` uses the same verified Ease session, concurrency slots, and daily limits as online translation. Gemini 3.1 Flash Lite (`google/gemini-3.1-flash-lite`) is the primary model and GPT-5.6 Luna (`openai/gpt-5.6-luna`) is the fallback. Set `OPENROUTER_MODEL_ASSISTANT` or `OPENROUTER_MODEL_ASSISTANT_FALLBACK` to override either model. Both models require zero-data-retention routing with provider data collection disabled.

Ease tries the fallback once if the primary fails before sending visible text or takes 10 seconds to start the answer. The two attempts share one quota reservation and a 45-second model deadline. OpenRouter account and billing errors return immediately. Once the answer starts, the client can retry an interrupted stream.

The request includes a prompt, interface locale, local Gregorian date and time, calendar preference, and up to four source excerpts. It can also include two brief previous exchanges, the user’s preferred learning and translation languages, and task label names keyed with short request-scoped references.

Successful streams return `application/x-ndjson` with answer `delta` packets and a final `done` packet containing validated draft actions, source IDs, and execution metadata with the guide version, model, and fallback status. Both models use the same guide for matching the user's tone and keeping replies respectful. A terminal `error` packet indicates a quota, provider, or interruption problem. The extension reviews or applies actions through the corresponding modules.

The assistant can resolve market quotes through the same market feeds as the extension and forecasts through Open-Meteo. Weather requests pass the named city to Open-Meteo’s geocoder and the resulting city coordinates to its forecast endpoint. The development endpoint uses Open-Meteo’s non-commercial terms. [Open-Meteo terms](https://open-meteo.com/en/terms)

When the browser has assistant history enabled, it sends a request UUID. The API saves successful requests with two message rows and references to the model and guide version, plus locale, category, source count, fallback status, timestamps, and optional feedback. The message rows hold the submitted prompt and visible answer. The UUID links the server records to the browser history and stays out of provider requests. Entries expire after 30 days. The cleanup job removes expired records at startup and every 15 minutes. `POST /v1/assistant/history` uses the signed-in account to delete entries, clear server history, or record a rating.

Each validated draft is saved in `ease_assistant_actions` with its position, kind, and structured payload. A task checklist uses its own array of steps. Draft records share the request’s expiry and are deleted with it.

Use `ease_assistant_review` and `ease_assistant_action_review` from PostgreSQL to inspect unexpired exchanges and drafts for prompt evaluation. The views exclude account identifiers. Keep request-body logging disabled.

```sql
SELECT created_at, category, model, guide_version, feedback, prompt, answer
FROM ease_assistant_review
ORDER BY created_at DESC
LIMIT 20;
```

## Automatic workspace sync

`GET /v2/workspace-sync` and `PUT /v2/workspace-sync` require a verified Ease session. The server derives an account-specific key and salt using the workspace secret and the verified account ID. Only the authenticated account receives its credentials. The browser stores a revisioned AES-256-GCM snapshot in PostgreSQL through the API. A stale revision returns `409`.

Previous passphrase snapshots are available through `GET /v1/workspace-sync` for migration. A device with the previous key or a verified local copy transfers it to the new account sync on first use. The first v2 write checks the previous snapshot’s revision and retains that backup. Once v2 exists for an account, v1 writes return `409`. Update each device to the current extension release.

Start a session by verifying an email address. For a `429` response during translation, `Retry-After` gives the seconds until the quota resets.

## Run locally

From the repository root, copy `.env.example` to `.env` and fill in the values. Run `docker compose up --build -d`, then check readiness inside the API container.

```sh
docker compose exec api python -c 'from urllib.request import urlopen; print(urlopen("http://127.0.0.1:8000/healthz").read().decode())'
```

Stop the services with `docker compose down` to retain the named data volume.
