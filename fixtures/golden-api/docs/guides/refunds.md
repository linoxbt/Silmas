# Refunds

Refund all or part of a charge.

## Create a refund

Create a refund with `POST /v1/refunds`, passing the charge ID in `charge`:

```ts
await fetch("https://api.acme.example/v1/refunds", {
  method: "POST",
  headers: {
    Authorization: `Bearer ${process.env.ACME_API_KEY}`,
    "Content-Type": "application/json",
  },
  body: JSON.stringify({ charge: chargeId }),
});
```

## Partial refunds

To refund part of a charge, add `amount` in the smallest currency unit. Omit it to refund the full charge.
