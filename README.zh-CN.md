# omp-cliproxyapi

[English](README.md)

这是 [OMP](https://github.com/can1357/oh-my-pi) 的扩展，用来在 OMP 中使用 [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) 服务提供的模型。用服务地址和 API Key 登录后，即可照常选择模型。

## 备用模型

请求失败时，OMP 可以换用另一个模型继续。只有在 OMP 的 `retry.fallbackChains` 设置中配置了备用模型，才会这样切换。扩展不会改动这项设置。

> [!WARNING]
> 提供备用模型的服务会收到对话内容，其中可能包括你的提示、之前的回复和工具结果，例如文件内容和命令输出。

CLIProxyAPI 拒绝 API Key，或上游服务拒绝请求时，OMP 也会切换。你主动取消时不会切换。

如果希望切换后仍使用 CLIProxyAPI，请只填写以 `cliproxyapi/` 开头的模型。下面的示例写在 OMP agent 目录的 `config.yml` 中，该目录通常是 `~/.omp/agent`：

```yaml
retry:
  fallbackChains:
    cliproxyapi/first-model:
      - cliproxyapi/second-model
```

CLIProxyAPI 可能会用另一个上游服务来提供第二个模型。要停用所有备用模型，请将 `retry.modelFallback` 设为 `false`。
