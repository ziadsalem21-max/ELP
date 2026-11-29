# ZIAD Colleague Test Guide

This guide takes you from a fresh source archive to a local run of The English Room. You will use a student and a teacher account and a fictional payment. Keep the app on your computer and use synthetic data.

## Install and start

1. Extract the source archive into a new directory. Open a terminal in the directory containing `compose.yml`.
2. Install Node.js 22 or newer and start Docker with Linux containers or Podman. On Windows and macOS, start the Podman machine before running Compose. The Podman command uses an external Compose provider which needs support for `--profile`, `--wait` and `service_completed_successfully`. The first build needs internet access to fetch images and dependencies.
3. Run one startup command.

   ```text
   node scripts/start-local.mjs --engine docker
   node scripts/start-local.mjs --engine podman
   ```

4. Open the generated credential file at `.local/DEMO-ACCESS.md`. It contains that workspace's synthetic teacher and student credentials and the local URLs. A fresh launch also creates an ignored `.env` with infrastructure settings. Keep both files with your workspace.

Default links are [English](http://localhost:8088/en), [Arabic](http://localhost:8088/ar), [teacher console](http://localhost:8088/en/teacher) and [Mailpit](http://localhost:8025). If a default port is occupied, use `--web-port 18188 --mail-port 18125` on the first run. To change ports on an existing installation, update `ZIAD_PORT` and `ZIAD_MAIL_PORT` in its `.env` and run the launcher again.

To run two copies on the same engine, extract each into its own directory. Start the second with, for example, `--project ziad-review --web-port 18188 --mail-port 18125`. Use the same project name on subsequent runs and add `-p ziad-review` to Compose inspection and shutdown commands for that copy.

## Try the public pages on a phone

Connect the phone and the computer to the same local network. Run `node scripts/preview-lan.mjs --host YOUR_COMPUTER_LAN_IPV4` beside the running stack. Open `http://YOUR_COMPUTER_LAN_IPV4:8089/en` on the phone. Tap the sheet to turn a page and reveal another excerpt. Use Courses to open the catalog, or tap a home-page numeral to open that year directly. The preview serves public pages and assets. Run the student and teacher workflows on the computer at localhost. Stop the preview with Ctrl+C.

## Student enrollment and the lesson

1. Use the generated student credentials in a browser profile. To test signup as well, use another synthetic address ending with `@ziad.test`, choose a password, open Mailpit and enter the verification code.
2. Open First Secondary Year, choose a simulated payment method and submit the claim. The status changes to Waiting for confirmation. A subsequent claim is limited to once every 72 hours. The lesson remains unavailable while the claim is pending.
3. In a separate browser profile, sign in to the teacher console. On the first visit, confirm the password and register the displayed key in a time-based authenticator. Enter its current code. Keep the authenticator entry because the next login will ask for a new code.
4. Open Payments, find the student's claim and approve it. Switch back to the student profile, select Refresh status and open the lesson. Confirm the first-year demo video plays and the student ID watermark appears.

For account recovery, use Forgot password in the student sign-in form and read the recovery code in Mailpit. Repeat this check with an extra synthetic student so the generated access sheet still matches its account.

## Review receipts and record an in-person payment

1. As a student, attach a synthetic JPG, PNG, WebP or PDF of up to 4 MiB to a payment claim. If the upload is interrupted, use Attach receipt on that claim. The same upload can be retried.
2. In Payments, open View receipt and choose Request clarification. As the student, refresh the claim history and send a response. The claim returns to the review queue. Approve it in the teacher profile when ready.
3. For a separate student who has selected a course, copy their student ID. In the teacher console use Find student in In-person payments. Review the course and amount. Record the cash payment with Confirm in-person payment. Refresh the student workspace to verify access.

## Manage student access

1. Sign in with the teacher's authenticator. Open Students and access and search by student ID, name or email. You can filter by year and account status. Select the student and check the existing enrollment and expiry.
2. For an enrolled student, choose Revoke access, review the change and confirm. Refresh the student workspace to see the revocation notice. The protected lesson list and previously issued video URLs should deny access. Grant 30 days and verify the student can obtain a new playback link and still see prior grades and progress.
3. Renew or extend the subscription. Check the new expiry and the Access history. Each completed action records the teacher, time and change. An optional reason stays in the teacher console.
4. With a separate synthetic student, suspend or ban the account. Sign-in and existing sessions should fail while restricted. Reactivate it and open a new session. Check the original expiry before recording another payment.

## Publish a video lesson

1. In the teacher console, open Video studio. Choose the first year, enter the lesson title and summary in both languages, and select Create lesson.
2. Choose a short synthetic MP4, MOV, WebM or MKV, and select Upload video. The local limit is 200 MiB and ten minutes. Wait for Video ready. The worker can take a few minutes on a small machine.
3. Confirm the lesson stays out of the student's list. Select Publish lesson and refresh the enrolled student's workspace. Open the lesson, play several seconds and reopen it to check the resume position.
4. To replace a video, upload a new file, wait for Video ready and choose Publish replacement. Archiving a lesson removes it from student access and invalidates its active playback leases.

## Change the live website

1. In the teacher console open Website editor. Update the homepage headline and teacher bio in English and Arabic. Open Preview content and check both languages.
2. Save draft. Reload the public home in a different tab and verify the earlier headline is still visible.
3. Publish draft. Reload [English](http://localhost:8088/en) and [Arabic](http://localhost:8088/ar), then open the teacher profile in each language. The new copy should be visible immediately. Open Published version history and restore the original version.
4. To verify checkout pricing, publish a new price for the first course, reload the public course and compare it with the price on the earlier submitted claim. The claim keeps the terms accepted when it was submitted.

## Learning and support

1. In Learning on the teacher console, write an EN/AR announcement for the first year and publish it. Create an assignment, quiz or exam with text and multiple-choice questions and publish it for that year.
2. In the enrolled student profile, reload the learning workspace. Submit answers. In the teacher console open the assessment, load the submission, save a grade and feedback, and check the result from the student profile.
3. In Private support, create a request as the student. Open Support in the teacher console and reply. Reload the student page and open the request to see the thread.

## Verify and stop

```text
node scripts/start-local.mjs --engine docker --smoke
node scripts/start-local.mjs --engine podman --smoke
```

The smoke run uses a separate Compose project on ports 18088 and 18025. Successful runs remove that project's containers and volumes. A failed run retains the project and prints how to inspect it. You can override the smoke ports too. For the optional real browser checks, set `ZIAD_PLAYWRIGHT_ENTRY` to the absolute path of an installed Playwright `index.mjs` and `ZIAD_CHROME_PATH` to your Chrome executable. Then rerun the smoke command.

For the main project, run `docker compose --profile app down` or `podman compose --profile app down`. Start it again and confirm the approved payment, website revision and learning records still exist. Use `compose --profile app ps -a` or `compose --profile app logs api` after the relevant engine command if a service does not come up. The initializer exits successfully after publishing its synthetic media fixture.
