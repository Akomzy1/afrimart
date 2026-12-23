# AfriMart

The market from home, delivered. See `CLAUDE.md` for the full project brief, source-of-truth hierarchy, and build conventions before making changes.

## Structure

```
apps/buyer        buyer PWA (Next.js)
apps/merchant     merchant PWA (Next.js, mobile-only)
apps/ops          internal operations console (Next.js)
packages/ui       shared design system â€” tokens + components, built from docs/prototype
packages/shared   shared TypeScript types (Store, CanonicalProduct, Order, ...)
packages/api-client  shared typed tRPC client
services/backend  Fastify + tRPC API, Prisma/Postgres
```

## Getting started

Use Node.js 20.12 or later. In Windows PowerShell, use `npm.cmd` if execution policy blocks `npm.ps1`.

```powershell
npm.cmd install
# Only create files that do not exist; preserve any existing credentials.
if (!(Test-Path services/backend/.env)) { Copy-Item services/backend/.env.example services/backend/.env }
foreach ($app in 'buyer', 'merchant', 'ops') {
  if (!(Test-Path "apps/$app/.env.local")) { Copy-Item "apps/$app/.env.example" "apps/$app/.env.local" }
}
npm.cmd run db:generate
npm.cmd run check:setup -- --database
```

Set `DATABASE_URL` in `services/backend/.env` to a running PostgreSQL database. For a **new local development database**, apply the existing migrations and seed the demo catalogue:

```powershell
npm.cmd exec --workspace=@afrimart/backend -- prisma migrate deploy
npm.cmd run seed --workspace=@afrimart/backend
npm.cmd run seed:dev-staff --workspace=@afrimart/backend
npm.cmd run dev
```

- Buyer app: http://localhost:3000
- Merchant app: http://localhost:3001
- Operations console: http://localhost:3002
- Backend: http://localhost:4000/trpc

Requires a running PostgreSQL instance matching `DATABASE_URL` in `services/backend/.env`.

`npm run check:setup` inventories configuration without printing values or contacting providers. Add `-- --database` to run a read-only `SELECT 1`; it does not migrate or seed the database. The checker reads backend `.env` and local-development app env files, with process variables taking precedence. Use literal values in these files; the checker does not expand `$VARIABLE` references.

For a local demo, provider keys can remain empty. Buyer sign-in emails are saved under `services/backend/.mail/`, and merchant sign-in texts under `services/backend/.sms/`. Real SMS is selected only when the Twilio settings are complete and `SMS_ENABLED=yes`. Keep all service secrets in the backend; app `NEXT_PUBLIC_*` values are public.

## Delivery-photo pilot

Run `npm run eval:deliveries` for six illustrated deliveries with scripted readings. The report shows each suggested listing and count. Its totals distinguish correct counts, incorrect counts, missed listings, and guesses on unreadable cartons.

For a live run, place the delivery photos and a manifest in `tmp/delivery-evaluation/`. Use the participating store's ID and its listing IDs. Label each visible listing once per photo with the total number of sellable packs. Use `null` when the photo does not establish the count.

```json
{"storeId":"STORE_ID","photos":[{"file":"delivery.jpg","expected":[{"listingId":"LISTING_ID","units":6}]}]}
```

From the repository root, run `node --env-file=services/backend/.env --import tsx tools/evaluation/deliveries.mts --dataset tmp/delivery-evaluation/manifest.json`. This uses the configured delivery vision model, charges its usage against the store's daily extraction budget, and scores suggestions before seller confirmation. The evaluator never calls the stock update operation.

## Current continuation point

The last pre-takeover commit, `e68b41b`, records [the seller onboarding and vision cataloguing plan](docs/plans/store-onboarding-and-vision-cataloguing.md), marked planned, not started. Phase 1 has substantial UI and backend logic, but is not ready for real orders.

| Area | Current implementation | Remaining work |
|---|---|---|
| Payments | Hosted test checkout, split/hold calculations, test-mode claim refunds, refund webhooks, test-mode Connect onboarding and transfers, Express dashboard links | Live checkout, onboarding, transfers and claim refunds |
| Shipping and tax | EasyPost rates, test labels and tracking, cart estimates, basic address checks, estimated tax | Live postage and pickups, Stripe Tax |
| Seller onboarding | Registration, verified phones, invitations, kits, private shelf capture, extraction, Shopify, WooCommerce and Product JSON-LD import, and seller/staff catalogue review | Live shelf-extraction provider evaluation |
| Cook and matching | Scripted recipe-to-cart; no Anthropic or Voyage connection | Model-backed assistance and canonical matching |
| Notifications | Outbox/templates, local email, merchant browser push and verified-phone SMS fallback, configurable Twilio sender | Live email, production push keys and provisioned SMS service |
| Private photos | Local development storage and an S3-compatible adapter | Configure and verify the private bucket and signing secret for deployment |

