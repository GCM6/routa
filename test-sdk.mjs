import { query } from "@anthropic-ai/claude-agent-sdk";
const stream = query({
  prompt: "hello",
  options: {
    model: "claude-3-5-haiku-20241022",
    tools: []
  }
});
(async () => {
  try {
    for await (const msg of stream) {
      console.log(msg.type);
    }
  } catch (e) {
    console.error("SDK Error:", e);
  }
})();
