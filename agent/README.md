# Bailey on WhatsApp and iMessage

The doors: Meta's WhatsApp Cloud API webhook and Photon's signed webhooks for
iMessage and WhatsApp, who is talking, the model, and the commerce tools behind
them. It is a Node service beside `commerce/` and calls the commerce API with a
key, exactly as the MCP door does — the tools the model gets are read from
commerce's own MCP registry (`MCP_TOOLS`), so the doors cannot drift apart.

Either channel can run alone or both together: WhatsApp Cloud API is on when
`WHATSAPP_CLOUD_*` is set, Photon when `PHOTON_*` is set. Both feed the same
person, session, link policy and commerce tools.

## What happens to a message

1. Meta posts the webhook. `X-Hub-Signature-256` is checked against the raw body
   with `WHATSAPP_CLOUD_APP_SECRET`; a body that is not signed is refused with 401
   before anything reads it. Meta gets its 200 at once.
2. The message id is claimed in Postgres (`wa_messages`): a redelivery is not a
   second message and never buys twice.
3. The number opens the 24-hour window (`wa_sessions.last_inbound_at`) and gets a
   typing bubble.
4. The number is resolved to an account: `wa_people` first, then Clerk — the
   Clerk user that already carries the number as a phone number, or a new one with
   `external_id = wa:<wa_id>`. Its id is the `user_ref` every commerce call is
   filed under.
5. The model runs with the commerce tools (`agent/src/agent/loop.ts`). It never
   sees a step link: any `approval_url`, `add_card_url`, `verification_url`,
   `connect_url`, `page_url` or `limits_url` a tool result carries is lifted out,
   sent to the person as its own message straight away, and replaced with
   `link_sent: true` (`agent/src/agent/links.ts`). A link the model retypes anyway
   is stripped from its words before they go out.
6. The answer is sent in WhatsApp-sized pieces (4096 characters) and the whole
   exchange is kept as the session for the next message. One person's messages are
   handled in order, one at a time (`PersonQueue`); two people never wait on each
   other.

## What happens to a Photon message

1. Photon posts `message.received` to `/photon/webhook`. The Standard Webhooks
   signature (`webhook-id`, `webhook-timestamp`, `webhook-signature`) is checked
   against the raw body with `PHOTON_WEBHOOK_SECRET`, and a timestamp more than
   five minutes off is refused; a body that is not signed gets 400 before
   anything reads it. Photon gets its 200 at once.
2. Only a one-to-one Space is read: a group Space is refused before any turn, so
   no approval or identity link is ever posted where other people can see it.
   The event must name this project (`data.projectId`) and this agent user
   (`receivedBy.id` = `PHOTON_SENDER_ID`): without the pin another agent user in
   the same project would be answered as this one, so Photon is not configured
   without it. A WhatsApp-only deployment sets no `PHOTON_*` variable and never
   reads it. Reactions, attachments and other non-text messages are ignored —
   only text becomes a turn.
3. The message id is claimed in Postgres (`wa_messages`): a redelivery is not a
   second message and never buys twice.
4. The person is resolved to an account under the alias
   `photon:<platform>:<handle>` (for example `photon:imessage:+14155550123`),
   with the platform limited to `imessage`/`whatsapp` and the handle normalized
   (strict E.164 phone, or lower-case iMessage email). It is the same Clerk
   `user_ref` every commerce call is filed under, so a person who wrote on
   WhatsApp Cloud API before keeps their card, limits and history. A Clerk
   account is merged into only when its phone number is verified there.
5. The model runs with the commerce tools and the same link policy as WhatsApp:
   step links leave as their own message, the model never sees the URL.
6. The answer goes back into the same Space as the agent user that received it
   (`spaceId` = `space.id`, `senderId` = `receivedBy.id`), with an idempotency
   key per message (`reply-<id>-<n>`, and `fallback-<id>-<n>` for the error
   line so it never collides with the reply). A typing signal goes first where
   the channel shows one.

## What is not in this service

- No approvals: nothing here can approve a purchase, and no link is opened by the
  service.
- No proactive messages yet: the outbound client sends free-form text and
  templates, and the window rule (`agent/src/whatsapp/window.ts`) says when a
  template is required, but the commerce webhooks that would trigger an order
  update message are not wired to this service yet.
- No media: a photo, voice note or reaction is ignored (no turn, no reply).

## Env

