import { HttpResponse } from "msw"

/** An answer of the chat API of OpenRouter, with the fields of a real one. */
export const openRouterAnswer = (
  text: string,
  { usage, ...route }: { provider?: string; usage?: object } = {},
) =>
  HttpResponse.json({
    id: "gen-1",
    object: "chat.completion",
    created: 1,
    model: "a-model",
    system_fingerprint: null,
    ...route,
    choices: [
      {
        index: 0,
        finish_reason: "stop",
        logprobs: null,
        message: { role: "assistant", content: text },
      },
    ],
    usage: {
      prompt_tokens: 1000,
      completion_tokens: 100,
      total_tokens: 1100,
      ...usage,
    },
  })

/** A streamed answer of the Messages API of Anthropic: 1,000 input and 100 output tokens. */
export const anthropicAnswer = (text: string) => {
  const events = [
    {
      type: "message_start",
      message: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-5-5",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1000, output_tokens: 1 },
      },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 100 },
    },
    { type: "message_stop" },
  ]
  return new HttpResponse(
    events
      .map(
        (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
      )
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  )
}
