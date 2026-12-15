# Customers

A customer represents a person or business you charge. Create a customer before you attach payment methods
or create charges.

## Create a customer

Create a customer by sending their name and email to /v1/customers. Both the name and the email are
required, and the API returns the new customer with an `id` that starts with `cus_`.

Keep the ID: every other customer operation takes it.

## Retrieve a customer

Fetch a single customer with `GET /v1/customers/{customer_id}`.

## Update a customer

Change the name or email with `PATCH /v1/customers/{customer_id}`. Send only the fields you want to change.

## Search by email

Find customers by email with `GET /v1/customers/search?email=ada@example.com`. The result is a page of
customers in the same shape as the list endpoint.

## List customers

`GET /v1/customers` returns customers in pages. See [Pagination](pagination.md).

## Delete a customer

`DELETE /v1/customers/{customer_id}` permanently deletes a customer. This cannot be undone.
