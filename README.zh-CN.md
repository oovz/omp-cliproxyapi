# omp-cliproxyapi

[English](README.md)

这是 [OMP](https://github.com/can1357/oh-my-pi) 的扩展，用来在 OMP 中使用 [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) 服务提供的模型。用服务地址和 API Key 登录后，即可照常选择模型。

## 限额与价格

模型的上下文窗口、输出上限和输入类型来自 CLIProxyAPI 公布的信息，没有对照上游服务验证。如果 CLIProxyAPI 没有公布，扩展会按 128,000 token 的上下文窗口和仅支持文本处理，请求中也不写输出上限。

Anthropic Messages 是例外，因为该协议要求每个请求都写明输出上限。如果 CLIProxyAPI 没有公布，上限按 16,384 token 处理，思考内容也计算在内。如果回复被截断，请按下文为该模型设置更大的 `maxTokens`。

`/cpa status` 显示 OMP 对当前模型实际采用的值。如果与 CLIProxyAPI 公布的不同，也会一并列出公布的值。

> [!IMPORTANT]
> CLIProxyAPI 不提供价格。价格为零，或 OMP 中显示 `free`，都表示价格未知，使用模型仍可能产生费用。

### 修正模型信息

在 OMP agent 目录的 `models.yml` 中添加该模型，然后重启 OMP。该目录通常是 `~/.omp/agent`。请使用完整的模型 ID，只写需要修改的字段：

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

| 字段                          | 含义                                                                                                                       |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `contextWindow`               | 上下文窗口，单位为 token                                                                                                   |
| `maxTokens`                   | 输出上限，单位为 token                                                                                                     |
| `omitMaxOutputTokens`         | 设置 `maxTokens` 时一并设为 `false`。否则，如果 CLIProxyAPI 没有公布输出上限，请求中不会写入你设置的值。                   |
| `input`                       | 输入类型：`text` 和 `image`                                                                                                |
| `cost`                        | 每百万 token 的价格，单位为美元。OMP 用它估算费用。                                                                        |
| `compat.uncachedInstructions` | `true` 表示以 developer 消息发送系统指令，`false` 表示放在 `instructions` 字段中发送。只对默认协议 OpenAI Responses 有效。 |

使用 Google Gemini 时，只写 `maxTokens` 即可设置输出上限。只有上限恰好为 16,384 token 时，才需要同时设置 `omitMaxOutputTokens: false`，因为 OMP 用这个数字表示上限未知。

模型 ID 可以使用通配符 `*`，例如 `team/*`。完整 ID 对应的设置优先。

这些设置只改变 OMP 的行为，不会提高上游服务的限额，也不会让模型支持图像。

### 不能修改的内容

- **协议**：不要设置 `api`，否则扩展会拒绝向该模型发送消息。
- **模型 ID**：不要在 `compat.extraBody` 中设置 `model`。使用 OpenAI Chat Completions 时，扩展同样会拒绝向该模型发送消息。
- **OMP 按名称固定的值**：对少数模型名称，OMP 使用自己的上下文窗口或输入类型，并忽略你的设置。例如在 OMP 19.8.14 中，`gpt-5.4` 的上下文窗口始终是 1,000,000 token。请用 `/cpa status` 查看结果。如需使用其他值，请在 CLIProxyAPI 中为该模型换一个别名。
- **地址和 Key**：`cliproxyapi` 下只能使用 `modelOverrides`。写入其他任何字段都会停用扩展，因为 OMP 可能会把你的 Key 发往其他地址。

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
