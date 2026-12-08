---
sidebar_position: 12
title: 自定义 OpenAI 兼容服务
description: 妙幕自定义 OpenAI 兼容翻译配置指南：接入任意 /v1 协议端点（自建 vLLM、LM Studio、API 中转站、国产大模型），可添加多个服务商实例。
keywords:
  [OpenAI 兼容 API, 自定义翻译服务, API 中转, vLLM, LM Studio, 自建大模型]
---

# 自定义 OpenAI 兼容服务

<ProviderMeta
  credentials="API Key（视端点而定）"
  freeTier="视端点而定"
  pricing="视端点而定"
  bestFor="API 中转站、自建推理服务（vLLM / LM Studio）、未内置的任意大模型平台"
/>

只要对方提供 **OpenAI 风格 `/v1` 协议**的接口，就能接进妙幕当翻译服务——中转站、自建 vLLM / LM Studio、国产大模型平台（混元、Kimi、智谱等）全都适用，并且**可以添加多个实例**分别管理。

## 在妙幕中配置

「翻译」页面点侧栏顶部「**+**」添加自定义服务商，选择 OpenAI API 模板：

| 字段     | 填写                                                                                                                           |
| -------- | ------------------------------------------------------------------------------------------------------------------------------ |
| API 地址 | 服务的基础地址，**通常以 `/v1` 结尾**（如 `https://api.openai.com/v1`）。不要粘贴 `/chat/completions` 完整路径——应用会自动拼接 |
| API Key  | 对方签发的密钥（本地自建服务随意填一个占位）                                                                                   |
| 模型名称 | 服务商提供的**准确模型 ID**（如 `hunyuan-3.0-preview`、`moonshot-v1-8k`）                                                      |

点「**测试翻译**」验证——测试会自动探测该端点支持的**结构化输出模式**并写回配置。

## 典型接法

- **API 中转站**：Base url 填中转地址 + 中转 Key，模型名照中转站文档
- **LM Studio（本地）**：`http://localhost:1234/v1`，Key 任意，模型名为已加载模型
- **vLLM（自建）**：`http://<服务器>:8000/v1`
- **国产平台**：各家的 OpenAI 兼容端点均可（注意部分平台的兼容端点是独立域名）

## OpenRouter

在「翻译」页面选择 **OpenRouter**，填写 OpenRouter API Key 和完整模型 ID（例如 `openai/gpt-4.1-mini`），然后点「测试翻译」。默认 API 地址为 `https://openrouter.ai/api/v1`。模型可在 [OpenRouter 模型目录](https://openrouter.ai/models) 中查看；不同模型对结构化输出的支持和费用可能不同。

字幕文本会发送给 OpenRouter 和所选模型的服务商，使用时可能产生费用。此配置用于文本翻译，不支持通过多模态音频进行听写或校对。

## 常见问题

- **测试提示 response_format 不支持**：把该服务的「结构化输出」改为 Disabled（配置页高级选项）
- **404**：Base url 多写或少写了路径段——确认以 `/v1` 结尾
- **译文错位**：开启「回显对齐校验」

---

> 信息更新于 2026-12。
