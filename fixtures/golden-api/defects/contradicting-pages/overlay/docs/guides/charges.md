# Charges

A charge moves money from a customer's payment method.

## Create a charge

`POST /v1/charges` takes:

| Field | Required | Description |
|---|---|---|
| `amount` | yes | Amount in the currency's major unit, as a decimal. 25.00 means $25.00. |
| `currency` | yes | Lowercase three-letter code: `usd`, `eur` or `gbp`. |
| `customer` | yes | The customer ID (`cus_...`). |
| `payment_method` | no | A payment method attached to the customer. Defaults to the most recent one. |
| `description` | no | Free text shown on the receipt. |

## Idempotent requests

Send an `Idempotency-Key` header with a unique value to retry a charge safely. A retried request with the
same key returns the original charge instead of charging twice.

## Retrieve a charge

`GET /v1/charges/{charge_id}` returns a charge. Charge IDs start with `ch_`.
