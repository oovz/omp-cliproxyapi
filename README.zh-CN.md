# omp-cliproxyapi

[English](README.md)

在 Windows、macOS 和 Linux 上，用 [OMP](https://github.com/can1357/oh-my-pi) 访问 [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) 的模型。每个档案只需登录一次，OMP 就会列出服务提供的模型和别名，无需逐个配置。

## 安装与登录

1. **先移除社区插件**。如果安装过，请执行 `omp plugin uninstall omp-cliproxyapi-provider`。两个插件都注册了 `cliproxyapi`，本扩展不会检测另一个插件是否存在，也不接管它的登录。
2. **启动 OMP 前先检查模型配置文件。** 在当前档案的 agent 目录（通常是 `~/.omp/agent`）中，OMP 按 `models.yml`、`models.yaml`、`models.json` 的顺序读取第一个存在的文件。手写的 `providers.cliproxyapi` 条目请改名、删除，或只保留其中的 `modelOverrides`。即使扩展拒绝注册提供方，**OMP 自己仍可能把已保存的 Key 发往旧地址**。如果文件无法读取或配置冲突，`/cpa` 会说明如何处理。修改后重启 OMP。
3. 从 npm 安装时执行 `omp plugin install omp-cliproxyapi`。如果已有安装包，改用 `omp plugin install omp-cliproxyapi@file:/path/to/omp-cliproxyapi-0.1.0.tgz`，换成安装包的绝对路径，在 Windows 上也要用正斜杠。
4. 启动 `omp`，执行 `/login`，选择 **CLIProxyAPI**。确认服务根地址（首次登录时直接回车使用 `http://127.0.0.1:8317`）。**使用 `http://` 时，Key 和对话内容都以明文传输。** 跨网络访问请用 `https://`。在遮挡输入的提示框中填写 CLIProxyAPI 的普通 Key，不要填管理密钥。
5. **发消息前先用 `/model` 选模。** 登录后 OMP 可能自动选中昂贵的模型。请核对所选 `cliproxyapi/` 模型的完整名称。默认的零价格和 `free` 标签都表示**价格未知**，不代表免费。
6. 执行 `/cpa` 核对地址、模型和协议，就可以发消息了。处理敏感信息前，请检查[备用模型](#备用模型)、[联网搜索](#联网搜索)和[远程压缩](#远程压缩)的设置。

> [!WARNING]
> 如果当前仍选中了旧插件留下的 Codex 模型，且 OMP 提前建立 WebSocket 连接，那么能解密 TLS 且证书受 OMP 信任的代理，可能在你输入消息前就看到已保存的 Key。迁移时请避开这类代理，并新建会话，不要恢复旧模型的会话。

### 版本与范围

| 程序        | 最低版本 | 已测版本                                              |
| ----------- | -------- | ----------------------------------------------------- |
| OMP         | 19.8.14  | 19.8.14                                               |
| CLIProxyAPI | 7.1.3    | 8.1.38；另用 7.1.3 测过登录、模型发现和四种协议的对话 |

新版 OMP 如果保留了所需接口，仍可使用，`/cpa status` 会标明未经测试。如果 OMP 版本过旧或不兼容，`/cpa` 会说明提供方不可用的原因。提示和错误信息均为英文。

0.1.0 每个档案只连接一个服务，不管理 CLIProxyAPI，不生成图片，不提供分类器专用模型，也不使用 Codex 专用的 `openai-codex-responses` 协议或 `persistent` 推理选项。客户端协议能用，不代表某个具体的上游模型支持相应功能。

## 查看或更换连接

| OMP 命令             | 用途                                                                                                                      |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `/cpa`               | 显示状态和命令列表。                                                                                                      |
| `/cpa status`        | 显示真实地址、登录状态、目录获取时间、最近的刷新失败、路由，以及当前模型的协议、传输方式、限额和优化项。                  |
| `/cpa url`           | 只显示地址和连接状态。                                                                                                    |
| `/cpa url <address>` | 更换地址。选择 **Enter a new key**（输入新 Key）。如果有 **Keep the current key**（保留当前 Key）选项，核对接收方后再选。 |
| `/cpa key`           | 为当前地址输入新 Key。不要把 Key 写在命令行中。                                                                           |
| `/logout`            | 选择 CLIProxyAPI，删除登录。此后不再发出新请求，地址和路由设置保留。                                                      |

查看状态的命令不联网，也不显示 Key。`/session` 显示的是占位地址 `https://cliproxyapi.invalid/v1`，以免 OMP 在模型条目中保留真实地址。请用 `/cpa` 查看实际地址。

- **地址**：可以带端口和路径前缀，不要带用户名、密码、查询参数或片段。新地址以 `/v1` 结尾时，扩展先去掉该后缀尝试连接，必要时再试完整地址。Key 被拒绝后立即停止验证。扩展不跟随重定向，请填写最终地址。代理和证书沿用 OMP 的设置。使用私有 CA 时，将 `NODE_EXTRA_CA_CERTS` 设为该 CA 的证书文件路径，再重启 OMP。
- **Key**：只能在登录或更换连接的提示框中输入。会话内的 `/login` 会遮挡输入，终端命令 `omp login` **会显示你输入的 Key**。`/cpa` 需要交互界面，不能在 print 模式或无界面 RPC 中使用。通过 ACP 连接的编辑器会把遮挡输入的请求视为取消，请在 OMP 终端界面更换地址或 Key。
- **保存位置**：OMP 将登录保存在本机，重启后可以复用。成功登录会替换此提供方的旧登录。不支持 OMP 的远程凭据代理（auth broker）、从环境变量读取 Key 或使用 `--api-key`。如果启动时用了 `--api-key`，请去掉该参数并重启，再更换连接。如果某个环境变量的**名称**恰好就是你的 Key，OMP 会用变量值替换它，因此扩展会阻止使用这份登录。请将变量改名并重启，或换一把 Key。

扩展用新地址和 Key 获取模型列表，验证通过才保存。验证失败或取消时，原连接仍可用。如果已保存连接但列表未更新，请执行 `/cpa refresh`。

已经发出的请求，包括正在建立 WebSocket 连接的请求，可以在原连接上完成。下一次请求使用新连接，不会复用原来的 WebSocket，子代理和同一档案的其他窗口也一样。其他窗口可能还显示旧模型，请在这些窗口中执行 `/cpa refresh`。新服务没有当前模型时，扩展不再向该模型发请求，请用 `/model` 另选一个。

### 档案设置

扩展在 agent 目录的 `omp-cliproxyapi.json` 中保存两项设置：

| 设置                 | 默认值                  | 修改方式                                |
| -------------------- | ----------------------- | --------------------------------------- |
| `baseUrl`            | `http://127.0.0.1:8317` | `/cpa url <address>`                    |
| `routeByModelFamily` | `false`                 | `/cpa routing on` 或 `/cpa routing off` |

文件中还有 `binding`，即地址与 Key 的加盐指纹，不含 Key 本身。`omp-cliproxyapi-catalog.json` 保存该连接最新的模型列表。扩展在发送带认证信息的请求前核对连接，包括工具结果回传和经 CLIProxyAPI 的搜索。手工修改 `baseUrl` 会导致指纹不匹配，扩展随即停止发送。请用 `/login` 或 `/cpa key` 重新确认连接。配置文件损坏时，先修复再登录。

## 刷新模型与选择协议

添加模型或别名后，执行 `/cpa refresh`，只刷新 CLIProxyAPI。OMP 也会自动刷新，例如打开选模界面时，或两小时的缓存过期后首次启动时。

扩展从 `/v1/models?client_version=pi` 列出可见模型。如果服务只返回 `data` 而没有 `models`，请更新 CLIProxyAPI，或检查代理是否保留了查询参数。列出的模型不一定支持对话。

**默认所有模型都走标准 OpenAI Responses**，与名称无关。执行 `/cpa routing on` 后，扩展还会读取 `/v1/models`，用完整 ID 匹配 `owned_by`，区分大小写。只有归属明确且命中例外时才改变协议。下表中的路径都接在服务根地址之后，保留原有前缀：

| 开启路由后的归属                               | 客户端协议              | 请求路径                                            |
| ---------------------------------------------- | ----------------------- | --------------------------------------------------- |
| `anthropic`                                    | Anthropic Messages      | `/v1/messages`（可能带 `?beta=true`）               |
| `google`、`antigravity`                        | Gemini GenerateContent  | `/v1beta/models/{id}:streamGenerateContent?alt=sse` |
| `moonshot`                                     | OpenAI Chat Completions | `/v1/chat/completions`                              |
| 其他情况，包括 `openai`、`xai`、归属缺失或冲突 | OpenAI Responses        | `/v1/responses`                                     |

`/cpa routing` 显示当前设置和各协议的模型数。`/cpa routing off` 让所有模型恢复使用 Responses。设置在重启后保留。未连接时，设置在下次登录时生效。路由只决定 OMP 与 CLIProxyAPI 之间使用的协议，不指定上游渠道。请求被拒绝后，扩展不会换协议重发。

- **刷新或切换失败**：取不到所需目录时，沿用原有列表、设置和协议。没有可用列表时停止发送。如果 CLIProxyAPI 在刷新时拒绝 Key，扩展会丢弃旧列表，保留路由设置。请用 `/cpa key` 更换 Key。如果持续取不到归属目录，请先执行 `/cpa routing off` 再重新连接。如果当前服务也已不可用，先执行 `/logout`。
- **模型被移除或变更**：成功取得空列表同样会停用原有选择。请用 `/model` 重选。已经打开的其他窗口会拒绝向协议已变的模型发送请求，直到执行 `/cpa refresh`。WebSocket 和原生工具的变化从下一次请求起生效。协议、限额、输入类型、推理档位和切档方式的变化在当前回复结束后生效，OMP 会给出提示。只是在等待后台任务时，无需等任务结束。
- **回复中途改变协议**：本次回复的下一次请求会被拒绝，即使它是在回传工具结果。再发一条消息即可继续。OMP 会转换历史消息和工具调用，不会重新执行工具。可见的推理内容转为普通文本，隐藏的部分不发送。正在运行的子代理遇到协议不符也会停止，新启动的子代理使用新协议。
- **别名或地址不兼容**：Gemini 把 ID 放进网址。可以含正斜杠，但不能含 `?`、`#`、`%`、反斜杠或单独为 `.` 或 `..` 的路径段。请换一个别名，或执行 `/cpa routing off`。地址中只要含 `.openai.azure.com`，哪怕只出现在路径里，OMP 也会改写网址，导致 Chat Completions 不可用。

## WebSocket

默认以服务器发送事件（SSE）传输流式回复。在 `/settings` → **Providers** 中开启或关闭 **OpenAI Responses WebSockets**（`providers.openaiResponsesWebsockets`）。修改从下一条消息起生效，也影响其他使用 Responses 的提供方。

只有标准 Responses 可以使用 WebSocket。CLIProxyAPI 必须为模型声明 `prefer_websockets: true`，OMP 必须为本次调用请求使用 WebSocket，且调用要带有会话状态。`/cpa status` 说明主会话能否使用 WebSocket 和原因，不显示 OMP 是否已退回 SSE。

如果只希望 CLIProxyAPI 停用 WebSocket，请用模型 ID 指定单个模型，或用 `"*"` 指定所有模型。在 `providers.cliproxyapi.modelOverrides` 的对应条目下设 `preferWebsockets: false`，然后重启 OMP。完整 ID 优先。设为 `true` 也不能绕过 OMP 中已关闭的开关。

| 情况                                          | 处理方式                                                                                                                                                    |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 发送前连接失败，或握手返回 404、405、426、501 | 只要连接仍然匹配且你没有取消，OMP 就可以在同一地址改用 SSE。                                                                                                |
| 握手返回 401、403、重定向或 503 等其他错误    | OMP 停止本次尝试，不改用 SSE。401 请检查 Key，403 请检查权限和代理，重定向请核对最终地址。如果代理总是返回 `websocket upgrade rejected`，请关闭 WebSocket。 |
| 发送后断线                                    | 扩展不会重发消息。OMP 在本会话中改用 SSE 访问该模型。如果开启了重试，OMP 可能再请求一次，产生两次费用。                                                     |

> [!IMPORTANT]
> 握手成功后，如果上游返回 401 或 403，CLIProxyAPI 8.1.38 可能直接关闭连接而不说明原因。关闭 OMP 重试时，你可能只看到 `stream closed before a terminal response event was received`。要查看原因，请关闭 WebSocket 后再试，或开启 OMP 重试，让它通过 SSE 再请求一次。

同时运行九个或更多子代理时，OMP 可能将一部分放到工作线程中。这些子代理始终使用 SSE，推理档位作用于整个请求，所以切档可能导致提示缓存无法复用。无需另做设置。

## 限额与价格

模型的上下文窗口、输出上限和输入类型来自 CLIProxyAPI 公布的信息，没有对照上游服务验证。如果 CLIProxyAPI 没有公布，扩展会按 128,000 token 的上下文窗口和仅支持文本处理，请求中也不写输出上限。

Anthropic Messages 是例外，因为该协议要求每个请求都写明输出上限。如果 CLIProxyAPI 没有公布，上限按 16,384 token 处理，思考内容也计算在内。如果回复被截断，请按下文为该模型设置更大的 `maxTokens`。

`/cpa status` 显示 OMP 实际采用的值和它们与公布值的差异。如果 CLIProxyAPI 提供了更大的上下文窗口，可用 `/extended-context on` 切换。

CLIProxyAPI 不提供价格。即使首条消息很短，费用也可能高于预期：一次试用中新会话的首条消息约有 28,000 个输入 token，主要来自 OMP 的指令。按照下面的示例设置 `cost` 后，OMP 可以估算费用。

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
| `omitMaxOutputTokens`         | 使用 Responses 或 Chat Completions 且 CLIProxyAPI 未公布上限时，设置 `maxTokens` 的同时将此项设为 `false`。                |
| `input`                       | 输入类型：`text` 和 `image`                                                                                                |
| `cost`                        | 每百万 token 的价格，单位为美元。OMP 用它估算费用。                                                                        |
| `compat.uncachedInstructions` | `true` 表示以 developer 消息发送系统指令，`false` 表示放在 `instructions` 字段中发送。只对默认协议 OpenAI Responses 有效。 |

使用 Messages 时只写 `maxTokens` 即可。Gemini 也一样，只有恰好为 16,384 token 时例外，因为这个值也用来表示上限未知。服务没有公布上限而你希望发送这个值时，再加上 `omitMaxOutputTokens: false`。

模型 ID 可以使用通配符 `*`，例如 `team/*`。完整 ID 对应的设置优先。

这些设置只改变 OMP 的行为，不会提高上游服务的限额，也不会让模型支持图像。

### 不能修改的内容

- **协议**：不支持设置 `api`。如果它改变了协议，扩展会拒绝向该模型发送消息。请删除该字段并重启 OMP。
- **模型 ID**：Chat Completions 会拒绝 `compat.extraBody.model` 和 `compat.whenThinking.extraBody.model`。使用该模型前请删除这些覆盖项。
- **OMP 按名称固定的值**：对少数模型名称，OMP 使用自己的上下文窗口或输入类型，并忽略你的设置。例如在 OMP 19.8.14 中，`gpt-5.4` 的上下文窗口始终是 1,000,000 token。请用 `/cpa status` 查看结果。如需使用其他值，请在 CLIProxyAPI 中为该模型换一个别名。
- **地址和 Key**：`cliproxyapi` 下只能使用 `modelOverrides`。写入其他任何字段都会停用该提供方。不能用认证头替换登录的 Key。

## 推理、缓存与工具

OMP 提供目录和协议都支持的推理档位。即使没有可选档位，仍可正常对话。手动换模型时，请留意 OMP 的状态栏，档位可能随之调整，不另行提示。如果刷新目录导致档位变化，则会收到提示。

- **关闭推理**：对于有档位的模型，Responses 和 Chat Completions 发送 `none`，Messages 发送 `disabled`，Gemini 请求最低档。CLIProxyAPI 决定实际传给上游的值。无法关闭推理的模型仍可能使用最低档。对少数模型名称，OMP 会强制开启推理。
- **合并的模型**：OMP 可能把 `kimi-k2` 和 `kimi-k2-thinking` 显示为一个模型。通常关闭推理时用前一个 ID，不带推理参数；选用任一档位时用后一个 ID。`/cpa status` 显示实际使用的 ID。
- **提示缓存**：OMP 保持指令、工具和历史消息的顺序，在有缓存键时复用它。将 `cacheRetention` 设为 `none` 后，不再发送缓存键。能否复用由上游服务决定。
- **会话内切档**：启用缓存且有会话状态时，如果模型声明支持，Responses 可以用 `configuration_update` 传递新档位，不改动请求开头。无需另做设置。可在 `/cpa status` 查看 **Thinking level updates**。关闭推理后再打开，两次都会改变请求开头。
- **原生语法工具**：当 CLIProxyAPI 声明支持且工具有语法定义时，Responses 自动使用原生格式。按 OMP 的默认设置，只有 `edit` 受影响。否则 OMP 将工具作为函数发送。可在 `/cpa status` 查看 **Native grammar tools**。

使用 Codex API Key 渠道时，CLIProxyAPI 8.1.38 即使声明支持切档更新，也可能将其转为普通档位，除非在服务端的模型条目中设置 `support-configuration-update: true`。实际档位仍会改变，但上游可能无法复用缓存，导致费用增加。OMP 无法察觉这种转换。只有上游接受更新时才应开启该选项。根据服务端源码，使用 ChatGPT 登录的渠道无需此设置，这种情况尚未实测。

使用 Messages 时，OMP 以 Claude Code 的身份发送请求：在指令前加上固定身份说明，在工具名前加 `_`，使用 `claude-cli` 用户代理，并在 `metadata.user_id` 中写入由本机安装信息派生的 ID。默认缓存有效期为五分钟。即使关闭缓存，OMP 仍在身份说明上保留一个缓存断点。

### 上游返回 400 或 422 时

先看错误中提到哪个字段。在 `modelOverrides` 中找到受影响的模型，只修改相关设置，然后重启 OMP：

| 被拒绝的字段           | 处理方式                                                                                                                                                          |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `developer` 消息       | 设置 `compat.uncachedInstructions: false`，改用顶层 `instructions`。对于能识别为 GPT-6.2 及更新版本的名称，OMP 通常使用开发者消息。上面的示例说明如何为别名开启。 |
| `configuration_update` | 设置 `compat.supportsConfigurationUpdate: false`，改为每次请求直接指定推理档位。                                                                                  |

## 重试与计费

扩展不会重发已取消、被拒绝或中断的请求。OMP 在收到明确拒绝后可能修正请求，也可能按 `Retry-After` 等待或按会话设置重试。设置 `retry.enabled: false` 可以关闭会话重试和备用模型切换，但**不能**阻止所有额外请求：

- 回传工具结果需要再次请求。OMP 也可能单独请求标题和摘要。
- Gemini 分段返回长回复时，即使关闭会话重试，OMP 仍可能带上 `continuationToken` 获取下一段，**最多尝试四次**。每次都可能计费。
- CLIProxyAPI 自身可能更换凭据或重试上游请求。一次客户端请求可能产生多次费用。

如果 CLIProxyAPI 拒绝你的 Key，请执行 `/cpa key`。其他 401 或 403 可能表示上游或代理拒绝访问。如果一个 CLIProxyAPI 通过 OpenAI 兼容渠道连接另一个 CLIProxyAPI，**渠道 Key** 被拒绝时，提示可能误指向你的 Key。如果 `/cpa refresh` 仍能成功，说明服务接受了你的 Key。请管理员检查上游 Key。

## 备用模型

请求失败时，OMP 可以换用另一个模型继续。只有在 OMP 的 `retry.fallbackChains` 设置中配置了备用模型，才会这样切换。扩展不会改动这项设置。

> [!WARNING]
> 提供备用模型的服务会收到对话内容，其中可能包括你的提示、之前的回复和工具结果，例如文件内容和命令输出。

启用备用模型后，即使 CLIProxyAPI 拒绝你的 Key 或上游拒绝访问，OMP 也可能切换。其他提供方使用自己的凭据，不会收到你的 CLIProxyAPI Key。你主动取消时不会切换。

如果希望切换后仍使用 CLIProxyAPI，请只填写以 `cliproxyapi/` 开头的模型。下面的示例写在 OMP agent 目录的 `config.yml` 中，该目录通常是 `~/.omp/agent`：

```yaml
retry:
  fallbackChains:
    cliproxyapi/first-model:
      - cliproxyapi/second-model
```

CLIProxyAPI 可能会用另一个上游服务来提供第二个模型。要停用所有备用模型，请将 `retry.modelFallback` 设为 `false`。

## 联网搜索

**默认情况下，OMP 会先尝试不需要 Key 的第三方搜索服务。** 它们可能先于 CLIProxyAPI 收到查询内容。在 OMP 中设置 `providers.webKeyless: false` 可以跳过这类服务，但仍可使用 CLIProxyAPI 和你自行配置的其他服务。搜索失败后，OMP 会显示错误，还可能尝试其他搜索服务，包括 `retry.fallbackChains.web` 中的服务。

经 CLIProxyAPI 搜索需要上游支持，且 OMP 能识别模型名称：GPT-5 及以上走 Responses，Claude 4 及以上走 Messages，Gemini 2 及以上走 Gemini。使用 Claude 和 Gemini 时请执行 `/cpa routing on`。Chat Completions 和独立命令 `omp q` 都不能通过本扩展搜索。

OMP 可能改用列表中较便宜的模型，例如 `gpt-6-luna`、`claude-haiku-4-5` 或 `gemini-2.5-flash`。Gemini 搜索遇到 429 或 503 时最多尝试四次，每次都可能计费。解析来源链接时还可能访问 Google，但不带你的 Key。

## 远程压缩

经 CLIProxyAPI 生成普通会话摘要时，扩展会像对话时一样核对连接。OMP 有两项可选设置会绕过扩展，默认都关闭。请只填写你信任的端点：

| OMP 设置                                                       | 端点收到的内容                                                                      |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `compaction.remoteEndpoint`                                    | 待压缩的对话内容。**只有路径以 `/chat/completions` 结尾时**，OMP 才会附上当前 Key。 |
| 在模型的 `modelOverrides` 中启用 `remoteCompaction` 并填写端点 | 不论端点路径是什么，都会收到**对话内容和当前 Key**。                                |
