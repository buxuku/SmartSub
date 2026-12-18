---
sidebar_position: 4
title: Index-Translate（本地 GGUF）
description: 妙幕接入 B 站 Index-Translate 本地翻译模型：用 llama.cpp 的 OpenAI 兼容端点翻译字幕，支持 150 种语言、术语表与离线运行。
keywords: [Index-Translate, B站翻译模型, llama.cpp 翻译, 本地大模型翻译, GGUF 字幕翻译]
---

# Index-Translate（本地 GGUF）

<ProviderMeta
  website="https://huggingface.co/IndexTeam/Index-Translate-9B-GGUF"
  websiteLabel="Hugging Face"
  credentials="无需密钥（本地服务）"
  freeTier="完全免费"
  pricing="本地运行，无费用"
  bestFor="多语种字幕、术语一致性、离线翻译"
  offline
/>

[Index-Translate](https://huggingface.co/IndexTeam/Index-Translate-9B-GGUF) 是 B 站 Index Team 的多语种翻译模型，支持 150 种语言、术语/格式约束和图文翻译。官方提供了 Apache-2.0 的 GGUF 量化版，可以直接用 llama.cpp 在本机跑，再通过 OpenAI 兼容接口接进妙幕。

## 准备模型与 llama.cpp

1. 安装 [llama.cpp](https://github.com/ggml-org/llama.cpp/releases)（Windows 下载 `llama-server.exe` 所在的压缩包即可），准备 9B 的 Q6_K 量化版（约 7.56GB，16GB 显存比较宽裕）。
2. 启动服务，按模型来源二选一。

   让 llama.cpp 按仓库名自动拉取并启动：

   ```bash
   llama-server -hf IndexTeam/Index-Translate-9B-GGUF:Q6_K \
     --alias Index-Translate-9B -ngl 99 -c 32768 --port 8081
   ```

   或先手动下载，再指定本地文件启动：

   ```bash
   hf download IndexTeam/Index-Translate-9B-GGUF \
     Index-Translate-9B.Q6_K.gguf --local-dir ./models
   llama-server -m ./models/Index-Translate-9B.Q6_K.gguf \
     --alias Index-Translate-9B -ngl 99 -c 32768 --port 8081
   ```

3. 两种方式都确认 `http://127.0.0.1:8081/v1/models` 能返回模型别名。端口不要和已有的 llama.cpp 服务冲突；如果 8080 已被占用，就用 8081。

> 显存参考：Q4_K_M 约 5.78GB、Q6_K 约 7.56GB、Q8_0 约 9.79GB。追求质量选 Q6_K / Q8_0，追求速度或显存紧张选 Q4_K_M。2B 更轻，35B-A3B 是 Preview，16GB 单卡不建议。

## 在妙幕中配置

「翻译」页面选「Index-Translate」，填写：

| 字段     | 填写                                             |
| -------- | ------------------------------------------------ |
| Base url | `http://127.0.0.1:8081/v1`                       |
| API Key  | `not-needed`（llama.cpp 默认不校验，留默认即可） |
| 模型名称 | `Index-Translate-9B`（与 `--alias` 保持一致）    |

点「**测试翻译**」验证。批量大小建议先设 8、批次并发 1；9B 本地模型并发太高反而会拖慢整体速度。

## 使用建议

- **温度**：翻译任务建议 `temperature=0`，减少自由发挥；可在「自定义参数 → 配置参数」里加 `temperature`。
- **结构化输出**：默认用 JSON Object；如果本地 llama.cpp 版本不支持 `response_format`，妙幕会自动降级，仍失败就把结构化输出切到「不使用」。
- **思考模式**：保持关闭。若模型仍输出思考段落，启动 llama.cpp 时加 `--chat-template-kwargs '{"enable_thinking":false}'`。
- **术语表**：妙幕的术语表会随系统提示词注入，Index-Translate 的指令跟随能力较好，适合统一人名、战队名、游戏术语。
- **长字幕**：9B 在 32K 上下文下处理常规字幕批次足够；不建议一次塞几百条，按妙幕默认批次跑更稳。

## 常见问题

- **连接失败**：先确认 `llama-server` 还在运行，且 Base url 以 `/v1` 结尾。
- **返回空内容 / 格式错误**：把结构化输出切到「不使用」，或把批量大小降到 4–8 再试。
- **翻译很慢**：确认 llama.cpp 用上了显卡（启动日志里应有 CUDA/Metal），并降低批次并发。
- **想要图文翻译**：再下载对应的 `mmproj` 投影文件并在 llama.cpp 启动时加 `--mmproj`；纯字幕翻译不需要。

---

> 模型与量化信息更新于 2026-12。