Website import reads up to 500 Shopify variants, WooCommerce products, or Product JSON-LD entries from the saved storefront. For Shopify it reads the public Storefront API and creates one draft per variant. Sellers review each draft before submission and enter a USD price when the source price is ambiguous or uses another currency. Checking the website again adds newly identified products and preserves reviewed drafts. With local PostgreSQL configured and the merchant app running on port 3001, run `npm run e2e:website-import` for the WooCommerce browser fixture or `npm run e2e:website-import -- --shopify` for Shopify. Each check starts its own API on port 4000.

On November 23, 2026, a read-only pilot against TransAfrican Food Store’s public WooCommerce feed imported 108 distinct drafts from two pages into a temporary local PostgreSQL schema. A second import added zero drafts. Three sampled prices matched the merchant’s product pages. The pilot created zero listings and the temporary schema was removed. [TransAfrican Food Store](https://transafricanfoodstore.com/)

The Shopify connector passed the local two-variant browser test and a query against Shopify’s public demo API. Two public merchant storefronts returned HTTP 403 during the live check. Live variant prices and repeat imports still need verification with a participating Shopify merchant.

Adding environment variables alone does not complete the missing integrations. Parts 1, 2a and 2b of the onboarding plan are implemented. Part 2c covers real-store evaluation and launch calibration. Keep Phase 2/3 work out of this pass.

For carrier quotes, set `EASYPOST_API_KEY` and `EASYPOST_ORIGINS` in `services/backend/.env` and restart the backend. Start with an EasyPost test key. The origins setting is a JSON object keyed by AfriMart store ID. Each entry contains the seller's actual ship-from `street`, `city`, `state` and `zip`. See `.env.example` for the format. Checkout uses the entered US delivery address and the routed parcel's packed dimensions and weight. It checks the selected service and price again before payment. Cart previews use estimates. Local development also uses estimates when both settings are empty. [EasyPost rate API](https://docs.easypost.com/docs/shipments/rates)

For a local EasyPost pilot, `EASYPOST_DEMO_ESTIMATE_STORES` can list comma-separated demo store IDs that still use estimates. This requires a test key and development mode. A configured origin always takes precedence. Checkout labels estimates per parcel, including baskets with both estimates and EasyPost rates. Other stores need a configured origin. If Node needs the Windows trust store, start the backend from `services/backend` with `node --use-system-ca --env-file=.env --import tsx src/server.ts` on Node 24.

**Shipping labels and tracking in test mode**

Apply migration `20261222160000_easypost_labels` and regenerate Prisma Client before starting the API. For newly paid ambient parcels, checkout saves the ship-from address and packed dimensions privately. When the seller accepts, AfriMart buys a 4 × 6 inch [EasyPost test label](https://docs.easypost.com/docs/shipments) only when the carrier, service and USD price match checkout. Retrying reconciles the same EasyPost shipment. A seller can reopen the PDF from the order. Test labels use a placeholder recipient and cannot be mailed. No carrier pickup is booked. Older EasyPost orders without saved dimensions need a new test checkout.

After the packing photo and handoff, the API polls each [EasyPost tracker](https://docs.easypost.com/docs/trackers) about every ten minutes. Signed-in buyers can see updates at `/orders` and on the individual order. For faster updates, configure an EasyPost test webhook at the public HTTPS path `/webhooks/easypost` and set the same independent secret in `EASYPOST_WEBHOOK_SECRET`. Preserve the request path, raw JSON and [V2 signature headers](https://support.easypost.com/hc/en-us/articles/39826034964237-Webhook-HMAC-Validation). Leaving the secret empty disables the webhook while polling continues.

Run `npm run verify:easypost --workspace=@afrimart/backend` on Node 24 with a local database and an EasyPost test key. The verifier uses the first configured origin by default. Pass `-- STORE_ID` to select another. It uses a temporary seller, a simulated Stripe payment and an Austin test destination. It issues one EasyPost sandbox label, drops the first purchase response to exercise recovery, checks the PDF and tracker, simulates signed delivery events locally and cleans up the temporary database rows.

Seller registration starts at `http://localhost:3001/onboarding`. Staff use the operations console's Onboarding tab to create a store, issue an invitation, record a kit and approve a seller. Set `NEXT_PUBLIC_MERCHANT_URL` in the ops app for invitation links when deploying. Self-service stores get a provisional active hub; staff confirm or change it before launch. Phone verification does not grant seller approval. The migration requires existing store sessions to sign in again so verification can be recorded; buyer and staff sessions are unchanged.

Sellers who choose filming can open shelf capture from registration or the merchant Camera tab. Each saved shelf survives a reload. Run `npm run e2e:shelves` with the backend and merchant app running to exercise capture and re-filming in Chrome with a synthetic camera.

Run `npm run e2e:catalogue` with the backend and merchant app running locally. The test uses recorded vision and embedding responses, a temporary seller, and Chrome. Finishing shelf capture queues the extraction job. The backend worker processes queued captures when `SHELF_EXTRACTION_ENABLED=yes`. Configure the two provider keys, model identifiers, per-token pricing in USD per million tokens, and the per-store daily budget in cents using the backend environment example. Restart the backend after changing these settings. Confirm permission to send private shelf images before enabling live reading.

Run `npm run verify:onboarding --workspace=@afrimart/backend` for database-backed registration and approval checks. With the backend, merchant app and ops app running and dev staff seeded, `npm run e2e:onboarding` clicks through both registration paths in Chrome. These checks use temporary stores and local SMS capture; immutable audit entries remain. Browser screenshots go to `tmp/onboarding-qa/`. For alternate ports, set `MERCHANT_URL` and `OPS_URL` when running the browser check and `NEXT_PUBLIC_MERCHANT_URL` on the ops app. `AFRIMART_NEXT_DIST_DIR=.next-onboarding` selects an isolated Next build directory for the merchant and ops dev servers.

Validation commands: `npm run typecheck`, `npm test`, and the database-backed `verify:*` scripts in `services/backend/package.json`. Unit tests do not establish that live provider integration works.

### Order email

Buyers receive order confirmations, declines, cancellations, shipping and delivery updates, and receipts after a refund succeeds. In the merchant app, open the AfriMart support thread and expand **Order emails**. Verify a separate address with the emailed code to receive updates for your store. You can change it or turn it off there. Stripe payout details are independent.

Apply backend migrations and regenerate Prisma before starting the backend. In local development, open `services/backend/.mail/` for HTML messages and verification codes. Treat this directory as private. For an isolated check on local PostgreSQL, run `npm run verify:email --workspace=@afrimart/backend`. It creates and removes a temporary schema, uses simulated refunds and prints a local preview gallery path. No provider keys are needed.

To enable external delivery for both sign-in codes and order emails, configure `RESEND_API_KEY`, a verified `EMAIL_FROM` sender, and `EMAIL_ENABLED=yes` in the backend environment. Set `BUYER_APP_URL` and `MERCHANT_APP_URL` to the public HTTPS origins for the email links and restart the backend. Review pending messages before enabling delivery. The backend retries failed order emails with increasing delays for up to eight attempts, using the same [Resend idempotency key](https://resend.com/docs/dashboard/emails/idempotency-keys) for each attempt. Delivery is disabled outside development unless explicitly enabled.

Merchant order alerts queue one fallback text per store and order when push is unavailable or fails. The backend worker retries temporary SMS failures while a parcel still awaits the seller. Development texts go to the local SMS directory. Run `npm run verify:merchant-alerts --workspace=@afrimart/backend` against a migrated local database with a hub to exercise the fallback using test senders.

To enable browser push, apply the backend migrations and generate a stable signing pair with `npx web-push generate-vapid-keys`. Set `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and a contact URI in `VAPID_SUBJECT` in the backend environment. Restart the backend. On HTTPS or localhost, a signed-in seller can choose **Enable order alerts on this device** in Orders and grant notification permission. On iPhone, open the installed home-screen app first. Opt-out is per device. Signing out or letting the session expire stops new alerts for that session. Rotating the key pair requires sellers to reconnect their devices.

Finance can release eligible seller payouts from Reconciliation. Positive payouts require a Stripe test key, a connected seller account with transfers enabled, and sufficient sandbox funds. If confirmation is interrupted, use **Check transfer** on the same payout. AfriMart checks the original transfer before sending a seller notice.

US sellers open **Messages → AfriMart → Set up payouts** in the merchant app. Stripe collects the seller’s details in its test environment. The app checks the account on return and offers **Continue setup** when Stripe still needs information. Set `MERCHANT_APP_URL` to the merchant origin for Stripe’s return and refresh links. Local development uses `http://localhost:3001`.

Buyer checkout collects the server-quoted USD total through Stripe hosted Checkout in test mode. Set `BUYER_APP_URL` to the buyer origin for Stripe's return link. Forward `checkout.session.completed` and `checkout.session.expired` to the same platform webhook as refunds. Completion creates the order and seller alerts. Expiration releases the reserved stock.

**Verify checkout through delivery**

With the buyer app running at `http://localhost:3000`, run `npm run verify:checkout --workspace=@afrimart/backend`. Use Node 24, Chrome, the Stripe CLI, a migrated development database, a Stripe test secret key, and the EasyPost pilot configuration above. The command uses a temporary buyer, seller and single-unit listing. It expires an unpaid Stripe Checkout session and checks stock recovery, then fills hosted Checkout with a [Stripe test card](https://docs.stripe.com/testing). It checks the payment amount, webhook delivery, duplicate processing, seller label and buyer tracking. Carrier delivery scans are simulated locally. The generated payment and label remain visible in the respective sandboxes.

The test forwards only its own session IDs to an isolated local API and uses the CLI signing secret in memory. It leaves the normal backend configuration unchanged. For ongoing local forwarding, run `npm run stripe:listen --workspace=@afrimart/backend` alongside the backend. It uses the Stripe CLI with the configured test key and a loopback-only port. It handles completed and expired test checkouts and refund events for matching local payments. Stop it with Ctrl+C. This command leaves your saved webhook secret untouched. Use the platform endpoint for deployed webhooks.

### Stripe Connect finance check

Run `npm run verify:finance --workspace=@afrimart/backend` with Node 24, the Stripe CLI, a Stripe test key, and a local PostgreSQL database with permission to create schemas. The local AfriMart Sandbox Payout Seller must have a matching Stripe account with active transfers. The check uses [Stripe’s instant-availability test card](https://docs.stripe.com/testing#available-balance) so the orders can fund the refunds and transfer during the same run.

The check uses an isolated schema, a fixed shipping quote and two test card payments. It checks commission on merchandise, the order fee, the delivery hold and a full refund before release. It then simulates the end of the hold, transfers the second seller share once, and checks a platform-funded $5 refund. Signed Stripe events confirm both refunds. Notifications use test senders. The check removes its temporary schema on exit. Stripe keeps the test transactions. This verifies a Connect balance transfer only, with no bank payout.

### Two-seller sandbox order

Run `npm run verify:multi-seller --workspace=@afrimart/backend` with the finance and hosted Checkout prerequisites above, at least $40 available in Stripe test funds, and one configured EasyPost test origin. The second test recipient must have active transfers and Stripe metadata `afrimart_store_id=afrimart-multi-seller-sandbox-b` and `purpose=afrimart_multi_seller_test`. Both test stores ship from the first configured origin.

The verifier expires a reservation, checks both stock counts, pays for a $40 basket plus shipping and tax in Chrome, and checks each seller's label and tracking permissions. It uses two EasyPost test PDFs, fixture packing photos and locally signed historical scans to exercise staggered deliveries and payout eligibility. It checks each Connect transfer against the correct seller, one order fee and the buyer total. It removes its isolated database schema. Test transactions and labels remain visible in the provider sandboxes.

### Cancellations and seller declines

A seller decline releases that parcel's reserved inventory. Finance reviews the goods, saved freight and cold-pack costs, and a proportional share of the order's tax. For older orders missing parcel costs, freight is allocated by merchandise value and packaging across cold parcels. Cancelling an unshipped order replaces open parcel reviews with one review for the remaining buyer charge. Once a parcel has shipped, Operations must handle the affected parcel separately on a split order.

Only Finance can approve a refund. A confirmed refund removes unearned amounts from unpaid seller payouts. AfriMart covers the balance. Commission and fee totals in reconciliation remain gross figures before refunds. These reviews do not count towards the buyer's claim frequency.

Run `npm run verify:multi-refunds --workspace=@afrimart/backend` with the same test recipients and EasyPost origin. The verifier uses a temporary database schema, a local checkout session, two Stripe sandbox card payments, real signed refund events, an EasyPost test label and a simulated historical delivery scan. It checks that a decline followed by cancellation cannot be refunded twice and that a partial refund leaves the fulfilling seller's transfer intact. No browser is needed for this check.

Finance refund approval uses the linked USD Stripe sandbox payment. A retry checks Stripe for the same claim before creating a refund. The backend records a successful Stripe receipt and queues the buyer notice together. Forward `refund.created`, `refund.updated`, `refund.failed` and `charge.refunded` to `/webhooks/stripe/refunds` for asynchronous confirmations and reconciliation.
