# omp-cliproxyapi

[简体中文](README.zh-CN.md)

An extension for [OMP](https://github.com/can1357/oh-my-pi) that adds the models of your [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) service. You sign in with the address of the service and an API key, then choose a model as usual.

## Limits and prices

The context window, output limit and input types of a model are what CLIProxyAPI announces. They have not been tested against the upstream service. If CLIProxyAPI announces nothing, the extension assumes a context window of 128,000 tokens and text input only, and requests do not name an output limit.

Anthropic Messages is the exception, because every request in this protocol must name an output limit. If CLIProxyAPI announces none, the limit is 16,384 tokens, and thinking counts toward it. If replies are cut off, set a higher `maxTokens` for the model as shown below.

`/cpa status` shows the values that OMP uses for the current model. If CLIProxyAPI announces something else, it shows that too.

> [!IMPORTANT]
> CLIProxyAPI does not provide prices. A price of zero, or the label `free` in OMP, means that the price is unknown. The model can still cost money.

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
| `omitMaxOutputTokens`         | Set it to `false` together with `maxTokens`. Otherwise requests do not name the limit if CLIProxyAPI does not announce one.                                          |
| `input`                       | Input types: `text` and `image`                                                                                                                                      |
| `cost`                        | US dollars per million tokens. OMP uses it to estimate costs.                                                                                                        |
| `compat.uncachedInstructions` | `true` sends system instructions as developer messages, `false` sends them in the `instructions` field. This applies only to OpenAI Responses, the default protocol. |

With Google Gemini, `maxTokens` is enough to set an output limit. You need `omitMaxOutputTokens: false` as well only for a limit of exactly 16,384 tokens, because OMP uses that number when the limit is unknown.

A key can contain `*`, for example `team/*`. The entry with the exact ID takes priority.

These settings change what OMP does. They do not raise the limits of the upstream service or add image support to a model.

### What you cannot change

- **Protocol**: do not set `api`. The extension refuses to send messages to that model.
- **Model ID**: do not set `model` in `compat.extraBody`. With OpenAI Chat Completions, the extension refuses to send messages to that model too.
- **Values that OMP fixes by name**: for a few model names, OMP uses its own context window or input types and ignores yours. For example, `gpt-5.4` always has a context window of 1,000,000 tokens in OMP 19.8.14. Check the result with `/cpa status`. To use other values, give the model another alias in CLIProxyAPI.
- **Address and key**: under `cliproxyapi`, use only `modelOverrides`. Any other field turns the extension off, because OMP could then send your key to another address.

## Fallback models

OMP can continue with another model when a request fails. It does this only if you have set up fallback models in its `retry.fallbackChains` setting. The extension does not change that setting.

> [!WARNING]
> The service that provides the fallback model receives the conversation. This can include your prompts, earlier replies and tool results, such as file contents and command output.

OMP also switches when CLIProxyAPI rejects your API key or when an upstream service refuses a request. It does not switch when you cancel.

To keep using CLIProxyAPI after a switch, list only models that start with `cliproxyapi/`. This example goes into `config.yml` in the agent directory of OMP, usually `~/.omp/agent`:

```yaml
retry:
  fallbackChains:
    cliproxyapi/first-model:
      - cliproxyapi/second-model
```

CLIProxyAPI may use a different upstream service for the second model. To turn off all fallback models, set `retry.modelFallback` to `false`.
