# TikTok LIVE Hangman

Viewers guess letters by typing them in your TikTok LIVE chat. The game runs on your computer and shows as a 16:9 (1920×1080) overlay in TikTok LIVE Studio.

## Run it

```bash
npm install     # first time only
npm start
```

Then open:

- **Control panel:** http://127.0.0.1:3100/control (for you, not shown on stream)
- **Stream overlay:** http://127.0.0.1:3100/overlay (what viewers see)

## Going live

1. Start the game with `npm start`.
2. Add the overlay to TikTok LIVE Studio, using one of these:
   - **Web/link source** (if your version of LIVE Studio has one): use `http://127.0.0.1:3100/overlay` at 1920×1080.
   - **Window capture:** open the overlay in its own browser window, size it to 16:9 (wide), and capture that window. The overlay scales to fit any window size.
3. Go live in LIVE Studio.
4. In the control panel, enter your TikTok username and click **Connect**. The status turns green when chat is coming in.

The connection uses an unofficial library (`tiktok-live-connector`), because TikTok has no public chat API. If it stops working, update it with `npm update tiktok-live-connector`. Everything TikTok-specific is in `src/tiktok.js`.

## How viewers play

| They type | What happens |
|---|---|
| `e` (or `!e`, `!g e`) | Guesses the letter E |
| The whole answer, e.g. `piece of cake` | Solves the round (small typos are OK) |
| `!solve piece of cake` | Solve attempt that shows on screen even if it's wrong |

- Correct letter: 1 point for each time it appears in the answer. Wrong letter: the whole chat loses a life.
- The player who reveals the last letter gets a 5-point bonus.
- Solving gives 5 points plus 1 for each letter still hidden. A wrong solve costs no life.
- A letter that was already guessed is ignored, so stream delay doesn't punish anyone.
- Each viewer has a short cooldown between guesses (2 seconds by default).
- Ordinary chat ("hi!", "lol") is ignored, except messages that are a single letter.

## Control panel

- **New random round**, **💬 AI hint** (see below), **🔤 Reveal a letter** (free, scores nothing), **Reveal answer** (ends the round)
- **Start with your own phrase:** type any word or phrase, with an optional category
- **Test chat:** pretend to be a viewer, so you can try everything without going live
- **Settings:** wrong guesses allowed, cooldown, and seconds before the next round starts automatically (0 = you start each round)
- **Scores:** this stream's scores (shown on the overlay's scoreboard, kept across restarts until you click **Reset this stream's scores**), plus all-time scores saved in `data/leaderboard.json`
- **Ignored users:** stop someone's guesses from counting

## Guessing as the host

Click a letter on the overlay's keyboard, or type a letter while the overlay window is focused, to guess it yourself. Host guesses work like chat guesses (a wrong letter costs a life) and score points under your TikTok username, or "Host" if you haven't connected, with no cooldown. Viewers can't click: they see a video of the overlay.

## Overlay options

Add these to the overlay URL:

- `?sound=0` turns sound effects off (they're on by default), and `?volume=0.3` sets the volume from 0 to 1 (default 0.4)
- `?bg=transparent` makes the background transparent, to lay over your camera (needs a web/link source)
- `?bg=green` gives a green background for chroma key
- `?theme=classic` swaps the neon sunset look for a plain purple one
- Combine them: `/overlay?bg=green&volume=0.4`

Sound: browsers block sound until the page is clicked once, so the overlay shows "Click anywhere to turn on sound" until you do. For viewers to hear it, LIVE Studio must capture the browser's audio, not just its picture.

## Adding subjects from the web (Tavily)

The control panel can find phrases for a new subject with a [Tavily](https://tavily.com) web search.

1. Get a free API key at https://app.tavily.com (1,000 searches a month free; each search uses 1).
2. Copy `.env.example` to `.env` and paste your key after `TAVILY_API_KEY=`. The `.env` file stays on your computer and is never committed.
3. Restart the game (`npm start`).
4. In the control panel's **Subjects** section, type a topic (e.g. `90s movies`) and click **Search**.
5. Review the list: untick anything you don't want on stream, click a phrase to fix its spelling, and add your own. Name the subject, then **Save subject**.

**Latest news:** click **📰 Latest news** to get phrases (names, places, events) from the past day's news. Type a focus in the topic box first, like `sports` or `music`, to narrow it. Each news phrase comes with a short clue (e.g. "NASA moon rocket") that shows next to the category on the overlay; edit or clear it in the list. A clue that contains a word from the answer is dropped automatically. Check the list before playing, since news often includes sad or sensitive stories. Click **▶** next to a phrase to start a round with it now, **Play a random one** to let the game pick, or **Save subject** to keep them all. If the past day has too little, it searches the past week, which uses a second credit.

**Clues for saved subjects:** click **💡** on a subject to have Tavily write clues for its phrases that don't have one (1 credit). It works for any subject, not just news. The count shows as e.g. `15 · 💡15`.

Saved subjects are written to `data/phrases.json` and appear straight away. Saving into an existing subject's name adds the new phrases to it. The ✕ on a subject removes it.

## AI co-host (optional, runs on your computer)

If [Ollama](https://ollama.com) is running, a local model adds two things to the stream. Nothing is sent to an online AI service, and it costs nothing to run.

- **Commentary.** After a big moment, one short line appears in place of the how-to-play line for about 9 seconds. Big moments are: someone gets 3 letters right in a row, one letter fills 3 or more blanks, the last life, and the end of a round. Mid-round lines are at least 20 seconds apart.
- **💬 AI hint** in the control panel. Each round has 3 written hints, from vague to clear, shown under the puzzle. Each click shows the next one. All 3 are written the first time you click (about 5 seconds), so the next two appear instantly.

To use it, open the Ollama app before starting the game. The default model is `llama3.1`; to get it, run `ollama pull llama3.1`. The control panel's **AI co-host** section shows whether it's ready, and lets you switch commentary and hints on or off. The game works the same without it.

Settings in `.env`:

- `OLLAMA_MODEL`: another model, e.g. `OLLAMA_MODEL=gpt-oss:20b`, or `OLLAMA_MODEL=off` to turn the co-host off
- `OLLAMA_URL`: if Ollama isn't at `http://127.0.0.1:11434`

The model stays loaded for 30 minutes after it was last used, so lines come quickly. llama3.1 takes about 5 GB of memory while loaded.

Safety checks:

- The model is never told the answer while a round is being played.
- Any line or hint containing a word of the answer is thrown away before it reaches the overlay.
- Player names are shortened and cleaned before the model sees them.
- If the model is slow, not running or fails, the game carries on without the line.

## Adding words

You can also edit `data/phrases.json` by hand. Each subject is a list of phrases; a phrase can also be written as `{ "phrase": "Mount Etna", "hint": "Volcano in Sicily" }` to give it a clue. Restart the game after editing it by hand. Phrases are drawn in random order with no repeats until every phrase has been used.

## Other

- `npm test` runs the tests. They use a stand-in for Ollama, so it doesn't need to be running.
- To run the control panel on your phone, start with `HOST=0.0.0.0 npm start` and open `http://<your-computer's-ip>:3100/control`. Anyone on your Wi-Fi network could then open it too.
- Use a different port with `PORT=4000 npm start`.
