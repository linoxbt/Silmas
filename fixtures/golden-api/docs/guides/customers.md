# Customers

A customer represents a person or business you charge. Create a customer before you attach payment methods
or create charges.

## Create a customer

Send the customer's name and email to `POST /v1/customers`. The name goes in the `customer_name` field;
both `customer_name` and `email` are required.

```ts
const res = await fetch("https://api.acme.example/v1/customers", {
  method: "POST",
  headers: {
    Authorization: `Bearer ${process.env.ACME_API_KEY}`,
    "Content-Type": "application/json",
  },
  body: JSON.stringify({ customer_name: "Ada Lovelace", email: "ada@example.com" }),
});
const customer = await res.json(); // { id: "cus_...", customer_name, email, created }
```

The response contains the new customer's `id`, which starts with `cus_`. Keep it: every other customer
operation takes it.

## Retrieve a customer

Fetch a single customer with `GET /v1/customers/{customer_id}`.

## Update a customer

Change the name or email with `PATCH /v1/customers/{customer_id}`. Send only the fields you want to change:
`customer_name`, `email` or both.

## Search by email

Find customers by email with `GET /v1/customers/search?email=ada@example.com`. The result is a page of
customers in the same shape as the list endpoint.

## List customers

`GET /v1/customers` returns customers in pages. See [Pagination](pagination.md).

## Delete a customer

`DELETE /v1/customers/{customer_id}` permanently deletes a customer. This cannot be undone.
