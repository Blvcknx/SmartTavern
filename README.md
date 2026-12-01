# SmartTavern

A SillyTavern UI extension that refines every reply until it meets your standards, and keeps a living, per-chat profile of each character.

1. **Living per-chat character profiles**: a dynamic, LLM-maintained bio with a user-defined schema, stored **per chat** and fully independent of the parent character card. It can replace the card description in the prompt.
2. **Refinement passes**: after SillyTavern drafts the reply, a user-editable list of passes audits and surgically edits it, one isolated LLM call per pass, optionally hidden behind a veil until the final pass lands.

SmartTavern never injects anything into the reply prompt besides the optional living description. The reply model writes with the context you gave it; refinement then fixes what you care about, the way img2img and detailers fix a raw image. Every pass adds latency, so combine checks into as few passes as your model handles well.

No server plugin, no build step: install via the default extension installer.

> **2.0 removed** the expansion pipeline (pre-reply context blocks, planner, compact brief, reply style), the Story Director, the thinking agent / GM engine and its MCP bridge, the scene tracker and the life sim. Their saved settings and chat data are left untouched (just unused), so nothing is lost if you go back to an older version.

---
## Screenshot

<img width="1114" height="855" alt="image" src="https://github.com/user-attachments/assets/6abdc9dd-fe12-4f13-8b29-555bf72fad37" /> <img width="1130" height="645" alt="image" src="https://github.com/user-attachments/assets/358e0a3c-e7ec-4be1-a719-4375d3cddcc7" />


## Installation and quickstart

**Via the extension installer (recommended):**
`Extensions → Manage extensions → Install extension`, then paste the git repository URL.

**Manual:** copy this folder into

```
SillyTavern/public/scripts/extensions/third-party/SmartTavern/
```

and restart / reload SillyTavern.

Recommended companion: the built-in **Connection Manager** extension (enabled by default in recent ST builds). It stores the saved connection profiles that SmartTavern uses for per-step and per-updater routing. Without it, SmartTavern still works — every internal call simply uses the currently active connection (one warning is shown).

Right-click on the character avatar (long press on mobiles) will open the context window for you to configure.

## How it works

```mermaid
flowchart TD
    A[User sends message] --> B[SillyTavern Generate]
    B --> C[smarttavernInterceptor<br/>marks a fresh generation, arms the veil]
    C --> D[Reply drafted and rendered<br/>living profile may replace the card description]
    D --> E{Automatic passes enabled<br/>and fresh reply?}
    E -- yes --> F[Refinement passes edit the reply in order<br/>veil lifts when the final pass lands]
    E -- no --> G
    F --> G{Auto-update due?<br/>every N messages}
    G -- yes --> H[Background profile update<br/>low-drift merge]
    G -- no --> I[Done]
    H --> I
```

Key implementation facts:

- The extension registers a `generate_interceptor`, used only to mark real generations. **Refinement (and the veil) only ever touches a freshly generated reply.** Chat loads, scrollback, swipe views and a new chat's greeting (`first_message`) are never refined or veiled.
- Refinement runs after the reply is rendered (`CHARACTER_MESSAGE_RENDERED`), without blocking that event. Passes are strictly sequential: each one receives the previous pass's draft. In group chats, a member's refinement queues behind the previous member's instead of being dropped.
- Profile updates fire on `MESSAGE_RECEIVED` once `chat.length - updatedAt >= updateInterval` messages have accumulated for the character who just replied. They run in the background and merge with **little-to-no drift** on fields marked **Stable** in the schema (defaults: Personality, Aspirations, Fears, Values). When automatic refinement runs, the update waits for it, so the updater reads the refined reply.
- All internal LLM calls go through one adapter:
  - with a **Connection Manager profile id** → `ConnectionManagerRequestService.sendRequest()` against that saved API (no global state mutation); Chat Completion structured output uses the `response_format: json_schema` override payload;
  - without one (or on any error, when fallback is on) → the active connection, with isolated sampling and without changing global ST settings.
