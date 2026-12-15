# Refunds

Refund all or part of a charge.

## Create a refund

Refund a charge with `POST /v1/charges/{charge_id}/refund`:

```ts
await fetch(`https://api.acme.example/v1/charges/${chargeId}/refund`, {
  method: "POST",
  headers: { Authorization: `Bearer ${process.env.ACME_API_KEY}` },
});
```

## Partial refunds

To refund part of a charge, add `amount` in the smallest currency unit. Omit it to refund the full charge.
