import {
  type Content,
  type Frame,
  nextId,
  outputTokens,
  type Protocol,
  REASONING_STATE,
  SEARCH_QUERY,
  textDeltas,
} from "./upstream.ts";

/**
 * The Codex channel posts to `<base>/responses` and always reads a stream, even when its own client does
 * not stream. Event names and fields follow the Responses events CLIProxyAPI passes through or translates.
 */
function stream({ model, reasoning, text, tools, inputTokens, search }: Content): Frame[] {
  const frames: Frame[] = [];
  const output: Record<string, unknown>[] = [];
  const send = (type: string, fields: Record<string, unknown>, stage?: Frame["stage"]) => {
    const event = JSON.stringify({ type, sequence_number: frames.length, ...fields });
    frames.push({ data: `event: ${type}\ndata: ${event}\n\n`, stage });
  };
  const response = {
    id: nextId("resp"),
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    model,
  };
  send("response.created", { response: { ...response, status: "in_progress", output: [] } });
  send("response.in_progress", { response: { ...response, status: "in_progress", output: [] } });

  if (reasoning) {
    const item = { id: nextId("rs"), type: "reasoning" };
    const at = { item_id: item.id, output_index: 0, summary_index: 0 };
    const part = { type: "summary_text", text: reasoning };
    const done = { ...item, summary: [part], encrypted_content: REASONING_STATE };
    send("response.output_item.added", { output_index: 0, item: { ...item, summary: [] } });
    send("response.reasoning_summary_part.added", { ...at, part: { ...part, text: "" } });
    send("response.reasoning_summary_text.delta", { ...at, delta: reasoning });
    send("response.reasoning_summary_text.done", { ...at, text: reasoning });
    send("response.reasoning_summary_part.done", { ...at, part });
    send("response.output_item.done", { output_index: 0, item: done });
    output.push(done);
  }

  if (search) {
    const item = { id: nextId("ws"), type: "web_search_call" };
    const sources = [{ type: "url", url: search.url }];
    const done = { ...item, status: "completed", action: { type: "search", query: SEARCH_QUERY, sources } };
    const output_index = output.length;
    send("response.output_item.added", { output_index, item: { ...item, status: "in_progress" } });
    send("response.output_item.done", { output_index, item: done });
    output.push(done);
  }

  if (text !== "") {
    const item = { id: nextId("msg"), type: "message", role: "assistant" };
    const output_index = output.length;
    const at = { item_id: item.id, output_index, content_index: 0 };
    const citation = { type: "url_citation", start_index: 0, end_index: text.length, ...search };
    const part = { type: "output_text", text, annotations: search ? [citation] : [] };
    const done = { ...item, status: "completed", content: [part] };
    send("response.output_item.added", {
      output_index,
      item: { ...item, status: "in_progress", content: [] },
    });
    send("response.content_part.added", { ...at, part: { ...part, text: "" } });
    for (const [index, delta] of textDeltas(text).entries()) {
      send("response.output_text.delta", { ...at, delta }, index === 0 ? "first-text" : undefined);
    }
    send("response.output_text.done", { ...at, text });
    send("response.content_part.done", { ...at, part });
    send("response.output_item.done", { output_index, item: done }, "text");
    output.push(done);
  }

  for (const [index, tool] of tools.entries()) {
    const custom = "input" in tool;
    const [type, field, event, value] = custom
      ? (["custom_tool_call", "input", "response.custom_tool_call_input", tool.input] as const)
      : ([
          "function_call",
          "arguments",
          "response.function_call_arguments",
          JSON.stringify(tool.arguments),
        ] as const);
    const item = { id: nextId(custom ? "ctc" : "fc"), type, call_id: tool.id, name: tool.name };
    const at = { item_id: item.id, output_index: output.length };
    const done = { ...item, status: "completed", [field]: value };
    send("response.output_item.added", {
      output_index: output.length,
      item: { ...item, status: "in_progress", [field]: "" },
    });
    send(`${event}.delta`, { ...at, delta: value });
    send(`${event}.done`, { ...at, [field]: value });
    send(
      "response.output_item.done",
      { output_index: output.length, item: done },
      index === tools.length - 1 ? "tools" : undefined,
    );
    output.push(done);
  }

  const written = outputTokens({ text, tools });
  const usage = {
    input_tokens: inputTokens,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: written,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: inputTokens + written,
  };
  send("response.completed", { response: { ...response, status: "completed", output, usage } });
  return frames;
}

export const codexProtocol: Protocol = {
  base: "/codex",
  route: /^\/responses$/,
  streams: () => true,
  stream,
};
