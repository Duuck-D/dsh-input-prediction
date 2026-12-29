[中文](./README.md) · **English**

# Input prediction for DSH 0.4 Web

Pause while typing and press **Tab** to add the grey text to your draft. Press **Esc** to dismiss it. After the assistant finishes a reply, the plugin can suggest up to three follow-ups above the empty composer. **Clicking a follow-up sends it immediately.**

Completions send your draft to the selected model before you submit it. Both features can include recent conversation text and may use quota or incur charges. Both are on by default. You can turn them off separately in the plugin settings.

Switching models cancels pending predictions. If you switch back quickly, the plugin ignores delayed updates from the intermediate model to avoid requesting an extra set of follow-ups.

## Install or update

This fork supports DSH Web 0.4 starting with `0.4.0-rc.1`, including `0.4.0-rc.2`. The plugin uses the same Node.js and pnpm installation as DSH and requires no build step.

**Install or update to v0.2.2.** Run these commands on the machine hosting DSH Web. If you use an earlier release of this fork, keep the same Web profile to preserve your settings and follow-up count.

```sh
dsh --version
dsh plugin --profile web add github:Duuck-D/dsh-input-prediction#v0.2.2
```

**Development version.** To try the latest changes, install from the main branch.

```sh
dsh plugin --profile web add github:Duuck-D/dsh-input-prediction#main
```

If your Web profile has a different name, replace `web` in the command. Follow any reload instructions from DSH and refresh the browser. Open **Plugins → Installed → Input prediction → Settings** in the sidebar. You can also search for `dsh-input-prediction`.

**Upgrading from upstream.** If you installed `0.2.0` from npm, use one of the GitHub commands above in the same Web profile to switch to this fork’s `0.2.2`. Your feature switches and follow-up count are preserved. Both packages are named `dsh-input-prediction`. Installing by name alone selects the upstream package from npm.

**Updating a GitHub installation.** Repeating the same `#main` command can leave an older commit locked in place. Copy the desired commit’s full 40-character SHA from the [commit history](https://github.com/Duuck-D/dsh-input-prediction/commits/main). In the development command, replace `main` after `#` with that SHA and run it again. After reloading, check the version on the plugin details page.

If you have a local checkout, you can install an archive instead. Run the following in the repository root and keep the resulting file for future reinstalls.

```sh
npm pack --ignore-scripts
dsh plugin --profile web add ./dsh-input-prediction-0.2.2.tgz
```

To uninstall, run `dsh plugin --profile web remove dsh-input-prediction`. Your preferences stay in place. To reinstall, run the GitHub or local archive installation command again in the same profile.

## Using the suggestions

**Inline completions** appear after you pause for about 320 ms with the caret at the end of a draft. Tab inserts just the visible suggestion. You can edit or undo the insertion. Moving the caret, switching conversations or changing the draft dismisses stale text. Tab keeps its usual behavior while you compose text with an input method or select a command or file.

![A draft asking to add a feature to a table, with “add bulk import” suggested in grey](assets/ghost-completion.png)

**Follow-ups** appear when the reply is complete and the composer is empty. Click a suggestion to send it or × to dismiss the group. Choose a limit of one, two or three suggestions in settings. Before sending, the plugin checks the conversation, draft and attachments again to avoid sending text you just started typing.

![Three follow-ups offer a sample file, a test with an empty file and a list of changed files](assets/reply-chips.png)

**Settings** take effect on the current page as soon as they are saved. The screenshots show DSH 0.4 Web in Chinese with a local mock model. The top switch controls inline completions, the second controls follow-ups, and the bottom row sets their maximum count.

![Both prediction switches are on and the number of follow-ups is set to three](assets/settings.png)

### Using Codex subscription predictions

If you use [dsh-codex-subscription](https://github.com/WSL043/dsh-codex-subscription), turn on **Input predictions (Beta)** under **Settings → Codex → Models** and select a GPT model from that provider. The behavior below was tested with the subscription plugin’s 3.6.4 and 3.7.0 clients and simulated services.

- **Empty composer.** Codex handles the suggestion. Tab or a click fills the draft and leaves sending up to you. This plugin pauses its follow-ups even when Codex returns no suggestion or your account has no prediction access.
- **While typing.** This plugin offers inline completions. After you accept a Codex suggestion, it waits for your next edit before offering more text.
- Turn off Codex predictions or switch to another provider to restore this plugin’s follow-ups. The current provider determines which feature runs, even when model names match. The two plugins have independent controls.

## Models and privacy

- Predictions use the current conversation’s model, falling back to the DSH default when none is selected. If reasoning cannot be disabled, the plugin picks the lowest supported effort. You do not need to enter an extra API key.
- Context includes your text and the assistant’s visible replies from this conversation. Drafts starting with `/` are skipped. The plugin detects some common credential formats but may miss sensitive data. Before handling confidential content, turn off both features and any separate Codex predictions.
- Only the authenticated DSH Web owner can use the plugin endpoints. This fork removes the transcript inspection and client telemetry endpoints. Optional diagnostics are disabled by default and record only timestamps, events, status and elapsed time.
- The switches and suggestion count are saved in `$DSH_HOME/input-prediction.settings.json` and override configuration defaults. Profiles sharing a `DSH_HOME` share that file by default.

### Customizing the model and context

To limit completions to the draft and omit conversation history, add the following entry to your Web profile’s `cordis.patch.yml`. This also disables follow-ups, which require a previous reply.

```yaml
- id: dsh-input-prediction
  config:
    contextMessages: 0
```

If an entry with this id already exists, merge the setting into its `config` and reload the profile. See [cordis.patch.yml](cordis.patch.yml) for all defaults.

| Option | Configuration | Default |
| --- | --- | --- |
| Fixed prediction model | Set `provider` and `model` together | Both blank, following the conversation |
| Context size | `contextMessages`, `contextChars` | Last 16 messages, up to 600 characters each |
| Completion and follow-up length | `maxSuggestionChars`, `chipMaxChars` | 60 and 40 characters respectively |
| Writing style | `styleHint` | Blank. Anything you enter is also sent to the model |
| Request timeout | `requestTimeoutMs` | 20,000 milliseconds |
| Preferences and diagnostics | `settingsFile`, `debugLog` | Default preferences file, logging off |

## Troubleshooting

**No inline completion?** Check that a model is selected, the caret is at the end and the composer has no attachments, references or open menus. Drafts longer than 4,000 UTF-16 code units are skipped. The model may also return nothing. Results for the same draft in the same turn are cached in memory for 60 seconds. After a failure, retries pause for 15 seconds.

**No follow-ups?** Check that the reply has finished, the send queue is empty and `contextMessages` is greater than zero. If you use Codex, check its separate **Input predictions (Beta)** switch.

Developers can run `npm test` in the repository. With DSH, pnpm and Chrome installed, run `npm ci --ignore-scripts` and `npm run test:web` to test a temporary Web profile with a mock model.

To test both versions, replace the paths below with the two DSH entry points. The script checks both versions, then runs the same Web tests on each without changing your global DSH installation.

```sh
npm run test:web:compat -- /path/to/rc1/lib/bin.js /path/to/rc2/lib/bin.js
```

[MIT license](./LICENSE) · © 2026 [fishcg](https://github.com/fishcg/dsh-input-prediction)
