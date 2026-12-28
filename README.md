# omp-cliproxyapi

[简体中文](README.zh-CN.md)

An extension for [OMP](https://github.com/can1357/oh-my-pi) that adds the models of your [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) service. You sign in with the address of the service and an API key, then choose a model as usual.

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