| Variable | Needed | What it is |
| --- | --- | --- |
| `WHATSAPP_CLOUD_PHONE_NUMBER_ID` | for WhatsApp | The number id digits Meta shows for the sender. |
| `WHATSAPP_CLOUD_ACCESS_TOKEN` | for WhatsApp | Cloud API access token. |
| `WHATSAPP_CLOUD_APP_SECRET` | for WhatsApp | Meta app secret; the webhook signature is checked against it. |
| `WHATSAPP_CLOUD_VERIFY_TOKEN` | for WhatsApp | Echoed back when the webhook is subscribed. |
| `WHATSAPP_CLOUD_API_VERSION` | no | Graph API version, default `v22.0`. |
| `WHATSAPP_CLOUD_GRAPH_URL` | no | Default `https://graph.facebook.com`; tests point it at a local server. |
| `PHOTON_PROJECT_ID` | for Photon | The Photon 2.0 project id, `pho_prj_…`. |
| `PHOTON_API_KEY` | for Photon | Project API key `pho_sk_…` (or account service key `pho_ask_…`) with `project:read`, `project:write` and `platforms:write`. |
| `PHOTON_WEBHOOK_SECRET` | for Photon | The webhook destination's `whsec_…` signing secret. |
| `PHOTON_API_BASE` | no | Default `https://api.photon.codes/v1`; tests point it at a local server. |
| `PHOTON_SENDER_ID` | for Photon | Our agent user id in Photon (`receivedBy.id`); an event naming another agent user is refused, so it is required whenever Photon is configured. |
| `PHOTON_API_VERSION` | no | Default `2026-07-01`. |
| `COMMERCE_API_URL` | yes | The commerce API base URL (the same one the MCP server takes). |
| `COMMERCE_API_KEY` | yes | A commerce developer key (20+ characters). Calls this service makes are counted as `bailey`. |
| `CLERK_SECRET_KEY` | yes | Clerk Backend API key, for minting or finding the person's account. |
| `CLERK_API_BASE` | no | Default `https://api.clerk.com/v1`. |
| `AGENT_DATABASE_URL` | no | A `postgres://` URL, or a local path for PGlite. Default `.bailey-agent/agent.db`. |
| `AI_BASE_URL`, `AI_API_KEY`, `AI_MODEL` | yes | The OpenAI-compatible chat endpoint and model. |
| `AGENT_MAX_STEPS` | no | Tool rounds per message, default 8. |
| `AGENT_MODEL_TIMEOUT_MS` | no | Per-call model timeout, default 90000. |
| `AGENT_HOST`, `AGENT_PORT` | no | Default `127.0.0.1:8080`. The Docker image sets `0.0.0.0:8080`. |
| `AGENT_PUBLIC_URL` | for templates | Where `/a/{token}` lives; the URL button in link templates is `${AGENT_PUBLIC_URL}/a/{{1}}`. |
| `COMMERCE_SOLANA_ENABLED` | no | Off, matching commerce: the prompt says only Base is in use. |

## Run

```sh
node --test --test-concurrency=1 "test/*.test.ts"   # tests (PGlite in-memory)
npx tsc --noEmit -p .                                # typecheck (needs commerce/node_modules)
node scripts/serve.ts                                # boots on AGENT_HOST:AGENT_PORT
```

`agent/node_modules` can be a symlink to `../commerce/node_modules` in a local
checkout — the service itself has no runtime dependencies of its own; tests use the
commerce package's `PGlite` and the typecheck uses its `typescript`.

## Templates

`agent/src/whatsapp/templates.ts` holds the seven utility templates and the one
marketing template the launch plan names, with sample values. Link templates
carry a URL button pointing at `/a/{{1}}`, our redirect: WhatsApp buttons take a
dynamic suffix, never a whole URL, so the real link sits behind a token stored in
`wa_links`. `templateSubmission(name, publicUrl)` returns the JSON Meta's template
API takes, and `AGENT_PUBLIC_URL=https://… node scripts/templates.ts` prints all of
them ready to submit. Submitting and getting them approved is an operator step.

## Photon setup (iMessage and WhatsApp, 25-person pilot)

Photon's Free plan includes 25 shared iMessage assignments and 25 shared
WhatsApp assignments per project; Pro raises both to 100, and dedicated lines
(one number anyone can text, no invitation) start on Business. That is the
25-person test: each tester gets a shared number, texts it first, and Bailey
replies in that chat.

1. Create a project at `app.beta.photon.codes` and an API key with
   `project:read`, `project:write` and `platforms:write`. Set
   `PHOTON_PROJECT_ID` and `PHOTON_API_KEY`.
2. Register the webhook destination and store the signing secret it returns once:

   ```sh
   PHOTON_PROJECT_ID=pho_prj_… PHOTON_API_KEY=pho_sk_…      node agent/scripts/photon-webhook.ts https://<agent-host>/photon/webhook bailey
   # → signing secret: whsec_…  → set PHOTON_WEBHOOK_SECRET
   ```
3. Give each tester a line (iMessage by default, or `whatsapp`):

   ```sh
   PHOTON_PROJECT_ID=pho_prj_… PHOTON_API_KEY=pho_sk_…      node agent/scripts/photon-assign.ts +14155550123 imessage
   # → assigned number: +14155550188
   ```

   Send them that number and ask them to text it from the same phone number or
   Apple Account email. Photon only routes their messages after that first text
   (`optIn.state: received`); the agent can then reply in the Space.
4. Start the service with the `PHOTON_*` env above. `GET /healthz` lists the
   channels that are on.

## Deployment

`agent/Dockerfile` builds the service with the commerce package's dependencies,
because it imports the commerce source directly. The service needs its own
Postgres (or `AGENT_DATABASE_URL` pointing at one), its own env above, and a
public HTTPS webhook: `https://<host>/whatsapp/webhook` subscribed in Meta's app
settings, and `https://<host>/photon/webhook` registered as a Photon destination
for `message.received`.
