# Authentication

Every request must be authenticated with your secret API key.

## Sending your key

Send the key as a bearer token in the `Authorization` header:

```http
Authorization: Bearer sk_test_EXAMPLE_KEY_0000
```

```ts
const res = await fetch("https://api.acme.example/v1/customers", {
  headers: { Authorization: `Bearer ${process.env.ACME_API_KEY}` },
});
```

Requests without a valid key fail with `401 Unauthorized`.

## Test and live keys

Test keys start with `sk_test_` and never move real money. Live keys start with `sk_live_`.
