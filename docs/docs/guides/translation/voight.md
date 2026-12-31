---
sidebar_position: 10
title: Voight
description: 妙幕 Voight 翻译配置指南：用一个 API Key 调用 Qwen、GLM、Mistral 等模型翻译字幕，OpenAI 兼容端点。
keywords: [Voight, Qwen 翻译, GLM 翻译, OpenAI 兼容 API, 字幕翻译]
---

# Voight

<ProviderMeta
  website="https://voight.xyz/models"
  websiteLabel="Voight"
  credentials="API Key"
  freeTier="以平台当前说明为准"
  pricing="预付费，按 token 计费"
  bestFor="想用一个 Key 切换 Qwen、GLM、Mistral 等模型的用户"
/>

Voight 提供 OpenAI 兼容端点，一个 Key 可以调用 Qwen、GLM、Mistral 等多家模型。

## 申请步骤

1. 在 [Voight 控制台](https://dashboard.voight.xyz/keys) 注册并创建 API Key（`vk_` 开头）
2. 在 [账单页](https://dashboard.voight.xyz/billing) 充值

## 在妙幕中配置

「翻译」页面选「Voight」：

| 字段     | 填写                                                                             |
| -------- | -------------------------------------------------------------------------------- |
| Base url | 默认 `https://gateway.voight.xyz/v1`，无需修改                                   |
| API Key  | 控制台的密钥                                                                     |
| 模型名称 | 默认 `qwen/qwen4-35b-a3b`，也可从列表选择，如 `qwen/qwen3.8-27b`、`z-ai/glm-5.4` |

点「**测试翻译**」验证后即可使用。

## 使用建议

- **思考模式**：保持关闭。Qwen 系列会按开关关闭思考；`z-ai/glm-5.4`、`z-ai/glm-5.3-flash` 始终思考，无法关闭，速度会慢一些
- **数据去向**：字幕文本会发送给 Voight 和所选模型的服务商

## 常见问题

- **提示 401**：API Key 填写有误，重新从控制台复制
- **提示 402**：余额不足，充值后重试
- **模型不存在**：以[模型列表](https://voight.xyz/models)中的准确 ID 为准

---

> 信息更新于 2026-12，模型与价格以 Voight 平台为准。
