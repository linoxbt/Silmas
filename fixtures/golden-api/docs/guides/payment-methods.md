# Payment methods

A payment method is a card attached to a customer.

## Attach a payment method

Attach a payment method to an existing customer with
`POST /v1/customers/{customer_id}/payment_methods`, passing the payment method ID in `payment_method`:

```ts
await fetch(`https://api.acme.example/v1/customers/${customerId}/payment_methods`, {
  method: "POST",
  headers: {
    Authorization: `Bearer ${process.env.ACME_API_KEY}`,
    "Content-Type": "application/json",
  },
  body: JSON.stringify({ payment_method: "pm_test_visa" }),
});
```

## Test payment methods

In test mode use `pm_test_visa` for a card that always succeeds and `pm_test_declined` for one that is
always declined.
