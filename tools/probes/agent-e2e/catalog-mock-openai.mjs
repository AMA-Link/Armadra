// 目录核实用的假模型：只听 127.0.0.1，同时认 OpenAI 兼容的 `/v1/chat/completions`
// 与 Gemini 形状的 `…:generateContent` / `:streamGenerateContent` / `:countTokens`，
// 每次都答 `ok`，并记下每个请求体里有没有出现桩 MCP 工具的名字。不联网。
import { createServer } from "node:http";

export const PROBE_TOOL = "armadra_probe_echo";

/** 启动；答 `{ url, requests, close }`（`url` 以 `/v1` 结尾，Gemini 用它去掉 `/v1`），`requests` 里每项是 `{ stream, sawProbeTool }`。 */
export async function startMockOpenai() {
  const requests = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      let json = {};
      try {
        json = JSON.parse(body);
      } catch {
        // 非 JSON 的请求当空处理
      }
      requests.push({
        stream: json.stream === true,
        sawProbeTool: body.includes(PROBE_TOOL),
      });
      const url = req.url ?? "";
      if (/:(stream)?[gG]enerateContent|:countTokens/.test(url)) {
        const content = {
          candidates: [
            {
              content: { role: "model", parts: [{ text: "ok" }] },
              finishReason: "STOP",
              index: 0,
            },
          ],
          usageMetadata: {
            promptTokenCount: 1,
            candidatesTokenCount: 1,
            totalTokenCount: 2,
          },
        };
        requests[requests.length - 1].stream = /stream/i.test(url);
        if (/:countTokens/.test(url)) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ totalTokens: 1 }));
        } else if (/stream/i.test(url)) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(`data: ${JSON.stringify(content)}\n\n`);
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(content));
        }
        return;
      }
      const base = {
        id: "mock",
        created: 1,
        model: json.model ?? "mock-model",
      };
      const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
      if (json.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const chunk = (delta, finish) =>
          `data: ${JSON.stringify({
            ...base,
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta, finish_reason: finish }],
          })}\n\n`;
        res.write(chunk({ role: "assistant", content: "ok" }, null));
        res.write(chunk({}, "stop"));
        res.write(
          `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [], usage })}\n\n`,
        );
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ...base,
          object: "chat.completion",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "ok" },
              finish_reason: "stop",
            },
          ],
          usage,
        }),
      );
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