- Group chats: profiles are keyed by member avatar filename; the drafting member is resolved from the global `name2` (which ST sets to the currently-generating member), falling back to the last non-user message author.
- **Living description override** (Settings → *Replace the card description with the living profile*): the character card's description text is swapped for the stored living profile inside the assembled prompt. This covers every channel the description travels (the Prompt Manager's **Char Description** entry, the instruct story string and the `{{description}}` macro in custom prompts). The swap happens on the per-generation prompt copy at `CHAT_COMPLETION_PROMPT_READY` / `GENERATE_AFTER_COMBINE_PROMPTS`; **the stored card is never modified**, and without a profile the original description is used. Each schema field's **Inject** mode (Always / When relevant / Never, plus optional keywords) decides which fields the reply model sees; refinement passes and the updater always get the full profile.

## Using the floating panel

Everything is summoned as a compact panel over the chat window:

- **Right-click any character avatar** in the chat (long-press on touch devices) → quick menu: *Edit living bio*, *Edit passes*, *Update bio now*, *Guided update…*, *Last result*.
- Other entry points: **Extensions (wand) menu → SmartTavern**, the **Open SmartTavern panel** button in the extension settings drawer, and the `/st-hud` toggle.
- Tabs: **Profile** (the character's living bio, editable in place; manual edits save automatically with source `manual`; each field header has a **wand** to regenerate that field alone and a **compass** for a guided regeneration; the optional **Guidance** box feeds the next **Update** / **Rebuild** as one-shot extra direction), **Passes** (the refinement pass editor; cards collapse on header click), **Schema** (profile field editor), **Results** (the latest refinement run, dry or captured from the last generation), **Settings** (everything else).
- Drag the header to move the panel; double-click the header to reset its position. Tab and position are remembered. `Esc` closes the panel.
- On screens ≤ 900 px the panel becomes a near-fullscreen sheet and dragging is disabled.
- **Disable floating UI** hides every floating entry point and makes `/st-hud` a no-op; the settings drawer stays available.

## Configuration

| Setting | Meaning |
| --- | --- |
| Enable SmartTavern | Master toggle |
| Enable automatic refinement | Runs the automatic passes after each fresh reply (on by default). Manual refinement works even when this is off |
| Pass trigger (per pass) | **Runs: Automatically** (default; with Triage on, only when triage flags it), **Always** (every fresh reply, even with Triage on) or **Only when I trigger it**. Manual passes never run after a reply; see [Manual refinement](#manual-refinement) |
| Triage (Passes tab) | One call reads the fresh reply and decides which automatic passes it needs; see [Triage](#triage) |
| Edit mode (per pass) | **Surgical edits** (default) or **Full rewrite**; see [Surgical refinement](#surgical-refinement-edit-modes) |
| Refinement display | **Veiled** (default): the fresh reply is blurred until the final pass lands, with pass chips on the message and a hold-to-peek button. **Off**: every pass lands visibly |
| Allow hold-to-peek | Shows the hold-to-peek button on the veil (on by default) |
| That's enough (veil button) | Stops refinement immediately and keeps the last completed pass, or the original draft if no pass has finished |
| Skip pass (veil / activity log button) | Cancels only the running pass and continues with the last accepted draft |
| Save refinement passes as swipes | Appends changed revisions to the message swipes. Veiled runs keep only draft + final |
| Auto-update profiles | Background maintenance on `MESSAGE_RECEIVED` |
| Bootstrap profile on first message | First refinement for a character without a profile first compiles the card into the schema |
| Replace the card description with the living profile | See [How it works](#how-it-works) |
| Update every N messages | Profile update cadence per character (default 12) |
| Pass / updater chat lookback | How many recent messages `{{chat}}` / the updater see (default 24); each pass can override it |
| Pass / updater max tokens | Upper bound for each internal call's output (default 8192). Every call is also capped to the connection's context window and the provider's reported output limit |
| LLM retries per call / retry delay | Extra attempts when an internal call fails, comes back empty or degenerates (default 2, 500 ms) |
| Fall back to the active connection | When a saved connection profile fails, retry on the active connection (on by default); each fallback is logged |
| Field keyword scan depth | How many of the latest non-system messages *When relevant* fields scan for their keywords (default 2) |
| Profile schema fields | Name + description + **Stable** + **Inject** (+ keywords). Defaults: Brief Summary, Appearance, Background, Personality, Aspirations, Fears, Values |
| Refinement passes | Cards: enabled, name, edit mode, trigger, lookback, connection profile, reasoning, prompt, sampling; reorder / duplicate / delete. Defaults: **Body & Spatial Awareness** → **Character & Psychological Authenticity** → **Prose & Wording Polish** |
| Pass sampling | Temperature, repetition / presence / frequency penalty per pass; these replace preset sampling for pass calls |
| Pass reasoning | Off by default. On requests maximum effort (retrying with high when rejected); Off requests disabled thinking. Chat Completion connections only |
| Profile updater connection profile | Saved Connection Manager profile used by bootstrap / update / rebuild |
| Disable floating UI | Hides the floating panel, avatar menu and wand-menu buttons |
| Run refinement (dry) (Results tab) | Previews what the passes would change about the last character reply, saving nothing |

### Reasoning control

Reasoning is separate from the XML editing contract: a model can think before producing edit tags. On may increase latency substantially. Native Claude and Gemini use ST's effort-to-thinking-budget mapping; some models require reasoning or their adapter cannot explicitly disable it. Custom OpenAI-compatible endpoints receive an explicit `reasoning_effort` body field. Unsupported Off requests surface for review instead of retrying with thinking enabled. OpenAI reasoning modes omit incompatible temperature settings without changing the saved control. Planner, profile maintenance and other non-step calls retain their existing behavior.

### Manual refinement

Every character message has a **SmartTavern: refine** button (wand-with-sparkles icon) in its message actions menu (the ellipsis). It opens a menu with **All enabled passes** plus each enabled pass by name (automatic and manual); choosing one runs it on that message, not only the latest, whether or not the reply is fresh. It uses the same machinery as automatic refinement (veil, review on failure, refinement swipe) and works even when **Enable refinement** is off. A message that was already refined can be refined again. `/smarttavern-refine [pass name]` does the same for the last character message. A run while another refinement is in progress is refused with a notice. The extensions (wand) menu also has **SmartTavern: Refine a reply…**, which lets you pick one of the last 10 character messages and either all enabled passes or a single pass (manual ones are marked); other UI can call `window.SmartTavern.refineMessage(messageId)` and `window.SmartTavern.refinePassNames()`.

The activity log is cleared at the start of each refinement run (setting **Clear the log at the start of each run**, on by default, in the log's header); background profile updates never clear a run in progress.

Manual runs never trigger the profile auto-update; it follows only automatic replies.

### Triage

With **Triage** on (Passes tab, off by default), every fresh reply first goes to one triage call. It sees the profile, the last few messages (**Triage chat lookback**, 4 by default), the numbered draft and the list of your automatic passes with their one-line **Focus** (set it on each pass card). It answers with tags such as `<finding pass="Truth" p="3">She cannot see the door from the bed.</finding>`, or `<audit>PASS</audit>` when nothing needs fixing. Only the flagged passes run, plus passes set to **Always**; each flagged pass gets its findings through `{{findings}}` (appended to the prompt when the prompt does not place them itself, so older passes work too). Triage only picks from your passes and never invents new ones. If its answer is unusable (an error, prose, only unknown pass names), every automatic pass runs and the activity log says why. **Skip pass** on the triage chip does the same. Manual and guided runs never triage.

The triage call can use its own connection profile (a cheap, fast model is fine), its own reasoning switch and an editable prompt. **Triage preset** replaces your pass list with three grouped surgical passes made for it, and turns Triage on: **Truth** (character consistency and logic), **Craft** (vivid concrete details and small natural in-character beats, never new plot) and **Polish** (repetition and wording). The default **Refinement preset** stays as it was.

### Guided refinement

Pick **Guided…** in a message's refine menu, type what should change (for example "She would never apologize here, make her deflect with a joke"), and one surgical pass applies exactly that to the message. The wand-menu picker has the same text box (leave it empty to run passes instead), and `/smarttavern-guide <what to fix>` does it for the last character message (without text it opens the box). Your text reaches the guided prompt as `{{findings}}`. The guided pass has its own connection profile (default: the profile of your first enabled pass that pins one), lookback, reasoning switch and prompt in the Passes tab. Like manual refinement it works on any character message and needs no fresh reply.

### Refinement guardrails

Every completed refinement pass is checked only for an empty reply payload. An explicit `<audit>PASS</audit>` without a reply wrapper keeps the current draft. There are no length, similarity, placeholder, repetition, or tag-format filters for refinement. Other internal calls retain their generation sanity checks.

An empty result or exhausted generation error pauses refinement with **Retry pass**, **Skip Pass**, and **Review** buttons. Review opens the returned output in a scrollable window with **Accept**, **Retry**, and **Skip Pass**. Accept uses the reviewed result and continues; when it contains no reply, Accept keeps the current draft. Retry repeats the same prompt using the last accepted draft. Skip discards the failed output and continues to the next pass. Only accepted outputs become swipes or `{{step:Name}}` values. The same workflow applies to dry runs without changing chat.

**Skip pass** is also available while a request is running, in the veil and the expanded activity log. **That's enough** ends the whole refinement run. Global Stop and chat changes cancel pending rejection and review windows.

Each refinement pass streams progress to the activity display and the reply veil: **Waiting for the provider**, **Reasoning** when thinking tokens arrive, **Audit** when audit output arrives, and **Rewriting reply** when edit operations or revised prose arrive. Stages follow observable output, so a pass may skip stages (for example, a clean audit needs no rewrite). Providers that hide reasoning or buffer their response remain on Waiting until visible output arrives. Retries and connection fallback reset the status to Waiting.

### Pass prompt macros

| Macro | Resolves to |
| --- | --- |
| `{{char}}` / `{{user}}` | Target character / your persona name |
| `{{card}}` | The character card flattened to text |
| `{{definitions}}` | The full stored profile as `## Field` blocks |
| `{{chat}}` / `{{chat:N}}` | The last N messages as `Name: text` (the message being refined is excluded) |
| `{{field:Name}}` | A single profile field (case-insensitive) |
| `{{step:Pass Name}}` / `{{steps}}` | An earlier pass's raw output / all earlier pass outputs as `[Name]` blocks |
| `{{findings}}` | Triage's findings for this pass as `- (pN) text` lines (empty without triage); the typed instructions in a guided run |
| `{{passes}}` | Triage prompt only: the automatic passes as `- Name: focus` lines |
| `{{draft}}` / `{{original_draft}}` | The current working draft / the original reply before any pass touched it. In surgical passes `{{draft}}` renders the numbered paragraphs; `{{draft_plain}}` gives the unnumbered working draft, `{{draft_paragraphs}}` forces the numbered rendering in any pass |

Unknown macros are left intact for SillyTavern's own substitution pass. Macros of removed features (`{{scene}}`, `{{story}}`, `{{must}}`, `{{style}}`, `{{needs}}`, `{{expansions}}`, …) are no longer resolved by SmartTavern; remove them from custom passes. The Results tab shows each pass's raw output and the final refined reply.

### Surgical refinement (edit modes)

Every pass picks how it may change the draft — the point is speed: a pass that touches 10% of the reply should not re-emit (and re-bill, and re-wait for) the other 90%.

**Full rewrite** is the classic contract: the model reasons inside `<audit>…</audit>` and returns the complete revised reply inside `<revised_reply>…</revised_reply>`, or `<audit>PASS</audit>` to keep the draft.

**Surgical edits** (the default for the preset passes and new passes) splits the draft into paragraphs automatically (blank lines; fenced code blocks stay atomic; single-newline drafts fall back to line granularity) and numbers them:

```
<p id="1">Alice stood beside the open window.</p>
<p id="2">She turned toward the door.</p>
```

The model then returns only what changes:

- `<edit id="2">She spun toward the door.</edit>` — the complete replacement text for paragraph 2
- `<delete id="3"/>` — drop a paragraph
- `<insert after="1">A new paragraph.</insert>` (`after="end"` appends)
- `<audit>PASS</audit>` — nothing needs changing; unchanged paragraphs are **never** re-emitted

For a phrase or sentence, prefer an exact text replacement:

```xml
<replace id="1"><find>stood beside the open window</find><with>sat beside the open window</with></replace>
```

`<find>` must match exactly once in that paragraph, including whitespace, punctuation and markup. Include more context if the phrase repeats. `<with></with>` deletes the matched chunk. Multiple replacements may target the same paragraph when they do not overlap; all refer to the draft as it appeared at the start of the pass. Surrounding text stays unchanged. Do not combine replacements with another operation on the same paragraph.

The patch is validated (ids must exist, no conflicting operations, no empty paragraph edits) and applied with the draft's original paragraph separators preserved. Missing, ambiguous or overlapping text matches reject the entire patch. Invalid patches are treated like any rejected pass: the Retry / Skip / Review popup opens with the exact issue, so even small or old models cannot corrupt the reply — worst case the pass is retried or skipped. `<revised_reply>` remains honored in surgical mode as a full-rewrite escape hatch, and models that ignore the protocol and echo the numbered draft, wrap it in one big `<edit>`, or add prose around their tags are all repaired into the same patch format instead of failing.

Default surgical prompts request operation tags only, without a written audit explanation. Existing unmodified surgical presets upgrade automatically; custom prompts remain intact. Actual latency depends on the model and its reasoning settings; smaller replacements reduce output tokens but do not eliminate the cost of reading the draft. To reduce calls further, combine checks into one pass. To reduce input, lower each pass's chat lookback or omit unnecessary definitions. Refinement passes run sequentially so later passes can inspect earlier edits.

The parser is deliberately hardened for weak/reasoning models (e.g. DeepSeek R1): unclosed tags salvage to end-of-output, `<think>` reasoning blocks are stripped, unquoted or misquoted attributes still parse, and there is no JSON anywhere in the protocol — a tag grammar cannot be corrupted the way a half-emitted JSON object can.

### Per-pass model routing

Each pass **and** the profile updater can pin any saved **Connection Manager profile** (`Extensions → Connection Manager` → create profiles there first). The default `Active connection` option uses whatever API/model is currently connected. Each pass call uses the profile's routing, API/model and credentials, with the pass's own sampling and without importing the profile's generation preset or instruct settings.

## Slash commands

`/smarttavern-profile`, `/smarttavern-update`, `/smarttavern-rebuild`, `/smarttavern-reset` (optional character name), `/smarttavern-refine [pass name]`, `/smarttavern-guide [what to fix]`, `/smarttavern-run` (refinement dry run) and `/smarttavern-hud`. Each also has an `/st-…` alias.

## Storage & privacy

- Global config: `extensionSettings.smarttavern` (in `settings.json`).
- Profiles: `chatMetadata.smarttavern = { version, profiles: { [avatar]: { fields, createdAt, updatedAt, source, lastDiff? } } }`, saved with the chat and invisible to the character card. `lastDiff` records the field-level before/after of the most recent background update.
- No secrets are stored; connection profiles reference the Connection Manager's own records.
- Every refined reply makes up to `1 (bootstrap) + 1 (triage, when on) + automatic passes` extra LLM calls, plus background profile updates and any retries or connection fallbacks. Mind your provider quota.

## Caveats

- **Structured output support varies by backend.** On Chat Completion sources SmartTavern sends `response_format: json_schema` for profile calls; providers that reject it fall back to a lenient parser, and failed updates keep the previous profile.
- Group-member detection via `name2` is how ST itself identifies the drafting member, but it is not a documented extension API. If a group generation ever targets the wrong member, the fallback (author of the last non-user message) takes over.
- Stopping a run cancels retries and queued passes. The active-connection API cannot always abort an individual request; its late result is then discarded.
- `extensions/shared.js` is internal to ST; the adapter prefers the context-exposed `ConnectionManagerRequestService` and degrades gracefully if it moves.
- The description override runs after ST's context budgeting, which counted the original description. A living profile much larger than the card's description can push the final prompt slightly over budget. Descriptions shorter than 12 characters are left untouched. Prompt inspectors (`dryRun`) and SmartTavern's own internal calls always see the original description.

## Roadmap

Gating the Craft pass (only when the reply is flat, or every N replies, with memory of recent additions so it does not repeat itself). A simple length guard for refinement. Hard per-field locks (Stable is a soft lock); update-diff preview before applying.

## License

AGPL-3.0 (matches SillyTavern).
