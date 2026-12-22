# Simply Closed TC Training

A training web app built from your 22 Loom videos:

- **State-specific modules.** Learners pick Florida, Texas or Pennsylvania and see that state's trainings plus the 5 general ones.
- **Quizzes with jump-back.** Each video has a quiz with one question per chapter (325 questions in total, written from the transcripts). A wrong answer opens that chapter of the video at the right second, with the transcript of that part. The learner then gets a different question on the same idea. After 3 wrong tries the answer is shown. The score counts first-try answers, and the pass mark is 80%.
- **Q&A assistant.** Answers from the video transcripts first, with clickable "▶ video · 2:05" links to the moment. When the videos don't cover a question, it searches the web and lists its sources.
- **Admin view.** Shows every learner with their state, company, modules passed and best scores, plus the questions each one missed. Also shows the chapters people miss most, the questions learners ask the assistant (and whether the videos answered them), and a CSV export.

## What's in this folder

| File | What it is |
|---|---|
| `index.html`, `styles.css`, `app.js` | The app (plain JavaScript, no build step) |
| `data.json` | All videos: state, chapters with timestamps, questions, and full transcripts |
| `video-sources.json` | Where each video file is hosted (fill in `src` to play videos in your own player) |
| `lib/search.js` | Finds the transcript passages that best match a question (shared by the browser and the server) |
| `api/chat.js` | Server function: checks the user is signed in, then asks Claude (with web search) |
| `api/config.js` | Gives the app your public Supabase settings |
| `supabase/schema.sql` | Database tables and security rules |

## Deploy (about 20–30 minutes)

### 1. Supabase: accounts and results (free tier is fine)
1. Go to https://supabase.com, create a project, and wait for it to finish setting up.
2. Open **SQL Editor → New query**, paste everything in `supabase/schema.sql`, and click **Run**.
3. Open **Project Settings → API** and copy the **Project URL** and the **anon public** key.
4. Under **Authentication → Sign In / Providers**, keep Email on. If you'd rather not have learners confirm their email, turn **Confirm email** off.

### 2. Anthropic: the Q&A assistant
1. At https://console.anthropic.com, create an **API key**.
2. Make sure **web search** is enabled for your organization in the Console settings, so the assistant can search when the videos don't cover a question.

### 3. Vercel: hosting
1. Put this folder in a GitHub repository (or use the `vercel` command-line tool from inside the folder).
2. At https://vercel.com, click **Add New → Project** and import the repository. Set Framework Preset to **Other** and leave the build command empty.
3. Add these **Environment Variables**:
   - `SUPABASE_URL`: the Project URL from step 1
   - `SUPABASE_ANON_KEY`: the anon public key from step 1
   - `ANTHROPIC_API_KEY`: the key from step 2
   - `ANTHROPIC_MODEL` (optional): defaults to `claude-sonnet-5-5`
4. Click **Deploy**. In Supabase, go to **Authentication → URL Configuration** and set the **Site URL** to your Vercel address, so password-reset emails link back to the app.

Note that Vercel's free Hobby plan is for non-commercial use. For a business, use their Pro plan or any host that runs Node serverless functions.

### 4. Make yourself an admin
Open the app and create an account with your own email. Then run this in the Supabase SQL Editor:
```sql
update public.profiles set role = 'admin' where email = 'you@yourcompany.com';
```
Refresh the app and an **Admin** tab appears.

### 5. Videos: play them inside the app without showing Loom
The app picks a player for each video in this order:

1. **Your own hosted file (recommended).** Learners see only your app's own player, with no Loom name or logo. Chapter jumps are exact, and during review the video **stops by itself at the end of the chapter**.
   - In Loom, open each video and use **Download** to save the MP4.
   - Upload the MP4s to a video host. Bunny Stream and Cloudflare Stream are inexpensive and stream well. A public Supabase Storage bucket also works for a small team.
   - Paste each video's URL (`.mp4`, or an `.m3u8` streaming link) into its `"src"` in `video-sources.json`. The file already lists all 22 videos by title. Then redeploy.
2. **Loom embedded.** If a video's `src` is empty, the Loom player is shown *inside* your app. Learners stay on your site, but the player carries Loom's branding, and it can't stop automatically at the end of a chapter. For this to work, each Loom video must be viewable by anyone with the link, and your workspace must allow embedding.

## Updating content
- **New or re-recorded video:** send Claude the Loom link along with its state and brokerage. It will pull the transcript, write the chapters and questions, and give you an updated `data.json`. Replace the file and redeploy.
- **Edit a question:** in `data.json`, find the video, then the question. The **first option is always the correct one**; the app shuffles the order for learners.
- **Pass mark or number of tries:** change `PASS` and `MAX_TRIES` at the top of `app.js`.

## Not included yet
- The Pennsylvania "All Trainings from Start to Finish" Google Drive folder. Send its Loom link (or connect Google Drive) to add it.
- Until a video has its own `src`, review mode can't stop the Loom player automatically, so it tells the learner where to stop watching (e.g. "watch until about 3:20").
