# Errors

Errors return a JSON body of the form `{ "error": { "type": "...", "message": "..." } }`.

| Status | Meaning |
|---|---|
| 400 | The request was invalid, for example a missing required field. |
| 401 | No valid API key was provided. |
| 404 | The resource does not exist. |
| 429 | Too many requests. Retry with exponential backoff. |
