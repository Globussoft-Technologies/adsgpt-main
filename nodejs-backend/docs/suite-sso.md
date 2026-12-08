# AdsGPT Base64 username login

Browser link:

```text
https://<frontend>/loginpage/cGFsbGFkaXVtbW9udGhseQ==
```

The same path on the backend redirects to the frontend using the existing backend `FRONTEND_URL` setting:

```text
https://<backend>/loginpage/cGFsbGFkaXVtbW9udGhseQ==
```

The example decodes to `palladiummonthly`. Encode actual usernames as UTF-8 Base64 and URL-encode the path segment; Base64url is also supported.

The frontend calls `GET /adsgpt/loginpage/:encodedUsername` using its existing `VITE_SOCKET_URL`. The backend decodes the username, checks the account and active subscription through aMember, syncs the existing profile/credit data and returns the normal AdsGPT JWT. The browser sets the existing access-token cookie, clears legacy login/password cookies and navigates to `/adstudio`. Existing sessions are replaced directly. Refresh and sockets use the existing login path.

No new client secret, SSO feature flag, handoff code, or MongoDB collection is required. Existing aMember, JWT, database and frontend URL settings remain necessary. The earlier one-time-code routes and configuration are removed. The new Base64 route is public; existing login routes retain their upstream behavior.

Base64 is reversible encoding. Anyone who knows an active username can construct a login URL and sign into that account. This flow does not verify the caller's identity or IP.

Deploy both frontend and backend over HTTPS. Configure the frontend host to serve the SPA at `/loginpage/*`. API responses use no-store/no-referrer. Do not capture login response bodies or JWTs in monitoring. Verify a real active account, expired/unknown accounts, browser refresh, socket access and replacing an existing session in staging.

Validation: `node --test --test-isolation=none test/usernameLogin.test.js`. Frontend build requires installed dependencies (`npm ci`, then `npm run build`).
