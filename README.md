# Band Rang — online multiplayer for 4 friends

Real online Band Rang: hidden-trump Court Piece with bidding, room codes, and four human players.
The Node server owns the game rules and sends each player only their own hand.

## What is included

```text
server.js
package.json
package-lock.json
README.md
public/
  index.html
  app.js
```

## Rules built in

- Four players, two teams: seats 1 & 3 vs seats 2 & 4.
- Everyone receives 5 cards first.
- Bidding goes from 7 to 13. Every bid must beat the current high bid.
- Highest bidder chooses one specific card from their first 5 cards as the hidden trump card.
- After trump is locked, everyone receives the remaining 8 cards.
- The hidden trump card stays locked in the bidder's hand until trump is revealed.
- Trump reveals only when a defender cannot follow suit and must cut.
- If the bidding team cannot follow suit before trump is revealed, their card is played face down and cannot win the trick.
- After trump is revealed, winning two live-trump tricks in a row scoops the full pile.
- The hand can end early once the bid is mathematically impossible.
- Net scoring: bidding team gets `+bid` if they make it, or `-2 × bid` if they fail.
- Match ends when the net margin reaches 52.

## Visual features

- A dramatic flip animation reveals the actual trump card (rank and suit) when trump goes live.
- The winning card of each trick is briefly highlighted.
- At the end of every hand, an image overlay appears and the two players on the **losing** team must each tap their "TKMKBSDA" button 13 times — and their buttons run away on each tap. Everyone in the room watches the losers struggle, and "Deal next hand" stays locked until both have finished.

## Deploy on Render

1. Create a GitHub repository, for example `bandrang`.
2. Upload these files exactly as shown above. Both `index.html` and `app.js` must be inside the `public` folder.
3. Go to Render → **New** → **Web Service**.
4. Connect your GitHub repository.
5. Use these settings:

| Setting | Value |
|---|---|
| Runtime | Node |
| Build Command | `npm install` |
| Start Command | `npm start` |
| Instance Type | Free is fine |

Render gives you a URL like:

```text
https://bandrang-xxxx.onrender.com
```

Send that URL to your friends.

## Play

1. One player opens the link and taps **Create a room**.
2. Share the 4-character room code.
3. The other three players open the same link, enter their names and the code, then tap **Join**.
4. When all 4 seats are filled, anyone can tap **Start the game**.

## Free Render tier note

The free Render tier may sleep after inactivity. The first load after a quiet period can take around a minute while the server wakes. After that, the game runs normally.

## Local test, optional

```bash
npm install
npm start
```

Then open four browser tabs at:

```text
http://localhost:3000
```


## Latest package notes

This build includes the polished board UI, flashing near-52 warning, top-right reset with confirmation, greyed, visible locked hidden-trump card for the trump setter, bot seats, solo play with three bots, normal dealing for every bid, fixed back-to-back Ace rule, and enforced 13-card deals.

For Render/GitHub, keep this structure:

```text
server.js
package.json
package-lock.json
README.md
public/
  index.html
  app.js
```


## Latest package notes
- Premium board UI cleanup for mobile.
- TKMKBSDA local tap counter resets each hand; button movement is constrained inside its slot.
- Gameplay rules are unchanged from the bot/rules package.


## Current update

- Removed the special bid 10 dealing rule. A bid of 10 now uses the normal remaining-card deal.
- Removed the special bid 8 restriction; every bid now uses the normal deal.
- In phone portrait mode, a 13-card hand is displayed in two compact rows so every card is readable.
- The trump setter sees the selected hidden-trump card greyed out and disabled; its rank and suit remain visible only to that player.


## Bot testing

- Select **Quick test · Play with 3 bots** on the opening screen to start immediately with three computer players.
- In a normal room, use **Add bot** or **Fill with bots** to occupy empty seats.
- Bots bid, choose trump, play legal cards, and continue through handover rounds automatically.

## Portrait hand layout

