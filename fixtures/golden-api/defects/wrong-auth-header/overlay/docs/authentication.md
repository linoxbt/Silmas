# Authentication

Every request must be authenticated with your secret API key.

## Sending your key

Send the key in the `X-Api-Key` header:

```http
X-Api-Key: sk_test_EXAMPLE_KEY_0000
```

```ts
const res = await fetch("https://api.acme.example/v1/customers", {
  headers: { "X-Api-Key": process.env.ACME_API_KEY },
});
```

Requests without a valid key fail with `401 Unauthorized`.

## Test and live keys

Test keys start with `sk_test_` and never move real money. Live keys start with `sk_live_`.
