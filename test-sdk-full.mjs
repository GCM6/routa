import { query } from "@anthropic-ai/claude-agent-sdk";
const stream = query({
  prompt: "hello",
  options: {
    model: "claude-3-5-haiku-20241022",
    tools: ["Skill", "Read", "Write", "Edit", "Bash", "Glob", "Grep", "AskUserQuestion"]
  }
});
(async () => {
  try {
    for await (const msg of stream) {
      if (msg.type === "result" && msg.is_error) {
         console.log("SDK Result Error:", msg);
      }
      console.log(msg.type);
    }
  } catch (e) {
    console.error("SDK Error:", e);
  }
})();
