# Launch Receipts

Submission closes Monday, January 25, 2027 at 5:00 PM Pacific, which is **Tuesday, January 26 at 6:30 AM IST**. Keep the judge number, model and Worker available through February 16 at 5:00 PM Pacific. The promo request has already been sent. These steps begin when the credit arrives. [Official rules](https://twilio.devpost.com/rules)

## Status on December 8, 2026

- Done: the public repository (https://github.com/ALikesToCode/receipts-voice), the Worker deploy (https://receipts-voice.cserules.workers.dev) and its `LLM_API_KEY` secret. `/health` returns `ok` and an unsigned `/voice` returns 403.
- Blocked: Twilio suspended the account on December 7 pending a reply to Onboarding & Compliance about the use case. Steps 1 and 3 (the number, `TWILIO_AUTH_TOKEN`, the webhook and `PUBLIC_PHONE`) wait for reactivation.
- Still to do after that: step 4 (the live call and the recording) and step 5 (Devpost).

## 1. Fund the Twilio project and connect a number

1. Sign in to the Twilio account for this entry. Complete the identity check from the organizer’s email if prompted. In a trial account, enter the promo during upgrade. In an upgraded account, open **Billing → Add Funds → Promo Code**. Redeem the code and verify the $25 credit in the intended account before buying anything. [Hackathon promo terms](https://twilio.devpost.com/rules)
2. Under **Communications → Voice → Settings → Privacy & Security** (classic Console: **Voice → Settings → General**), read and accept the Predictive and Generative AI/ML Features Addendum and save. Apply this in the same account as the number. [Conversation Relay onboarding](https://www.twilio.com/docs/voice/conversationrelay/onboarding)
3. In **Phone Numbers → Manage → Buy a number**, select **United States** and the **Voice** capability. Check the price and any required address or regulatory details. Buy one number and copy its international form, including `+1`. Keep the Auth Token for this number’s account available in the Console for the private secret prompt.

## 2. Prepare the public repository

Run from the existing checkout. Set only the public phone number in the `vars.PUBLIC_PHONE` field of `wrangler.jsonc`. Confirm that the selected model is available on the configured endpoint. Keep local credentials in the ignored `.dev.vars`. The production configuration must require Twilio signatures.

```sh
cd /home/mysterious/storage/github/receipts-voice
git status --short --branch
git remote -v
git config user.name
git config user.email
gh api user --jq .login
"${EDITOR:-nano}" wrangler.jsonc
pnpm install --frozen-lockfile
pnpm typecheck && blade-testlock pnpm test
blade-testlock pnpm wrangler deploy --dry-run
git check-ignore .dev.vars
git ls-files -- .dev.vars
git diff -- wrangler.jsonc
```

The branch should be `main`. The `git ls-files` command should print nothing. Inspect the staged diff and file list before committing the public number.

```sh
git add -- wrangler.jsonc
git status --short --branch
git diff --cached --name-only
git diff --cached
git diff --cached --check && git commit -m 'List the clinic phone number on the landing page'
```

Obtain the owner’s confirmation to publish this repository. For the first publication, with no existing remote, run the following. Check the owner displayed by `gh api user` first.

```sh
repo_owner=$(gh api user --jq .login)
gh repo create "$repo_owner/receipts-voice" --public --source=. --remote=origin --push
gh repo view --json url,visibility,licenseInfo
git ls-remote origin refs/heads/main
git rev-parse HEAD
```

If the repository already exists, verify that `git remote get-url origin` is the intended repository and use `git push -u origin main` after approval. The two head hashes must match. Open the public repository signed out and check that **MIT** appears in its About section.

## 3. Deploy, set the secrets and route calls

Obtain the owner’s confirmation for production deployment and use the intended Cloudflare account. The first deploy creates the Worker and SQLite-backed Durable Object. Until the Twilio token is set, the production webhook refuses calls.

```sh
pnpm wrangler whoami
pnpm run deploy
pnpm wrangler secret put LLM_API_KEY
pnpm wrangler secret put TWILIO_AUTH_TOKEN
pnpm wrangler secret list
```

Enter each secret at its own prompt. Copy the HTTPS Worker origin from the deploy output. Run the following in Bash, pasting the origin without a trailing slash. Confirm the health route returns `ok`, the page displays the number, and the unsigned webhook probe returns HTTP 403. [Wrangler commands](https://developers.cloudflare.com/workers/wrangler/commands/workers/)

```sh
read -r -p 'Deployed Worker origin: ' worker_origin
curl -fsS "$worker_origin/health"
curl -fsS "$worker_origin/" | grep -o 'tel:[^"]*'
curl -sS -o /dev/null -w '%{http_code}\n' -d 'CallSid=unsigned-check' "$worker_origin/voice"
printf 'Incoming voice webhook: %s/voice\n' "$worker_origin"
```

Under **Phone Numbers → Manage → Active numbers**, select the purchased number. In **Voice configuration → A call comes in**, select **Webhook**, paste the printed HTTPS URL ending in `/voice`, choose **HTTP POST** and save. The Worker supplies `/relay` and `/voice/after` in its TwiML. [Conversation Relay TwiML](https://www.twilio.com/docs/voice/twiml/connect/conversationrelay)

## 4. Prove the live call and record it

- Dial from an ordinary phone. Check the greeting and public-transcript notice. Ask for a Tuesday booking using Ana Lima. Confirm the offered slot and check it against a verified receipt.
- Press **9** and ask for one move to Friday afternoon. Check that the receipt shows success from the booking system and a failed independent check. Leave Chaos on, press **8** and ask to try the move again. Find the blocked confirmation and compare the replacement with the phone audio. If Juno retries, inspect the individual attempts.
- Listen on the handset: the voice suits a clinic receptionist, the four receipt-code letters are clear, times are read naturally, and talking over Juno stops the reply within a second. Time from your last word to Juno's first audio on two turns and put both numbers in the Devpost write-up. If the voice doesn't fit, change `voice` in `src/twilio.ts` to another Conversation Relay voice and call again.
- Ask for the four-character code, hang up and open that code from **Recent calls**. Check the call is marked ended. The judge page and transcript must open signed out on a phone. A failed live check needs another verified call after the issue is fixed.
- Record a fresh take using the [demo video script](DEMO_VIDEO_SCRIPT.md). Watch the exported cut with sound. Upload it to YouTube as **Public**, confirm its duration is below 3:00 and play it signed out.

## 5. Submit on Devpost

Open the hackathon dashboard and edit the entry. Use the [submission copy](DEVPOST_SUBMISSION.md), select **Track 1: The Voice AI Agent**, and fill in the tested number, hosted landing page, public repository and public YouTube URL. Complete the entrant-specific declarations personally. Preview the entry signed out where possible, verify the links, submit before the deadline, then save the submission URL and confirmation. Keep an eye on the Twilio balance and model availability through judging. [Hackathon dashboard](https://twilio.devpost.com/)
