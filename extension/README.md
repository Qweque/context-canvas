# context-canvas bridge (浏览器扩展)

把 ChatGPT / Claude / Gemini 网页对话采集进本地项目图，并把预计算的上下文包注入输入框。

## 安装

1. Chrome / Edge 打开 `chrome://extensions`
2. 开启「开发者模式」
3. 「加载已解压的扩展程序」→ 选择本目录（`extension/`）
4. 在项目里启动本地服务：`ccanvas serve --pair`（或 `node dist/cli/index.js serve --pair`）
5. 点扩展图标，填入服务地址和打印的一次性配对码，点「配对」；配对码 10 分钟有效，用后作废。也可以直接填 token
6. token 只存在扩展本地存储里，请求通过 `x-ccanvas-token` 头发送，不放在 URL 里

## 使用

- **采集当前对话**：把页面上可见的对话轮次写入项目图（按站点自动识别角色）
- **注入上下文包**：按查询生成 bundle，插入当前输入框；bundle 自带“回答约定”，减少废话和限额消耗
- **回答回连**：注入后，再点一次「采集当前对话」，网页 AI 的新回答会自动连回被注入的节点（`cross_ai_reference`）
- **打开画布**：浏览器里打开 `ccanvas serve` 的可视化图

## 说明

- 只访问 `127.0.0.1` / `localhost`，数据不出本机
- 网页 DOM 会变；选择器失效时先用「采集当前对话」验证，必要时改 `content.js` 里的 `getTurns()` / `findComposer()`
- 不支持的文件/页面会提示失败，不会静默丢数据