On phone portrait screens, the player hand stays in two balanced rows for the entire hand, including when eight or fewer cards remain. The second row keeps its space until the final card so the layout does not collapse back into overlapping cards.

## Final hidden-trump safeguard

If the selected hidden trump is still unrevealed on the final trick, the server now reveals and unlocks it automatically when it becomes the trump setter's only remaining card. This prevents the hand from getting stuck with no legal card.

## Smart partnership bots

Bots now use a fair, public-information partnership strategy instead of simply playing high cards. Defenders coordinate around short suits to expose trump; the bidding team rotates safer suits and sheds weak cards to delay exposure. Bots avoid overtaking a winning partner, preserve controls, block opponent scoops, choose the cheapest winning card, and select a low card as the locked hidden trump so high trump controls remain playable.

## Private trump-card highlight

After the hidden trump has been selected, a human member of the trump-setting team can double-tap the top-left **Bidding / Round** badge. Only that player’s device receives the trump suit, and only that player’s matching hand cards glow. Double-tap again to turn the highlight off. Opponents and spectators cannot use the private hint.

## Latest fixes

- Any seated player on either team can privately highlight cards of the selected trump suit by double-tapping the top-left round/bidding badge.
- If hidden trump survives until the final trick, the server reveals and unlocks it while calculating legal moves, so the hand cannot get stuck.


## Expert simulation AI update

Replace `server.js` with the supplied version. No client changes or new npm dependencies are required. The server defaults to 64 sampled scenarios per decision, with `RANG_AI_SAMPLES` configurable from 8 to 160 (e.g. 128 for more search at increased CPU cost). The AI compares full-hand outcomes, including the actual contract, pile, same-seat consecutive wins, Ace penalty, hidden-trump reveal, and the 52-point match target. It samples unknown cards from the acting player's own hand, public plays, public voids and hand sizes. It never uses actual opponent card identities. The hidden suit is available to every human through the existing hint; the exact locked rank is sampled until public or owned by the acting bot. The sampling is approximate rather than a calibrated Bayesian model. Late in the hand, it searches every continuation in each sampled world with a perfect-information team minimax approximation.

The rollout weights are selected by offline paired self-play: hold=1, card cost=1.5, lead=1, scoop=1.6. Six candidates were evaluated over 1,920 training hands and 1,200 separate validation hands. The chosen policy averaged +1.64 and +3.03 net points per hand, respectively, against the initial rollout policy (including a small trick tie-break in these figures). It is not a neural network and does not continuously learn while hosted.

Test results: 180 rule-parity hands, 7,572 card decisions (4,380 while trump was hidden), 30 simulated bidding checks, 30 trump-selection checks and 240 privacy checks. In a separate small benchmark with fixed contracts, the expert search won 14 of 24 hands against the previous upgraded heuristic bot, averaging +1.875 actual net points per hand. These results do not prove superiority against expert human players or validate a complete multiplayer session. WebSocket package `ws` was not installed in the test environment; the simulator and actual game handlers were tested without launching the network server.

### Reproduce offline tests and self-play

Run in the project directory (the test harness needs only Node):

```sh
node test-ai.cjs check
node test-ai.cjs extra
node test-ai.cjs train
node test-ai.cjs bench '{"hold":1,"cost":1.5,"lead":1,"scoop":1.6}' 12 64
```

The training command compares candidate weight sets and reports the winner; it does not automatically rewrite the deployed configuration. To apply a different validated policy, edit `EX_DEFAULT` in `server.js`. Benchmark results vary with deal seeds and sample count. Run `npm install` and `npm start` for the real multiplayer app.

## Fixed player-perspective spectators
Enter a room code and select Watch, then choose an occupied seat. The server locks the perspective for that spectator identity for the lifetime of the room. The board rotates and displays only the chosen hand, legal cards and selected trump information. Spectators cannot issue gameplay or management commands. Reconnection preserves the choice. A new browser session can still create a separate spectator identity; use trusted friends only.
