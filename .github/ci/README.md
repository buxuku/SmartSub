# CI 分流与发版前验证

CI 对 PR 和 main push 各只做一次规划。PR 用事件的 base 版本策略、merge-base → head 的完整差异，实际测试仍检出 GitHub 合并候选；push 用 before → after。分类看 Git 对象，不依赖 Actions 事件 paths 或 REST 文件列表的截断上限。缺少可靠证据时不降档；检查计划以 **CI plan** 日志为准。首次上线旧策略没有输出的专项会全跑。

- 只有纯站点内容才省 App。根版本、安装/构建、锁、部署、CI 等共享配置保留两项。
- PR 中极窄的模型校验、参数默认值或思考参数字面量变更可仅跑 Linux automation；还要过 App 中的 Jest、代理、参数、思考及 fallback 测试。改 HTTP agent、存储、任务、类型、CLI、IPC、原生或混合变更不降档。自动化的 Linux 集成仍包含生产构建、MCP、CLI、桌面。
- 仅已核对的非媒体变更免除原来被 helpers/types 带起的 FFmpeg。主干保留真媒体和 Windows 专项。Crash 在 PR 对根 package.json 仅放行两条独立合成测试命令（未出现其他相关改动）；依赖、生命周期、无效 JSON 等不放行。
- 维护规则时同步更新 plan.py 和 test_plan.py。新增平台依赖时也要更新相应规则。可用 Python 3 和 actionlint 在仓库根运行：

```sh
python3 -m unittest discover -s .github/ci -v
actionlint
# 有完整历史时，还可替换为其他已知提交，按其相对第一父提交的净差异回放 PR 规则：
PYTHONPATH=.github/ci python3 -c 'import plan; h="7d970f27"; b=h+"^1"; print(plan.plan(plan.changes(b,h),b,h,"pull_request"))'
```

## 发版前：只运行 CI，不运行 Build/release

这是人工门禁，不修改仓库权限，也不自动阻止他人直接推送标签。只有可信、已评审的候选分支才可作为发布依据；不能使用 PR 合并预览、其他 SHA 的绿灯、单项手动结果或普通 main 增量 CI 代替。**不要为了验证而创建标签。**

1. 合入本改动后，记录已完成版本修改的候选 **完整 SHA**。在 Actions → CI → Run workflow 选择指向该提交的分支，在 candidate_sha 填入预期值。也可在仓库根用下面的命令手动启动一次。若分支已经移动，计划失败，不能继续。

```sh
repo=buxuku/SmartSub
sha=$(git rev-parse --verify 'origin/main^{commit}')
gh workflow run ci.yml --repo "$repo" --ref main -f candidate_sha="$sha"
```

2. 记录返回的运行 ID（也可在 Actions 页面获取）。同仓库相对路径的 workflow_call 使用调用方同一提交，不转发 secrets。手动 CI 跳过分流；确认 **Full candidate verification** 通过，再独立核对本次运行：

```sh
# 替换为本次手动 CI 的数字 ID；保留前一步的 repo 和 sha
run_id=REPLACE_ME
gh run view "$run_id" --repo "$repo" \
  --json headSha,event,workflowName,status,conclusion,jobs | jq -e --arg sha "$sha" '
  .event == "workflow_dispatch" and .workflowName == "CI" and .headSha == $sha and
  .status == "completed" and .conclusion == "success" and
  (.jobs | length == 20) and
  all(.jobs[]; .conclusion == "success" and (.steps | length > 0)) and
  any(.jobs[]; .name == "Full candidate verification")'
```

3. 核对矩阵无缺项：计划 1、App/Docs 2、automation 3、FFmpeg 2、Crash 3、Windows 卷根/GPU/非 ASCII 2+1+3、校对 E2E 2、汇总 1，共 20 个实际 job。未完成、失败、跳过、取消、无机器、无法核对或数量不符均不得视为通过。记录运行链接与 SHA；发版负责人在发布前再比对实际目标提交，变化后重新验证。此验证不签名、不发布，不替代正式包级验收。
