# contact-mailer

Sends the «Work with me» form of rgment.dev by email. `functions/api/contact.js` validates the form, checks Turnstile and hands the message to this Worker through a service binding; the Worker signs in to the domain's mailbox at Migadu and sends it over SMTP with TLS.

It has no public URL (`workers_dev` and `preview_urls` are off): only the Pages project reaches it.

## Set up

1. In Migadu, have rgment.dev active and a mailbox on it that sends the messages.
2. Deploy from this folder: `npx wrangler deploy`.
3. Add its secrets, so no address or password is written in the repo:
   - `npx wrangler secret put CONTACT_FROM`: the address of that mailbox, which is also its SMTP user.
   - `npx wrangler secret put SMTP_PASSWORD`: the password of that mailbox.
   - `npx wrangler secret put CONTACT_TO`: the address that receives the messages. It can be the same one.
4. In the Pages project `rgdevment`, under Settings > Bindings, add a service binding named `MAILER` to `rgment-contact-mailer`, and a secret `TURNSTILE_SECRET` with the Turnstile widget's secret key.
5. In the GitHub repository, add the variable `TURNSTILE_SITE_KEY` with the widget's site key, so the build shows the form.

Until all of that is in place, the form says it is not available yet and the build does not fail.

Keep Rocket Loader and other features that rewrite HTML off for rgment.dev: its Content-Security-Policy allows inline scripts only by their build-time hash.
