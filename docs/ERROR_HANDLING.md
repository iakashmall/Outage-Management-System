# Error handling: what the caller is told, and where the reason is logged

Every error in the OMS ends in one of the places below. Each one gives the caller a clear answer and writes down **why** it happened, so a developer can explain any failure from the logs.

## Backend: one handler for every route error

`backend/src/routes/errors.js` receives every error a route throws or rejects with. `express-async-errors` forwards async errors to it.

- `classifyError()` decides the answer.
- `describeError()` writes the reason as one log line.

| What went wrong | Example | Status | `reason` in the JSON body | Log line |
|---|---|---|---|---|
| Value Postgres cannot store or read (class 22) | `invalid input syntax for type timestamp with time zone: "x"`, `value too long for type character varying(5)` | 400 | `invalid_value` | `[request refused]` (warning, no stack) |
| NUL (`\u0000`) in text | pg protocol error 08P01 | 400 | `invalid_value` | `[request refused]` |
| Required field missing (23502) | `name is required` | 400 | `missing_value` | `[request refused]` |
| CHECK constraint (23514) | `value not allowed (rule par_n_check)` | 400 | `not_allowed` | `[request refused]` |
| Duplicate (23505) | `a record with the same name already exists` (the other record's value is never shown) | 409 | `duplicate` | `[request refused]` |
| Reference to a missing record (23503) | `par_id refers to a record that does not exist` | 409 | `missing_reference` | `[request refused]` |
| Record still in use (23503 on delete) | | 409 | `still_referenced` | `[request refused]` |
| `db.one()` found no row | | 404 | `not_found` | `[request refused]` |
| Deadlock or serialization failure (40P01, 40001) | | 503 + `Retry-After` | `retry` | `[db busy]` |
| Statement or lock timeout (57014, 55P03), pool full | | 503 + `Retry-After` | `db_busy` | `[db busy]` |
| Database down or restarting (08xxx, 53xxx, 57P0x) | | 503 + `Retry-After` | `db_unavailable` | `[db unavailable]` |
| Service unreachable (ECONNREFUSED, ENOTFOUND, …) | | 503 + `Retry-After` | `service_unavailable` | `[service unavailable]`, with `target=host:port` |
| Null value (`TypeError: Cannot read properties of undefined`) | | 500 | `internal` | `[unhandled route error]` + stack, `kind=code-bug` |
| Wrong SQL (class 42: unknown table or column, syntax) | | 500 | `internal` | `[unhandled route error]` + stack, `kind=sql-bug` |
| Anything else | | 500 | `internal` | `[unhandled route error]` + stack |

Every body also carries `requestId`, and the user sees its first 8 characters as `(ref …)`.

Example log line:

```
[request refused] 3f2a… POST /api/incidents/INC-1/messages user=op1 400 kind=bad-input code=08P01
  msg="invalid message format" sql="INSERT INTO messages (…) VALUES (…)"
```

Find it with:

```
docker compose logs oms-backend | grep <ref>
```

The fields: `kind` is the category, `code` is the Postgres SQLSTATE or Node error code, then `detail`, `table`, `column` and `constraint`. `sql` holds the first 300 characters of the failing query; pg-promise attaches it to the error. The SQL is never sent to the caller.

**Writing a route:**

- **Validation errors:** throw a plain `Error` with a message for the user, or answer 400 yourself.
- **Database errors:** don't catch them only to answer 500. Let them reach the handler, which gives the right status and logs the reason.
- **Background work that must not stop anything:** don't write `.catch(() => {})`. Write `.catch(quietFailure('area.task'))`. It resolves to `undefined` the same way but logs why, once per 10 minutes for a repeated failure.

**Process level** (`backend/src/index.js`): `unhandledRejection` and `uncaughtException` are logged as `[fatal]` with the same fields. During startup they exit with code 1 so the container restarts.

## Web app: errors are sent to the backend log

`frontend/src/lib/errorReport.js` sends web app errors to `POST /api/web-errors`. Each one is logged as `[web-app-error] {"user":…, "where":"incidents:render", "message":"TypeError: …", "stack":…}`. The `where` field starts with the screen name.

What gets sent:

- **A screen crash:** `ScreenBoundary` shows its message and reports the error with React's component stack.
- **A crash outside a screen** (header, navigation): `RootBoundary` in `main.jsx` shows "Reload" instead of a blank page.
- **Errors in click handlers, timers, and promises without a `.catch`:** caught by the global `error` and `unhandledrejection` handlers.
- **Background loads:** use `.catch(quiet('screen.what'))`, not `.catch(() => {})`. The error shows in the browser console and is reported.

What is not sent: 5xx answers (the backend has already logged them, with the request ID), 401 (the sign-in redirect handles it), and lost connections. Repeats are counted rather than sent again, and a page sends at most 200 different errors per session.

## Crew app

The crew app does the same through `src/lib/errorLog.js`: errors are stored on the phone and uploaded to `POST /mobile/crews/:id/app-errors`. They show in the backend log as `[crew-app-error]`.
