# Project Reset

The web app for GrowLikeVines' Project Reset, Ellis Vine's 28 day coaching programme. Clients sign up with an onboarding form, Ellis assigns their daily steps, protein and water targets, and they work through each day in three parts: the Morning shift, the Day and the Evening shift. Ellis gets an overview of every client.

## What's in the repo

| Path | What it is |
| --- | --- |
| `public/index.html` | The live app. Everything the browser loads is in this one file. |
| `public/_headers` | Security headers. |
| `src/worker.js` | The Cloudflare Worker: serves `public/` and sends `/api/*` to the server code. |
| `src/api.js` | The server: logins, sign-ups, saving logs and the coach tools. |
| `wrangler.jsonc` | Worker settings, including the D1 database binding. |
| `prototype/index.html` | The old clickable prototype with sample clients, kept for reference. It isn't deployed. |

All data lives in a Cloudflare D1 database. The tables are created automatically the first time the app runs.

## How it works

1. **Sign-up.** A new client opens the app and chooses "Start your onboarding form". It has two tabs. **Basics:** basic information, stats (lbs, ft and in, waist), photos (clothed required; front, side and back optional), day in the life (7 day steps screenshot or average, water, wake and bed times, social media screen time screenshot), food allergies and dislikes, ideal training time, life stressors, physique goal and the two "thinking" questions. **Assessment:** 20 questions scored 1 to 10 on the previous 7 days, then a password and the consent box. They then see a waiting screen, where they can add any photos that didn't upload.
2. **Targets.** Ellis logs in and sees them under **New sign-ups**. He reviews their answers, adjusts the suggested steps, protein and water, and presses **Assign targets & start Day Zero**.
3. **Day Zero.** That evening is the client's setup night: they see their targets and plan Day 1 (meals, morning tasks, training, intentions, wake up time).
4. **Weekly check-ins.** On the morning of Day 7, 14 and 21 the check-in is the first task of the day and the Morning stays locked until it's sent: the day in the life questions again, the same 20 assessment questions and three written questions. If it's missed, it stays first on Today until it's sent or the next one is due. Ellis sees every score side by side with the change since before starting, plus their written answers and photos, under **Assessments & check-ins** on the client's page.
5. **Days 1 to 28.** Each day runs Morning shift, Day, Evening shift. Everything they log is saved to the database as they go, so they can switch between phone and laptop.

Coach tools: client overview and detail pages, notes to a client (shown at the top of their day), the Number setter, and per-client **Onboarding, targets & account**, where Ellis can edit targets, set a new password for a client who's forgotten theirs, or remove a client.

Test accounts: in Client overview, **Test accounts** creates a client that starts on Day Zero with default targets. It shows a **Next day** button (moves everything back a day so you can step through the programme) and **Restart at Day Zero**. Test clients are marked Test in the overview; remove them from their account page when done.

## Deploying on Cloudflare (one-time setup)

The app is a Cloudflare Worker with static assets, deployed from GitHub with Workers Builds. It needs a Cloudflare Worker: GitHub Pages and Cloudflare Pages can't run it.

1. **Create the database.** **Storage & databases → D1 SQL Database → Create Database**, name it `growlikevines`, and copy its **Database ID**.
2. **Put the ID in `wrangler.jsonc`** (already done: `faf88270-5de5-4534-a358-276438897800`).
3. **Create the Worker.** **Workers & Pages → Create application → Import a repository**, pick `projectresetglv/projectreset`. Project name `glv-reset-app`, build command empty, deploy command `npx wrangler deploy` (the default). Deploy.
4. **Add the setup key.** In the Worker, **Settings → Variables and Secrets → Add**, type **Secret**, name `SETUP_KEY`, a long random value. Secrets apply straight away.
5. **Create Ellis's coach account.** Open the Worker's address. A first-time setup screen asks for the setup key and Ellis's details. It never shows again after that.
6. **Custom domain.** **Settings → Domains & Routes → Add → Custom domain**.

After this, every push to `main` deploys automatically to the `glv-reset-app` Worker.

### Secrets

All set in **Settings → Variables and Secrets**, type **Secret**:

| Name | What it's for |
|---|---|
| `SETUP_KEY` | Creating the coach account, once |
| `RESEND_API_KEY` | Sending emails |
| `STRIPE_PAYMENT_LINK` | The Project Reset Payment Link `plink_` id(s), comma separated. Only their checkouts create invites |
| `STRIPE_WEBHOOK_SECRET` | The `whsec_` secret of the Stripe webhook pointing at `/api/stripe/webhook` (event: `checkout.session.completed`). Turns on invite-only sign-up |
| `STRIPE_API_KEY` | A Stripe **restricted** key (`rk_live_`) with Coupons: Read & Promotion codes: Write (discount codes), plus Checkout Sessions: Write, Customers: Write, Invoices: Write & SetupIntents: Read (reserve now, pay later at `/reserve`) |

## Running it locally

```
npm i -g wrangler
echo "SETUP_KEY=anything" > .dev.vars
wrangler dev
```

Then open http://localhost:8787. Local data is kept in `.wrangler/` and is never committed.

## Before inviting real clients

- **Privacy policy.** The form collects health information and body photos (the assessment includes digestion and sexual health questions), which is special category data under UK GDPR. Photos are resized in the browser and stored in D1; only the client and coach accounts can open them. Ellis needs a privacy policy that says what's collected, why, and how long it's kept, and it should be linked from the consent box.
- **Password resets.** There's no automatic "forgot password" email yet; Ellis sets a new password from the client's account page. Self-service reset needs an email service (for example Resend) and can be added later.
- **Payment.** Clients pay outside the app for now.
