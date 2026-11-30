# Spec Delta

## ADDED Requirements

### Requirement: Log unexpected errors without request content

The site's catch-all error handler SHALL write one structured log line for each unexpected error, with the method, the route pattern, the error's name and its typed code when it has one. The line SHALL hold no request body, no query values, no error message text and no header other than the request's own identifier.

#### Scenario: A route throws

- **WHEN** a route throws an error whose message holds a repository URL
- **THEN** the visitor gets the fixed 500 copy and the log line names the route and the error type without the URL

### Requirement: Send security headers on every response

Every hosted response SHALL carry a content security policy that allows only the site's own scripts, styles, fonts, images and connections plus Cloudflare Turnstile, `frame-ancestors 'none'`, `Strict-Transport-Security` with a one-year max age and `X-Frame-Options: DENY`. The local development server SHALL omit the policy so hot reload works.

#### Scenario: A report page

- **WHEN** a visitor opens `/r/<id>` on the hosted site
- **THEN** the response carries the content security policy, HSTS and the frame options, and the page and its live log still work
