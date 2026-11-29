# Nearu website (GitHub Pages)

The Nearu app itself: one file, `index.html`.

## Put it online
1. On GitHub, create a new repository called `nearu`.
2. Click **Add file → Upload files**, drop in `index.html` and this README, then click **Commit changes**.
3. Go to **Settings → Pages**. Under *Branch*, pick `main` and `/ (root)`, then click **Save**.
4. After a minute your site is live at `https://YOUR-USERNAME.github.io/nearu/`.

At this point it shows the demo cities.

## Connect it to your backend
After you've deployed the Cloudflare part:
1. Open `index.html` on GitHub and click the pencil icon to edit.
2. Find this line near the start of the script:
   ```
   const API='';
   ```
3. Put your Worker address between the quotes, with no slash at the end:
   ```
   const API='https://nearu.yourname.workers.dev';
   ```
4. Click **Commit changes**. After a minute, the site shows real events.

People you add are saved in your own browser for now, so they don't sync between devices yet.
