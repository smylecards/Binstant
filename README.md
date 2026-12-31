# Divider Helper

A phone- and desktop-friendly page for placing the numbered bin dividers in a
Card Chaos storage box. Pick a box and the app walks you through every divider.
For each one it shows the **last card of the bin before it** and the **first
card of the bin after it**, with Scryfall images for Magic cards. Swipe left or
right (or use the buttons or arrow keys) to move between dividers. Going to
the next divider marks the current one placed.

## How it decides which cards to show

Card Chaos doesn't record where a card sits inside a bin. Its own "first/last
card" fields are just the alphabetically first and last names. This app instead
assumes cards sit in each bin **in the order they were entered** (ascending card
id), which is how bins are filled:

- Divider *N* marks the start of bin *N*. It goes after the last-entered card of
  bin *N-1* and before the first-entered card of bin *N*.
- Divider 1 goes at the front of the box.
- An empty bin's divider goes right in front of the next divider. The app says so.
- When several copies of the same card sit together at the end of the bin
  before, or at the start of the bin after, the card shows a "×N copies" badge
  (e.g. "Last 3 cards of bin 36"). Copies means the same TCGplayer SKU, so the
  same printing and condition. When the same card is on both sides of a
  divider, the divider bar says how to split it, e.g. "3 copies before, 2 after".
- Where neighbouring bins' card ids overlap (a bin was refilled later), the app
  shows a "check by eye" note.

Images are matched by set and collector number, then by name. Card Chaos's
`tcgplayer_id` is a SKU id that Scryfall doesn't know. Cards that aren't Magic,
plus a few emblems and odd tokens, show their name and set without a picture.

Placed marks are stored in the browser on each device, per box. Use
**⋯ → Clear progress for this box** to start over.

## Consolidating a box

**Consolidate** on the box list loads every card live from Card Chaos (one
export, about 20 seconds, cached for two minutes; **⟳ Refresh** reloads it).
After you import one of the app's CSVs into Card Chaos, refresh to see the
boxes as they are now. The server rebuilds Card Chaos's CSV export from the
live data: same columns, and Card Order running across the inventory by box
name, bin and entry order.

Pick a box and the app makes the same plan as the Excel backfill sheet. With
N cards and bins of 50, it keeps ceil(N / 50) bins: all full except the last,
which holds the remainder.

1. **Pull:** from the lowest bin up, take any extra cards at the back of a kept
   bin, then every card from the bins being freed. Each group goes behind the
   last, so the stack stays in Card Order. A partial pull gets its own page with
   the last card that stays and the first card to take. The bins to empty
   completely are listed together on one page.
2. **Fill:** from the lowest bin up, add cards from the front of the stack to
   the back of each bin until it's full. Each step shows how many to add, the
   last card going into that bin and the first card for the next bin, with copy
   counts when the same card spans the split.

**Download updated CSV** on the plan overview saves the box's rows as they will
be after consolidation: new Bin, Location and Card Order (reusing the box's
existing Card Order numbers), in the new order, plus a "Previous Location"
column for moved cards. Delete that column before re-importing if Card Chaos
doesn't accept it.

In both walk-throughs, **Next** (or swiping left) marks the current step done.
The middle button marks or unmarks a step without moving.

On the last step, **Finish ✓** opens a "Box consolidated" screen with the CSV
download and **Consolidate another box**. Finished boxes are marked "✓ done" in
the box list until Card Chaos is updated to match.

Afterwards, import the CSV into Card Chaos before placing the dividers.

### Combine free space

The second tab gathers the free bins into as few boxes as possible, across the
whole inventory. Bins move as whole stacks into empty bins; none is split, and
partly full bins are left as they are.

Boxes are ranked by bins in use. The fullest boxes have their empty bins
filled, from the front. The least full boxes are emptied, as many as there's
room for, so it can free more than one box. The box in between keeps all the
remaining free bins: it gives up its back bins first, and any gaps left in it
are filled from its own back bins, so its free bins end up together at the end.

For example, with 237 free bins over 12 boxes, the plan empties F 5012 and
leaves 112 free bins in E 5001 (bins 14–125), with the other 16 boxes full.

Each step shows the source box and bin, the destination box and bin, and the
stack's first and last card, with a note when you move on to the next box.

### Updating Card Chaos afterwards

