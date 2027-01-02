# omp-cliproxyapi

[简体中文](README.zh-CN.md)

[OMP](https://github.com/can1357/oh-my-pi) can list and use the models and aliases from your [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) service on Windows, macOS and Linux. Sign in once per profile instead of configuring each model separately.

## Install and sign in

1. **Remove the community plugin first** if you have it: `omp plugin uninstall omp-cliproxyapi-provider`. Both plugins register `cliproxyapi`. This extension neither detects the other plugin nor takes over its login.
2. **Check your model file before starting OMP.** In the profile's agent directory (usually `~/.omp/agent`), OMP reads the first existing file in this order: `models.yml`, `models.yaml`, `models.json`. Rename or remove any hand-written `providers.cliproxyapi` entry, or keep only `modelOverrides` under it. **OMP itself can send a saved key to the old address**, even when the extension refuses to load the provider. If the file is unreadable or there's a conflict, `/cpa` explains what to fix. Restart OMP after editing.
3. Install the npm release with `omp plugin install omp-cliproxyapi`. If you have the archive instead, use `omp plugin install omp-cliproxyapi@file:/path/to/omp-cliproxyapi-0.1.0.tgz` with its absolute path and forward slashes, including on Windows.
4. Start `omp`, run `/login` and choose **CLIProxyAPI**. Confirm the service root (press Enter for `http://127.0.0.1:8317` on first use). **With `http://`, the key and conversation travel in plain text.** Use `https://` over a network. Enter an ordinary CLIProxyAPI key, not a management key, at the masked prompt.
5. **Run `/model` before sending a message.** OMP may automatically select an expensive model after login. Choose the exact `cliproxyapi/` model you want. The default zero prices and `free` label mean **price unknown**, not free.
6. Run `/cpa` to check the address, model and protocol. You can now send a message. Before using sensitive data, check the settings for [fallback models](#fallback-models), [web search](#web-search) and [remote compaction](#remote-compaction).

> [!WARNING]
> If an old plugin's Codex model is still selected and OMP opens a WebSocket in advance, a proxy that decrypts TLS and whose certificate OMP trusts can see a saved key, even before you type. Avoid that proxy during migration and start a fresh session rather than resuming the old model.

### Versions and scope

| Program     | Minimum | Tested                                                                           |
| ----------- | ------- | -------------------------------------------------------------------------------- |
| OMP         | 19.8.14 | 19.8.14                                                                          |
| CLIProxyAPI | 7.1.3   | 8.1.38; also 7.1.3 for login, discovery and conversation over all four protocols |

Newer OMP versions can work if the required interfaces are present. `/cpa status` marks them as untested. On an older or incompatible OMP, `/cpa` explains why the provider is unavailable. Prompts and errors are in English.

Version 0.1.0 connects to one service per profile. It does not manage CLIProxyAPI, generate images, provide a dedicated classifier or use the Codex-specific `openai-codex-responses` protocol or `persistent` thinking. A working client protocol does not prove that any particular upstream model supports a feature.

## Check or change the connection

| In OMP               | What happens                                                                                                                                    |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `/cpa`               | Show status and the command list.                                                                                                               |
| `/cpa status`        | Show the real address, login, catalog age, last refresh failure, routing and the current model's protocol, transport, limits and optimizations. |
| `/cpa url`           | Show just the address and connection state.                                                                                                     |
| `/cpa url <address>` | Change the address. Choose **Enter a new key** or, after checking the destination, **Keep the current key** if offered.                         |
| `/cpa key`           | Enter a new key for the current address. Never put the key on the command line.                                                                 |
| `/logout`            | Select CLIProxyAPI to remove the login. New requests stop. The address and routing preference remain.                                           |

The display commands make no requests and never show the key. `/session` shows the placeholder `https://cliproxyapi.invalid/v1` so that OMP doesn't keep a real address in model entries. Use `/cpa` for the actual address.

- **Address:** Include the port and any path prefix, but no credentials, query or fragment. For a new address ending in `/v1`, the extension first tries the root without that suffix, then the full address if needed. A rejected key stops the check. Redirects are not followed. Use the final address and OMP's proxy and certificate settings. For a private CA, set `NODE_EXTRA_CA_CERTS` to its certificate file and restart OMP.
- **Key:** Supply it only through the login or connection prompts. `/login` hides input; the terminal command `omp login` **echoes it**. `/cpa` needs a UI, not print mode or headless RPC. In editors using ACP a request for masked input counts as cancelled. Use the OMP terminal interface to change the address or key.
- **Storage:** OMP saves the login locally and reuses it after a restart. A successful login replaces older logins for this provider. OMP's remote credential broker (auth broker), keys from environment variables and `--api-key` are unsupported. Restart without `--api-key` before changing the connection. If an environment variable has the same **name** as your key, OMP would substitute its value, so the extension blocks the login. Rename the variable and restart, or use a different key.

The extension checks the new address and key against the model list before saving them. A failed or cancelled check leaves the old connection usable. If the connection was saved but the list wasn't updated, run `/cpa refresh`.

A request already underway, including a WebSocket that's opening, can finish on the old connection. The next request uses the new one, including in subagents and other windows of this profile. It won't reuse the old socket. Other windows may still show old models: run `/cpa refresh` there. If the new service lacks your model, nothing goes to that model until you choose another with `/model`.

### Profile settings

The extension saves two settings in `omp-cliproxyapi.json` in the agent directory:

| Setting              | Default                 | Change with                             |
| -------------------- | ----------------------- | --------------------------------------- |
| `baseUrl`            | `http://127.0.0.1:8317` | `/cpa url <address>`                    |
| `routeByModelFamily` | `false`                 | `/cpa routing on` or `/cpa routing off` |

The file also holds `binding`, a salted fingerprint of the address and key, not the key. `omp-cliproxyapi-catalog.json` holds the latest model list for that connection. The extension checks the connection before sending authenticated requests, including tool results and searches through CLIProxyAPI. Editing `baseUrl` by hand breaks the match and stops requests. Confirm the connection with `/login` or `/cpa key`. Repair damaged settings before signing in again.

## Refresh models and choose a protocol

Run `/cpa refresh` after adding a model or alias. It refreshes only CLIProxyAPI. OMP also refreshes automatically, for example when you open the picker or first start OMP after its two-hour cache expires.

The extension lists visible models from `/v1/models?client_version=pi`. If the server returns only `data` instead of `models`, update CLIProxyAPI or check that your proxy keeps the query string. A listing doesn't guarantee chat support.

**By default every model uses standard OpenAI Responses**, regardless of its name. `/cpa routing on` also reads `/v1/models` and matches each full ID to its `owned_by` value, case sensitively. Only an unambiguous match changes the protocol. These paths follow the service root, including any prefix:

| Owner with routing on                                                   | Client protocol         | Request path                                        |
| ----------------------------------------------------------------------- | ----------------------- | --------------------------------------------------- |
| `anthropic`                                                             | Anthropic Messages      | `/v1/messages` (may include `?beta=true`)           |
| `google`, `antigravity`                                                 | Gemini GenerateContent  | `/v1beta/models/{id}:streamGenerateContent?alt=sse` |
| `moonshot`                                                              | OpenAI Chat Completions | `/v1/chat/completions`                              |
| Anything else, including `openai`, `xai`, missing or conflicting owners | OpenAI Responses        | `/v1/responses`                                     |

`/cpa routing` shows the setting and model counts by protocol. `/cpa routing off` restores Responses for all models. The setting survives restarts. Without a connection it applies at the next login. Routing chooses the protocol between OMP and CLIProxyAPI, not the upstream service. The extension never tries a different protocol after a refusal.

- **Failed refresh or switch:** If a required list can't be fetched, the previous list, setting and protocols stay in use. Without a usable list, requests stop. If CLIProxyAPI rejects the key during refresh, the old list is discarded and routing stays set. Replace the key with `/cpa key`. If the owner list alone keeps failing, run `/cpa routing off` before reconnecting. If the current service is down too, run `/logout` first.
- **Removed or changed model:** A successful empty list disables the old selection too. Use `/model` to reselect. Other open windows refuse models whose protocol changed until `/cpa refresh`. WebSocket and native tool changes apply to the next request. OMP applies changes to the protocol, limits, inputs, thinking levels and level updates with a notice after the current reply. Waiting for background work doesn't delay this.
- **Protocol changed mid-reply:** The next request in that reply stops, even if it carries a tool result. Send another message to continue. OMP converts the history and tool calls without rerunning them. Visible reasoning becomes ordinary text; hidden reasoning is omitted. Running subagents also stop on a protocol mismatch; new ones use the new protocol.
- **Alias or address refused:** Gemini puts the ID in the URL. Slashes are fine, but not `?`, `#`, `%`, a backslash or a path segment equal to `.` or `..`. Change the alias or run `/cpa routing off`. Chat Completions doesn't work if the address contains `.openai.azure.com`, even in the path, because OMP rewrites the URL.

## WebSockets

Streaming uses server-sent events (SSE) by default. In `/settings` → **Providers**, turn **OpenAI Responses WebSockets** (`providers.openaiResponsesWebsockets`) on or off. The change applies from the next message and affects other Responses providers too.

Only standard Responses can use a WebSocket. CLIProxyAPI must announce `prefer_websockets: true` for the model, OMP must request a WebSocket for this call, and the call must have session state. `/cpa status` explains eligibility for the main session, not whether OMP has already switched to SSE.

To disable WebSockets only for CLIProxyAPI, find the model ID or add `"*"` for all models under `providers.cliproxyapi.modelOverrides`. Set `preferWebsockets: false` there and restart OMP. An exact ID takes priority. Setting it to `true` cannot turn on a disabled OMP setting.

| What happened                                                                | What to do                                                                                                                                                                                                                 |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Connection failed before sending, or handshake returned 404, 405, 426 or 501 | OMP can use SSE at the same address if the connection still matches and you haven't cancelled.                                                                                                                             |
| Handshake returned 401, 403, a redirect or another error such as 503         | OMP stops the attempt without switching to SSE. Check the key for 401, permissions and proxies for 403, and the final address for redirects. If a proxy keeps returning `websocket upgrade rejected`, turn WebSockets off. |
| Socket closed after sending                                                  | The extension doesn't replay the message. OMP continues over SSE for that model in this session. With retries enabled, OMP can ask once more, which may cost you twice.                                                    |

> [!IMPORTANT]
> After the handshake, CLIProxyAPI 8.1.38 can close the socket without giving a reason when an upstream returns 401 or 403. With OMP retries off, you may see only `stream closed before a terminal response event was received`. To see the reason, disable WebSockets for your next attempt or enable OMP retries to let it ask again over SSE.

With nine or more simultaneous subagents, OMP may move some to worker threads. Those always use SSE and send the thinking level for the whole request, so changing it can lose prompt cache reuse. No setup is needed.

## Limits and prices

The context window, output limit and input types of a model are what CLIProxyAPI announces. They have not been tested against the upstream service. If CLIProxyAPI announces nothing, the extension assumes a context window of 128,000 tokens and text input only, and requests do not name an output limit.

Anthropic Messages is the exception, because every request in this protocol must name an output limit. If CLIProxyAPI announces none, the limit is 16,384 tokens, and thinking counts toward it. If replies are cut off, set a higher `maxTokens` for the model as shown below.

`/cpa status` shows what OMP uses and where that differs from the announced values. If CLIProxyAPI offers a larger context window, switch to it with `/extended-context on`.

CLIProxyAPI supplies no prices. Even a short first message can cost more than expected: in one trial a new conversation started with about 28,000 input tokens, mostly OMP's instructions. Set `cost` below to get estimates in OMP.

### Correct a model

Add the model to `models.yml` in the agent directory of OMP, usually `~/.omp/agent`, then restart OMP. Use the full model ID and include only the fields you want to change:

```yaml
providers:
  cliproxyapi:
    modelOverrides:
      team/my-model:
        contextWindow: 400000
        maxTokens: 100000
        omitMaxOutputTokens: false
        input: [text, image]
        cost:
          input: 1.25
          output: 10
          cacheRead: 0.125
          cacheWrite: 0
        compat:
          uncachedInstructions: true
```

| Field                         | Meaning                                                                                                                                                              |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `contextWindow`               | Context window in tokens                                                                                                                                             |
| `maxTokens`                   | Output limit in tokens                                                                                                                                               |
| `omitMaxOutputTokens`         | For Responses and Chat Completions, if CLIProxyAPI doesn't announce a limit, set `maxTokens` and set this field to `false` to send your limit.                       |
| `input`                       | Input types: `text` and `image`                                                                                                                                      |
| `cost`                        | US dollars per million tokens. OMP uses it to estimate costs.                                                                                                        |
| `compat.uncachedInstructions` | `true` sends system instructions as developer messages, `false` sends them in the `instructions` field. This applies only to OpenAI Responses, the default protocol. |

For Messages, `maxTokens` alone is enough. For Gemini it is enough except at exactly 16,384 tokens, the placeholder for an unknown limit. To send that number when no limit was announced, add `omitMaxOutputTokens: false`.

A model ID pattern can contain `*`, for example `team/*`. The entry with the exact ID takes priority.

These settings change what OMP does. They do not raise the limits of the upstream service or add image support to a model.

### What you cannot change

- **Protocol**: `api` is unsupported. If it changes the protocol, the extension refuses to send messages to that model. Remove it and restart OMP.
- **Model ID**: Chat Completions refuses `compat.extraBody.model` and `compat.whenThinking.extraBody.model`. Remove either override before using that model.
- **Values that OMP fixes by name**: for a few model names, OMP uses its own context window or input types and ignores yours. For example, `gpt-5.4` always has a context window of 1,000,000 tokens in OMP 19.8.14. Check the result with `/cpa status`. To use other values, give the model another alias in CLIProxyAPI.
- **Address and key**: under `cliproxyapi`, use only `modelOverrides`. Any other field disables the provider. Authentication headers cannot replace your login.

## Thinking, caching and tools

OMP offers the thinking levels that both the catalog and protocol support. If none are listed, you can still chat. When you switch models, check OMP's status line: it can adjust the level without a separate notice. A refresh that changes your level does give a notice.

- **Thinking off:** For models with levels, Responses and Chat Completions send `none`, Messages sends `disabled` and Gemini asks for the lowest level. CLIProxyAPI decides what goes upstream. A model that can't turn thinking off may still use its lowest level. OMP forces thinking for some model names.
- **Paired models:** OMP can show `kimi-k2` and `kimi-k2-thinking` as one model. Normally, off selects the first ID without a thinking parameter; any level selects the second. `/cpa status` shows the actual ID.
- **Prompt cache:** OMP keeps instructions, tools and earlier messages in order and reuses its cache key when available. With `cacheRetention` set to `none`, it omits the key. The upstream service decides what it can reuse.
- **Level changes:** When CLIProxyAPI announces support, Responses can send the new level as a `configuration_update` without changing the start of the request. This needs caching and session state but no extra setting. Check **Thinking level updates** in `/cpa status`. Turning thinking off and back on changes the start both times.
- **Native grammar tools:** Responses uses the native format automatically when CLIProxyAPI announces support and the tool has a grammar. With OMP's defaults this affects only `edit`. Otherwise OMP sends functions. Check **Native grammar tools** in `/cpa status`.

For Codex API key channels, CLIProxyAPI 8.1.38 can announce level updates but convert them to ordinary levels unless the server's model entry sets `support-configuration-update: true`. The level still changes, but the upstream may lose cache reuse and charge more. OMP can't detect this. Enable that server option only if the upstream accepts updates. According to the server source, ChatGPT logins don't need it; that case hasn't been tested.

With Messages, OMP identifies itself as Claude Code: it prepends fixed identity text, prefixes tool names with `_`, uses a `claude-cli` user agent and includes an installation-derived ID in `metadata.user_id`. The default cache lifetime is five minutes. Even with caching off, OMP leaves one cache breakpoint on the identity text.

### If the upstream returns 400 or 422

Check which field the error names. For the affected model in `modelOverrides`, change only the relevant setting and restart OMP:

| Rejected field         | Fix                                                                                                                                                                                                           |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `developer` message    | Set `compat.uncachedInstructions: false` to use top-level `instructions`. OMP normally chooses developer messages for recognized GPT-6.2 and newer names. The example above shows how to opt in for an alias. |
| `configuration_update` | Set `compat.supportsConfigurationUpdate: false` to send the thinking level on each request instead.                                                                                                           |

## Retries and charges

The extension doesn't replay a cancelled, refused or interrupted request. OMP can make a correction after an explicit rejection, wait for `Retry-After` or retry according to its session settings. Set `retry.enabled: false` to disable session retries and model fallback. This does **not** disable every extra request:

- Tool results require another request. OMP can also request titles and summaries separately.
- For a long Gemini reply, OMP can make **up to four attempts** to fetch the next part with a `continuationToken`, even with session retries off. Each attempt can be billed.
- CLIProxyAPI itself can switch credentials or retry upstream. One client request can incur multiple charges.

If CLIProxyAPI rejects your key, use `/cpa key`. Other 401 or 403 responses can mean an upstream or proxy denied access. If one CLIProxyAPI connects to another over an OpenAI-compatible channel, a rejected **channel key** can look like a rejection of your key. If `/cpa refresh` still works, your key was accepted. Ask the administrator to check the upstream key.

## Fallback models

OMP can continue with another model when a request fails. It does this only if you have set up fallback models in its `retry.fallbackChains` setting. The extension does not change that setting.

> [!WARNING]
> The service that provides the fallback model receives the conversation. This can include your prompts, earlier replies and tool results, such as file contents and command output.

With fallback enabled, OMP can switch even when CLIProxyAPI rejects your key or an upstream refuses access. Another provider uses its own credentials, not your CLIProxyAPI key. Cancelling does not trigger a switch.

To keep using CLIProxyAPI after a switch, list only models that start with `cliproxyapi/`. This example goes into `config.yml` in the agent directory of OMP, usually `~/.omp/agent`:

```yaml
retry:
  fallbackChains:
    cliproxyapi/first-model:
      - cliproxyapi/second-model
```

CLIProxyAPI may use a different upstream service for the second model. To turn off all fallback models, set `retry.modelFallback` to `false`.

## Web search

**By default, OMP tries third-party search services that need no key first.** They can receive the query before CLIProxyAPI does. Set `providers.webKeyless: false` in OMP to skip those services. This still allows CLIProxyAPI and other services you've configured. After a failure OMP reports the error and can try other search services, including those in `retry.fallbackChains.web`.

Search through CLIProxyAPI requires upstream support and a name OMP recognizes: GPT-5 or later over Responses, Claude 4 or later over Messages, or Gemini 2 or later over Gemini. For Claude and Gemini, use `/cpa routing on`. Chat Completions and the separate `omp q` command can't search through this extension.

OMP may choose a cheaper listed model such as `gpt-6-luna`, `claude-haiku-4-5` or `gemini-2.5-flash`. Gemini search can make up to four attempts on 429 or 503. Each can be billed. It can also contact Google without your key to resolve source links.

## Remote compaction

Ordinary conversation summaries through CLIProxyAPI use the same connection checks as chat. Two optional OMP settings bypass the extension. Both are off by default. Use only endpoints you trust:

| OMP setting                                                                          | What the endpoint receives                                                                                          |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `compaction.remoteEndpoint`                                                          | Conversation content to summarize. OMP also sends the current key **only if the path ends in `/chat/completions`**. |
| A model's `modelOverrides` with `remoteCompaction` enabled and an endpoint specified | Conversation content **and the current key**, regardless of the endpoint path.                                      |
