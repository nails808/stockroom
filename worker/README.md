# Stockroom licence worker

Cloudflare Worker that enforces Stockroom's paid licensing. Stockroom costs
$15 on Gumroad; Gumroad generates a unique license key (serial) per sale and
emails it to the buyer, so serials are unguessable and never shared between
buyers. This worker verifies a serial against Gumroad and binds it to
exactly one computer (machine ID) in Workers KV. A second computer needs a
second serial, unless the first one is deactivated.

Only SHA-256 hashes of serials are stored in KV, with the bound machine ID
and activation/last-seen timestamps.

## Endpoints

All endpoints are `POST` with a JSON body `{ "serial": "...", "machineId": "<64 hex chars>" }`
and return `{ "ok": true }` or `{ "ok": false, "code": "...", "message": "..." }`.

| Endpoint      | Behaviour |
|---------------|-----------|
| `/activate`   | Verifies the serial with Gumroad, then binds it to `machineId`. `409 bound` if already linked to another computer. |
| `/validate`   | Verifies the serial with Gumroad (catches refunds/chargebacks) and confirms it is still bound to `machineId`. |
| `/deactivate` | Releases the binding so the serial can move computers. Requires the serial and the bound `machineId` to match. |

The debug/test serial (secret `TEST_SERIAL`) is accepted on any machine,
unlimited times, and is never bound in KV. It only exists as this worker
secret (plus optionally `STOCKROOM_DEV_SERIAL` in unpackaged local builds);
it is never shipped in the app.

Basic rate limiting (30 requests/minute/IP, best-effort per isolate) and
generic error messages limit serial-guessing oracles. CORS is not enabled:
only the Electron main process calls this worker.

## Gumroad setup (required, dashboard)

Product: https://nails808.gumroad.com/l/qlvxo (permalink `qlvxo`,
product ID `eDzV7I4DbeO5UotbUoi8_Q==`, price $15).

1. Connect a payment method on Gumroad and publish the product (it is a
   draft until then; nobody can buy it).
2. Enable license-key generation on the product: Gumroad dashboard >
   Products > Stockroom > Content > insert/enable the **License key**
   block ("Generate a unique license key per sale"). Without this, buyers
   receive no serial. Confirm the product ID shown in that block matches
   `GUMROAD_PRODUCT_ID` in `wrangler.toml`.
3. Each buyer then automatically receives their unique serial by email and
   on their Gumroad receipt/library page. No manual sending is needed.

Verification uses `POST https://api.gumroad.com/v2/licenses/verify` with
`product_id`, `license_key` and `increment_uses_count=false` (so routine
revalidation does not burn Gumroad's uses count). Refunded, chargebacked or
lost-dispute purchases are treated as invalid even though Gumroad still
returns `success: true` for them.

## Deploy

```sh
cd worker
npm install -g wrangler   # or use npx wrangler
npx wrangler login
npx wrangler kv namespace create LICENSES
# paste the printed namespace id into wrangler.toml
npx wrangler secret put TEST_SERIAL   # paste Bobby's test serial
npx wrangler deploy
```

`wrangler deploy` prints the worker URL
(`https://stockroom-licence.<account>.workers.dev`). Put that URL into
`LICENCE_WORKER_URL` in `src/main/licence.ts` and rebuild the app.

## Notes / limitations

- KV is eventually consistent: two simultaneous activations of the same
  serial on different machines could both win in a rare race. Acceptable
  for a $15 app; the loser is caught on next validation.
- Deactivation is authorised by knowledge of serial + bound machine ID.
  Anyone with the serial alone cannot release or steal a binding.
- If a buyer loses access to their old computer, delete their KV entry
  (`npx wrangler kv key list --binding LICENSES`, then delete the key) to
  free the serial manually.