(A note on "rows": in the CSV a line is one card. A box's *Num Rows* setting is
the rows of bins inside the box, and its *Column*/*Row* is where the box sits.
The plans work in bins and cards; Column/Row only change when a card moves to
another box.)

Both kinds of plan download the **whole inventory as it will be after the
moves**: one line per card, for a bulk import that replaces every box in the
file with the cards listed for it. Moved cards have their new Box, Bin, Column, Row and
Location, and the old location in an added "Previous Location" column. Lines run
in box, bin and stack order, and Card Order is renumbered 1..N in that order,
the way Card Chaos numbers its export. Cost batches carry over through the Cost
ID column.

Plans made before this change saved a CSV with only some cards. Those plans
say so, hide the old download and offer **Update the CSV**, which rebuilds it
from live data and keeps your progress, as long as the plan comes out the same
(if Card Chaos changed since, plan again). The full file's name starts with
"Inventory after…".

A box left with no cards has no lines in the file, so the import can't clear
it. Those boxes are deleted and recreated empty by hand.

The finish screen has a checklist, shared across devices like the rest of the
progress:

1. Download the inventory CSV.
2. **Confirm the CSV**, just before changing anything: reloads Card Chaos and
   checks that the CSV's card count equals the whole inventory's, and that it's
   the same cards as when the plan was made (by Card Chaos card id). If anything
   was sold or added since, it names the cards; plan again and download the new
   CSV first.
3. For each box that ends up empty: delete it, then create a new empty box with
   the same name and the settings shown.
4. Import the CSV as a bulk replace.
5. **Check Card Chaos** reloads the live data and compares the card count of
   every bin the plan touched, and the inventory total with the total when the
   plan was made. A box at twice the expected count usually wasn't replaced;
   zero means the import hasn't run.

## Progress on every device

Plans and progress (consolidation steps and placed dividers) are saved on the
server, not in the browser. Start on the computer and pick up on the phone: an
open page also follows changes made on another device within a few seconds.

On Render's free plan the server's disk is wiped whenever it sleeps or
redeploys, so progress is saved to a **private GitHub repository** instead:

1. On GitHub, create a new **private** repository, for example
   `binstant-data`. Leave it empty or add a README; either works.
2. Create a fine-grained token at GitHub → Settings → Developer settings →
   Personal access tokens → Fine-grained tokens → **Generate new token**:
   - Repository access: **Only select repositories** → the data repository.
   - Permissions: **Contents → Read and write**.
   - Expiration: whatever you're comfortable with (renew it when it expires).
3. On Render, open the service → **Environment** and add:
   - `GITHUB_TOKEN`: the token.
   - `DATA_REPO`: `your-github-name/binstant-data`.

   Save; Render redeploys.

Until both are set, a yellow note at the top of the pages says progress only
lasts until the server restarts.

The pages also warn you about the token:

- **Yellow, from 14 days before it expires:** the expiry date, which GitHub
  reports each time the app saves. Regenerate the token on GitHub (same
  settings, new value) and paste it into `GITHUB_TOKEN` on Render.
- **Red, when saving fails** (expired or revoked token, deleted repository,
  GitHub outage): what GitHub said and since when. The server keeps retrying
  every 30 seconds and holds changes in memory, so fixing it soon loses
  nothing; a restart before then does. The repository gets `state.json` (progress)
and `consolidate.csv.gz` (the current plan's CSV). Changes are saved within a
couple of seconds, and on shutdown.

## Settings (environment variables)

| Name | Required | What it is |
|---|---|---|
| `CARDCHAOS_API_KEY` | yes | Your Card Chaos API key. The app only reads (GET). A read-only key is best. |
| `APP_PASSCODE` | strongly recommended | Passcode asked for once per device. Without it, anyone with the link can see your inventory. |
| `GITHUB_TOKEN` | recommended on Render | Fine-grained token with Contents read/write on the data repository. |
| `DATA_REPO` | recommended on Render | The private data repository, as `owner/name`. |
| `DATA_DIR` | no | Without the two above, progress is kept in this folder. Defaults to `./data`. |
| `PORT` | no | Set automatically by most hosts. Defaults to 3000. |
| `CARDCHAOS_BASE_URL` | no | Defaults to `https://cardchaos.klindel.com/api/v1`. |

## Run it on your computer

Requires Node.js 20 or newer. There are no other dependencies.

```bash
CARDCHAOS_API_KEY=cs_live_... APP_PASSCODE=pick-something npm start
```

Then open http://localhost:3000.

## Deploy free on Render

1. Put this folder in a GitHub repository (private is fine).
2. Sign in at https://render.com with GitHub, choose **New → Blueprint**, and
   pick the repository. Render reads `render.yaml` and creates a free web service.
3. When asked, fill in `CARDCHAOS_API_KEY` and `APP_PASSCODE`.
4. Open the `https://….onrender.com` address it gives you, enter the passcode,
   and on your phone use **Share → Add to Home Screen**.

On Render's free plan, the service sleeps after about 15 minutes without use.
The first visit after that takes up to a minute to wake it.

## Tests

```bash
npm test
```
