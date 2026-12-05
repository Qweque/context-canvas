import type { Canvas } from "./store.js";

// Seed a small, realistic graph so `ccanvas start` has something to show
// before the user has any transcripts of their own.
export function seedDemo(canvas: Canvas): { nodes: number; edges: number } {
  let nodes = 0;
  let edges = 0;
  const add = (input: Parameters<Canvas["addNode"]>[0]) => {
    const r = canvas.addNode({ origin: "manual", surface: "cli", ...input });
    if (r.created) nodes++;
    return r.node.id;
  };
  const link = (
    from: string,
    to: string,
    type: Parameters<Canvas["addEdge"]>[2],
    evidence?: string,
  ) => {
    const r = canvas.addEdge(from, to, type, { evidence, created_by: "manual" });
    if (r.created) edges++;
  };

  const intent = add({
    type: "intent",
    title: "给命令行工具加一个 --json 输出",
    content:
      "给命令行工具加一个 --json 输出，方便脚本消费。所有子命令都要支持，字段名保持稳定。",
    meta: { demo: true },
  });
  const decision = add({
    type: "decision",
    title: "JSON 输出走统一 envelope",
    content:
      "决定：所有 --json 输出使用同一个 envelope：{ok, data, error}。错误也走 stdout，退出码非 0。",
    meta: { demo: true },
  });
  const ai1 = add({
    type: "ai_output",
    title: "实现方案：统一 envelope + 每个命令一个 serializer",
    content:
      "方案：在 cli 层加 output(data, opts)，--json 时打印 JSON.stringify({ok:true,data})，错误时打印 {ok:false,error:{code,message}}。每个命令只负责把结果整理成 plain object。测试用 node:test 快照对比字段。",
    summary:
      "方案：cli 层加 output(data, opts)，--json 打印 {ok:true,data}；错误打印 {ok:false,error:{code,message}}；每命令只产出 plain object。",
    meta: { demo: true },
  });
  const file = add({
    type: "file",
    title: "src/cli/output.ts",
    content: "",
    surface: "file",
    source_ref: "src/cli/output.ts",
    meta: { demo: true },
  });
  const topic = add({
    type: "topic",
    title: "输出契约",
    content: "CLI 输出契约：人类可读默认、机器可读 --json、错误也结构化。",
    meta: { demo: true },
  });
  const web = add({
    type: "ai_output",
    title: "网页端补充：错误码表",
    content:
      "建议错误码用短字符串：E_USAGE、E_NOT_FOUND、E_CONFLICT、E_INTERNAL。不要在 message 里放堆栈，堆栈只进日志。",
    origin: "claude-web",
    surface: "web",
    meta: { demo: true },
  });
  const note = add({
    type: "note",
    title: "别忘了 --json 时关掉进度条",
    content: "进度条写到 stderr，--json 模式下 stderr 也不能有杂音，否则脚本解析会挂。",
    meta: { demo: true },
  });

  link(intent, decision, "references", "intent led to decision");
  link(intent, ai1, "answers", "assistant answered the intent");
  link(ai1, file, "used_in", "proposed file");
  link(decision, ai1, "derived_from", "decision constrains implementation");
  link(intent, topic, "references");
  link(topic, ai1, "references");
  link(web, decision, "cross_ai_reference", "web AI reviewed the same decision");
  link(note, ai1, "references", "implementation caveat");

  return { nodes, edges };
}
